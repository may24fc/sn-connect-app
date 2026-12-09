import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';

/**
 * Real RLS checks for `uhp_clients` and its bulk-import columns. `uhp_clients_access_policy`
 * is FOR ALL and gates on `user_has_uhp_module_access(auth.uid(), 'client_tracker')`, so a
 * granted associate can read and write while an ungranted employee and anon cannot.
 */

const service = serviceClient();
const RUN = randomUUID();
const BATCH = randomUUID();
const NAME_PREFIX = `rls-uhp-import-${RUN}`;

let associate: Awaited<ReturnType<typeof signInAs>>;
let employee: Awaited<ReturnType<typeof signInAs>>;
let grantId: string | null = null;
let seededClientId = '';
let grantedClientId = '';

async function activeGrants(userId: string) {
  const { data, error } = await service
    .from('uhp_access_grants')
    .select('id')
    .eq('user_id', userId)
    .eq('module', 'client_tracker')
    .is('deleted_at', null);
  if (error) throw error;
  return data ?? [];
}

beforeAll(async () => {
  associate = await signInAs('associate');
  employee = await signInAs('employee');

  // The denied cases only prove something if the ungranted users really have no grant.
  for (const user of [associate, employee]) {
    const grants = await activeGrants(user.userId);
    if (grants.length > 0) {
      throw new Error(
        'A sample account already has a client_tracker grant; remove it so the RLS test controls the grant.'
      );
    }
  }

  const { data: grant, error: grantError } = await service
    .from('uhp_access_grants')
    .insert({ user_id: associate.userId, module: 'client_tracker' })
    .select('id')
    .single();
  if (grantError) throw grantError;
  grantId = grant.id as string;

  // A row an ungranted user must not be able to see.
  const { data: seeded, error: seedError } = await service
    .from('uhp_clients')
    .insert({
      name: `${NAME_PREFIX}-seeded`,
      import_batch_id: randomUUID(),
      import_row_key: 'seed',
      created_by: associate.userId,
    })
    .select('id')
    .single();
  if (seedError) throw seedError;
  seededClientId = seeded.id as string;
});

afterAll(async () => {
  await service.from('uhp_clients').delete().like('name', `${NAME_PREFIX}%`);
  await service.from('uhp_clients').delete().eq('import_batch_id', BATCH);
  if (grantId) await service.from('uhp_access_grants').delete().eq('id', grantId);
});

describe('uhp_clients: granted associate (ordinary rows)', () => {
  it('can insert, select and update an ordinary client, including created_by on insert', async () => {
    const { data: inserted, error } = await associate.client
      .from('uhp_clients')
      .insert({ name: `${NAME_PREFIX}-granted`, created_by: associate.userId })
      .select('id, import_batch_id, import_source, import_row_key')
      .single();
    expect(error).toBeNull();
    expect(inserted).toMatchObject({
      import_batch_id: null,
      import_source: null,
      import_row_key: null,
    });
    grantedClientId = inserted?.id as string;

    const { data: read, error: readError } = await associate.client
      .from('uhp_clients')
      .select('id')
      .eq('id', grantedClientId);
    expect(readError).toBeNull();
    expect(read).toHaveLength(1);

    const { error: updateError } = await associate.client
      .from('uhp_clients')
      .update({ name: `${NAME_PREFIX}-granted-renamed`, phone: '0400 000 000' })
      .eq('id', grantedClientId);
    expect(updateError).toBeNull();
  });

  it('can read clients created by an import (provenance columns are readable)', async () => {
    const { data, error } = await associate.client
      .from('uhp_clients')
      .select('id, import_batch_id, import_row_key')
      .eq('id', seededClientId);
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    expect(data?.[0]?.import_row_key).toBe('seed');
  });
});

