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

describe('uhp_clients import columns: granted associate', () => {
  it('can insert and select a client with the import columns', async () => {
    const { data: inserted, error } = await associate.client
      .from('uhp_clients')
      .insert({
        name: `${NAME_PREFIX}-granted`,
        import_batch_id: BATCH,
        import_source: 'spreadsheet',
        import_row_key: 'granted-1',
        created_by: associate.userId,
      })
      .select('id, import_batch_id, import_source, import_row_key')
      .single();
    expect(error).toBeNull();
    expect(inserted).toMatchObject({
      import_batch_id: BATCH,
      import_source: 'spreadsheet',
      import_row_key: 'granted-1',
    });

    const { data: read, error: readError } = await associate.client
      .from('uhp_clients')
      .select('id, import_batch_id, import_source, import_row_key')
      .eq('import_batch_id', BATCH);
    expect(readError).toBeNull();
    expect(read?.map((row) => row.id)).toContain(inserted?.id);
  });

  it('can still read clients that were not imported (new columns default to null)', async () => {
    const { data, error } = await associate.client
      .from('uhp_clients')
      .select('id, import_batch_id, import_source, import_row_key')
      .eq('id', seededClientId);
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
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

describe('uhp_clients import columns: denied roles', () => {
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