describe('uhp_clients: import provenance is service-only', () => {
  it.each([
    ['import_batch_id', { import_batch_id: randomUUID() }],
    ['import_source', { import_source: 'spreadsheet' }],
    ['import_row_key', { import_row_key: 'forged' }],
  ])('rejects a direct INSERT by a granted associate that sets %s', async (_column, extra) => {
    const name = `${NAME_PREFIX}-forged-${_column}`;
    const { data, error } = await associate.client
      .from('uhp_clients')
      .insert({ name, ...extra })
      .select('id');
    expect(error).not.toBeNull();
    expect(data ?? []).toEqual([]);
    const { data: leaked } = await service.from('uhp_clients').select('id').eq('name', name);
    expect(leaked ?? []).toEqual([]);
  });

  it.each([
    ['import_batch_id', { import_batch_id: randomUUID() }],
    ['import_source', { import_source: 'screenshot' }],
    ['import_row_key', { import_row_key: 'changed' }],
    ['created_by', { created_by: null }],
  ])('rejects a direct UPDATE by a granted associate that changes %s', async (column, patch) => {
    // On an ordinary row (provenance null) and on an imported row.
    for (const id of [grantedClientId, seededClientId]) {
      const { error } = await associate.client.from('uhp_clients').update(patch).eq('id', id);
      expect(error, `${column} update on ${id}`).not.toBeNull();
    }
    const { data } = await service
      .from('uhp_clients')
      .select('id, import_batch_id, import_source, import_row_key, created_by')
      .in('id', [grantedClientId, seededClientId]);
    for (const row of data ?? []) {
      expect(row.import_source).toBeNull();
      expect(row.import_row_key).toBe(row.id === seededClientId ? 'seed' : null);
      expect(row.created_by).toBe(associate.userId);
    }
  });

  it('lets a granted associate leave provenance columns unchanged in an update', async () => {
    const { error } = await associate.client
      .from('uhp_clients')
      .update({ name: `${NAME_PREFIX}-granted-again` })
      .eq('id', grantedClientId);
    expect(error).toBeNull();
  });

  it('keeps the service role able to write provenance and created_by', async () => {
    const batch = randomUUID();
    const { data, error } = await service
      .from('uhp_clients')
      .insert({
        name: `${NAME_PREFIX}-service`,
        import_batch_id: batch,
        import_source: 'screenshot',
        import_row_key: 'svc-1',
        created_by: associate.userId,
      })
      .select('id')
      .single();
    expect(error).toBeNull();
    const { error: updateError } = await service
      .from('uhp_clients')
      .update({
        import_source: 'spreadsheet',
        import_row_key: 'svc-2',
        created_by: employee.userId,
      })
      .eq('id', data?.id as string);
    expect(updateError).toBeNull();
    const { data: after } = await service
      .from('uhp_clients')
      .select('import_source, import_row_key, created_by')
      .eq('id', data?.id as string)
      .single();
    expect(after).toEqual({
      import_source: 'spreadsheet',
      import_row_key: 'svc-2',
      created_by: employee.userId,
    });
  });
});

describe('uhp_undo_client_import execute privilege', () => {
  const args = () => ({ p_batch_id: randomUUID(), p_actor_id: associate.userId, p_is_admin: true });

  it('is not callable by a granted associate, an employee or anon', async () => {
    // Aim at a real batch so a privilege bug would visibly delete something.
    const batch = randomUUID();
    const { data: victim } = await service
      .from('uhp_clients')
      .insert({
        name: `${NAME_PREFIX}-undo-victim`,
        import_batch_id: batch,
        import_source: 'spreadsheet',
        import_row_key: 'v1',
        created_by: associate.userId,
      })
      .select('id')
      .single();
    for (const client of [associate.client, employee.client, anonClient()]) {
      const { error } = await client.rpc('uhp_undo_client_import', {
        p_batch_id: batch,
        p_actor_id: associate.userId,
        p_is_admin: true,
      });
      expect(error).not.toBeNull();
    }
    const { data: after } = await service
      .from('uhp_clients')
      .select('deleted_at')
      .eq('id', victim?.id as string)
      .single();
    expect(after?.deleted_at).toBeNull();
    await service
      .from('uhp_clients')
      .delete()
      .eq('id', victim?.id as string);
  });

  it('is callable by the service role', async () => {
    const { error } = await service.rpc('uhp_undo_client_import', args());
    expect(error).toBeNull();
  });
});

describe('uhp_clients import columns: constraints', () => {
  it('rejects an import_source outside screenshot/spreadsheet', async () => {
    const { error } = await service.from('uhp_clients').insert({
      name: `${NAME_PREFIX}-bad-source`,
      import_batch_id: randomUUID(),
      import_source: 'pdf',
      import_row_key: 'bad-source',
    });
    expect(error?.code).toBe('23514');
    expect(error?.message).toContain('uhp_clients_import_source_check');
  });

  it('accepts both valid import sources and a null source', async () => {
    const batch = randomUUID();
    const { error } = await service.from('uhp_clients').insert([
      {
        name: `${NAME_PREFIX}-s1`,
        import_batch_id: batch,
        import_source: 'screenshot',
        import_row_key: 'a',
      },
      {
        name: `${NAME_PREFIX}-s2`,
        import_batch_id: batch,
        import_source: 'spreadsheet',
        import_row_key: 'b',
      },
      { name: `${NAME_PREFIX}-s3`, import_source: null },
    ]);
    expect(error).toBeNull();
  });

  it('rejects a duplicate (import_batch_id, import_row_key), even for a soft-deleted row', async () => {
    const batch = randomUUID();
    const first = await service
      .from('uhp_clients')
      .insert({ name: `${NAME_PREFIX}-d1`, import_batch_id: batch, import_row_key: 'dup' });
    expect(first.error).toBeNull();

    const second = await service
      .from('uhp_clients')
      .insert({ name: `${NAME_PREFIX}-d2`, import_batch_id: batch, import_row_key: 'dup' });
    expect(second.error?.code).toBe('23505');

    await service
      .from('uhp_clients')
      .update({ deleted_at: new Date().toISOString() })
      .eq('import_batch_id', batch);
    const afterUndo = await service
      .from('uhp_clients')
      .insert({ name: `${NAME_PREFIX}-d3`, import_batch_id: batch, import_row_key: 'dup' });
    expect(afterUndo.error?.code).toBe('23505');
  });

  it('allows the same row key in a different batch and many rows without a batch', async () => {
    const { error } = await service
      .from('uhp_clients')
      .insert([
        { name: `${NAME_PREFIX}-k1`, import_batch_id: randomUUID(), import_row_key: 'same' },
        { name: `${NAME_PREFIX}-k2`, import_batch_id: randomUUID(), import_row_key: 'same' },
        { name: `${NAME_PREFIX}-n1` },
        { name: `${NAME_PREFIX}-n2` },
      ]);
    expect(error).toBeNull();
  });

  it('rejects an empty or over-long import_row_key', async () => {
    const empty = await service
      .from('uhp_clients')
      .insert({ name: `${NAME_PREFIX}-e`, import_batch_id: randomUUID(), import_row_key: '' });
    expect(empty.error?.code).toBe('23514');
    const long = await service.from('uhp_clients').insert({
      name: `${NAME_PREFIX}-l`,
      import_batch_id: randomUUID(),
      import_row_key: 'x'.repeat(65),
    });
    expect(long.error?.code).toBe('23514');
  });
});

describe('uhp_undo_client_import semantics (service role)', () => {
  const batch = randomUUID();
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const ids: Record<string, string> = {};

  async function addClient(label: string, extra: Record<string, unknown> = {}) {
    const { data, error } = await service
      .from('uhp_clients')
      .insert({
        name: `${NAME_PREFIX}-undo-${label}`,
        import_batch_id: batch,
        import_source: 'spreadsheet',
        import_row_key: label,
        created_by: associate.userId,
        created_at: hourAgo,
        updated_at: hourAgo,
        ...extra,
      })
      .select('id')
      .single();
    if (error) throw error;
    ids[label] = data.id as string;
    return ids[label] as string;
  }
  const outreach = (clientId: string, createdBy: string, title = 'Initial outreach') =>
    service.from('uhp_client_activities').insert({
      client_id: clientId,
      title,
      direction: 'outbound',
      created_by: createdBy,
    });
  const attachment = (clientId: string, label: string, createdBy: string) =>
    service.from('uhp_client_attachments').insert({
      client_id: clientId,
      storage_path: `rls-undo/${RUN}/${label}.png`,
      file_name: `${label}.png`,
      mime_type: 'image/png',
      file_size: 10,
      created_by: createdBy,
    });

  beforeAll(async () => {
    const untouched = await addClient('untouched');
    await outreach(untouched, associate.userId);
    await attachment(untouched, 'untouched', associate.userId);

    const noted = await addClient('noted');
    await service
      .from('uhp_client_notes')
      .insert({ client_id: noted, title: 'n', created_by: associate.userId });

    const worked = await addClient('worked');
    await outreach(worked, associate.userId);
    await outreach(worked, associate.userId, 'Follow-up call');

    const foreignOutreach = await addClient('foreignOutreach');
    await outreach(foreignOutreach, employee.userId);

    const foreignShot = await addClient('foreignShot');
    await attachment(foreignShot, 'foreignShot', employee.userId);

    // updated_at is the default (now), an hour after created_at: edited since import.
    await addClient('edited', { updated_at: undefined });

    // Another user's untouched client in the same batch.
    const other = await addClient('other', { created_by: employee.userId });
    await outreach(other, employee.userId);
  });

  afterAll(async () => {
    await service.from('uhp_clients').delete().eq('import_batch_id', batch);
  });

  const live = async (label: string) => {
    const { data } = await service
      .from('uhp_clients')
      .select('deleted_at')
      .eq('id', ids[label] as string)
      .single();
    return data?.deleted_at == null;
  };

  it('deletes only untouched clients of the actor and returns the removed attachments', async () => {
    const { data, error } = await service.rpc('uhp_undo_client_import', {
      p_batch_id: batch,
      p_actor_id: associate.userId,
      p_is_admin: false,
    });
    expect(error).toBeNull();
    expect(data).toEqual({
      deleted: 1,
      kept: 5,
      attachments: [{ id: expect.any(String), storage_path: `rls-undo/${RUN}/untouched.png` }],
    });

    expect(await live('untouched')).toBe(false);
    for (const kept of ['noted', 'worked', 'foreignOutreach', 'foreignShot', 'edited', 'other']) {
      expect(await live(kept), kept).toBe(true);
    }

    const { data: activities } = await service
      .from('uhp_client_activities')
      .select('deleted_at')
      .eq('client_id', ids.untouched as string);
    expect(activities?.every((a) => a.deleted_at)).toBe(true);
    const { data: kept } = await service
      .from('uhp_client_attachments')
      .select('deleted_at')
      .eq('client_id', ids.foreignShot as string);
    expect(kept?.every((a) => a.deleted_at === null)).toBe(true);
  });

  it('lets an admin actor undo another user untouched client but still keeps worked ones', async () => {
    const { data, error } = await service.rpc('uhp_undo_client_import', {
      p_batch_id: batch,
      p_actor_id: employee.userId,
      p_is_admin: true,
    });
    expect(error).toBeNull();
    expect(data).toMatchObject({ deleted: 1, kept: 5, attachments: [] });
    expect(await live('other')).toBe(false);
    expect(await live('foreignShot')).toBe(true);
  });

  it('is a no-op for an unknown batch', async () => {
    const { data } = await service.rpc('uhp_undo_client_import', {
      p_batch_id: randomUUID(),
      p_actor_id: associate.userId,
      p_is_admin: true,
    });
    expect(data).toEqual({ deleted: 0, kept: 0, attachments: [] });
  });
});

describe('uhp_clients: denied roles', () => {
  it('hides every client from an employee without a client_tracker grant', async () => {
    const { data, error } = await employee.client
      .from('uhp_clients')
      .select('id, import_batch_id')
      .like('name', `${NAME_PREFIX}%`);
    expect(error).toBeNull();
    expect(data ?? []).toEqual([]);
  });

  it('blocks an ungranted employee from inserting an imported client', async () => {
    const { data, error } = await employee.client
      .from('uhp_clients')
      .insert({
        name: `${NAME_PREFIX}-employee`,
        import_batch_id: randomUUID(),
        import_source: 'screenshot',
        import_row_key: 'employee-1',
      })
      .select('id');
    expect(error).not.toBeNull();
    expect(data ?? []).toEqual([]);
    const { data: leaked } = await service
      .from('uhp_clients')
      .select('id')
      .eq('name', `${NAME_PREFIX}-employee`);
    expect(leaked ?? []).toEqual([]);
  });

  it('blocks an ungranted employee from updating or deleting an existing client', async () => {
    await employee.client
      .from('uhp_clients')
      .update({ import_source: 'screenshot' })
      .eq('id', seededClientId);
    await employee.client.from('uhp_clients').delete().eq('id', seededClientId);
    const { data } = await service
      .from('uhp_clients')
      .select('import_source, deleted_at')
      .eq('id', seededClientId)
      .single();
    expect(data).toMatchObject({ import_source: null, deleted_at: null });
  });

  it('denies anonymous clients select and insert', async () => {
    const anon = anonClient();
    const { data } = await anon.from('uhp_clients').select('id').like('name', `${NAME_PREFIX}%`);
    expect(data ?? []).toEqual([]);
    const { error } = await anon.from('uhp_clients').insert({
      name: `${NAME_PREFIX}-anon`,
      import_batch_id: randomUUID(),
      import_row_key: 'anon-1',
    });
    expect(error).not.toBeNull();
    const { data: leaked } = await service
      .from('uhp_clients')
      .select('id')
      .eq('name', `${NAME_PREFIX}-anon`);
    expect(leaked ?? []).toEqual([]);
  });

  it('stops granted access once the grant is removed', async () => {
    if (!grantId) throw new Error('grant missing');
    await service.from('uhp_access_grants').delete().eq('id', grantId);
    grantId = null;
    const { data } = await associate.client
      .from('uhp_clients')
      .select('id')
      .eq('id', seededClientId);
    expect(data ?? []).toEqual([]);
    const { error } = await associate.client.from('uhp_clients').insert({
      name: `${NAME_PREFIX}-revoked`,
      import_batch_id: randomUUID(),
      import_row_key: 'r',
    });
    expect(error).not.toBeNull();
  });
});
