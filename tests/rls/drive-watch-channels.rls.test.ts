import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { advanceNotification, checkNotification } from '../../apps/web/src/lib/drive-sync/channels';
import { anonClient, serviceClient } from './local-supabase';

/**
 * LOCAL stack only. drive_watch_channels is service-role job state: anon and signed-in users get
 * nothing, and the job RPCs are service-role only. The webhook checks first and advances only
 * after a successful dispatch (once per message number, never on an expired channel); renewals
 * take a per-file lease. Also the Drive sync root cause: a service-role content update with no
 * actor used to fail 23502; it now snapshots with a NULL changed_by.
 */

const service = serviceClient();
const FILE_ID = `rlsDriveFile${randomUUID().replace(/-/g, '')}`;
const CHANNEL = `dw-${randomUUID()}`;
const email = `rls-drive-watch-${randomUUID()}@example.com`;
const password = randomUUID();
let userId = '';
const sourceIds: string[] = [];

beforeAll(async () => {
  const { error } = await service.from('drive_watch_channels').insert({
    file_id: FILE_ID,
    channel_id: CHANNEL,
    resource_id: 'res-rls',
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  });
  if (error) throw error;
  const created = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) throw created.error ?? new Error('no user');
  userId = created.data.user.id;
});

afterAll(async () => {
  await service.from('drive_watch_channels').delete().eq('file_id', FILE_ID);
  if (sourceIds.length) await service.from('knowledge_sources').delete().in('id', sourceIds);
  if (userId) await service.auth.admin.deleteUser(userId);
});

describe('drive_watch_channels access (local stack)', () => {
  it('gives anon and signed-in users no read or write access', async () => {
    const anon = anonClient();
    const user = anonClient();
    const signedIn = await user.auth.signInWithPassword({ email, password });
    expect(signedIn.error).toBeNull();

    for (const client of [anon, user]) {
      const read = await client
        .from('drive_watch_channels')
        .select('file_id')
        .eq('file_id', FILE_ID);
      expect(read.data ?? []).toHaveLength(0);

      const insert = await client
        .from('drive_watch_channels')
        .insert({ file_id: `forged${randomUUID().replace(/-/g, '')}` });
      expect(insert.error).not.toBeNull();

      await client
        .from('drive_watch_channels')
        .update({ channel_id: 'dw-forged' })
        .eq('file_id', FILE_ID);

      for (const [fn, args] of [
        [
          'drive_channel_check',
          { p_channel_id: CHANNEL, p_resource_id: 'res-rls', p_message_number: 1 },
        ],
        [
          'drive_channel_advance',
          { p_channel_id: CHANNEL, p_resource_id: 'res-rls', p_message_number: 99 },
        ],
        ['claim_drive_channel_renewal', { p_file_id: FILE_ID, p_lease_seconds: 60 }],
        [
          'publish_knowledge_staging',
          {
            p_source_id: randomUUID(),
            p_run_id: randomUUID(),
            p_expected_fence: 0,
            p_expected_chunks: 0,
            p_title: 't',
            p_content: 'c',
            p_drive_file_id: FILE_ID,
            p_modified_time: new Date().toISOString(),
            p_synced_at: new Date().toISOString(),
          },
        ],
        ['discard_knowledge_staging', { p_source_id: randomUUID(), p_run_id: randomUUID() }],
        ['ensure_drive_knowledge_source', { p_drive_file_id: FILE_ID }],
        ['revoke_drive_knowledge_source', { p_drive_file_id: FILE_ID }],
      ] as const) {
        const { error } = await client.rpc(fn, args);
        // 42501: the function exists with these arguments and EXECUTE is refused.
        expect({ fn, code: error?.code }).toEqual({ fn, code: '42501' });
      }
    }
    const { data } = await service
      .from('drive_watch_channels')
      .select('channel_id, last_message_number')
      .eq('file_id', FILE_ID)
      .single();
    expect(data).toEqual({ channel_id: CHANNEL, last_message_number: 0 });
  });
});

describe('webhook check then advance (local stack)', () => {
  const note = { channelId: CHANNEL, resourceId: 'res-rls' };

  it('checks without advancing, so a failed dispatch can be redelivered', async () => {
    const first = await checkNotification(service, { ...note, messageNumber: 5 });
    expect(first).toEqual({ verdict: 'accepted', fileId: FILE_ID });
    // Dispatch "failed": nothing advanced, the redelivery is accepted again.
    expect((await checkNotification(service, { ...note, messageNumber: 5 })).verdict).toBe(
      'accepted'
    );
    expect(await advanceNotification(service, { ...note, messageNumber: 5 })).toBe(true);
    expect((await checkNotification(service, { ...note, messageNumber: 5 })).verdict).toBe(
      'duplicate'
    );
    expect((await checkNotification(service, { ...note, messageNumber: 4 })).verdict).toBe(
      'duplicate'
    );
    expect(await advanceNotification(service, { ...note, messageNumber: 4 })).toBe(false);
    expect(
      (await checkNotification(service, { ...note, channelId: 'dw-stale', messageNumber: 9 }))
        .verdict
    ).toBe('stale_channel');
  });

  it('lets exactly one concurrent advance through', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => advanceNotification(service, { ...note, messageNumber: 6 }))
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('reports an expired channel and never advances it', async () => {
    const fileId = `rlsDriveExp${randomUUID().replace(/-/g, '')}`;
    const channelId = `dw-${randomUUID()}`;
    const { error } = await service.from('drive_watch_channels').insert({
      file_id: fileId,
      channel_id: channelId,
      resource_id: 'res-exp',
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    if (error) throw error;
    try {
      const expired = { channelId, resourceId: 'res-exp', messageNumber: 3 };
      expect((await checkNotification(service, expired)).verdict).toBe('expired');
      expect(await advanceNotification(service, expired)).toBe(false);
    } finally {
      await service.from('drive_watch_channels').delete().eq('file_id', fileId);
    }
  });
});

describe('renewal lease (local stack)', () => {
  it('grants one concurrent claim per file and refuses an out-of-range lease', async () => {
    const fileId = `rlsDriveLease${randomUUID().replace(/-/g, '')}`;
    try {
      const claims = await Promise.all(
        Array.from({ length: 4 }, () =>
          service.rpc('claim_drive_channel_renewal', { p_file_id: fileId, p_lease_seconds: 60 })
        )
      );
      expect(claims.map((c) => c.error)).toEqual([null, null, null, null]);
      expect(claims.filter((c) => c.data === true)).toHaveLength(1);
      const bad = await service.rpc('claim_drive_channel_renewal', {
        p_file_id: fileId,
        p_lease_seconds: 5_000,
      });
      expect(bad.error).not.toBeNull();
    } finally {
      await service.from('drive_watch_channels').delete().eq('file_id', fileId);
    }
  });
});

describe('knowledge version snapshot (Drive sync root cause, local stack)', () => {
  it('snapshots a service-role sync of a source with no created_by, changed_by NULL', async () => {
    const { data, error } = await service
      .from('knowledge_sources')
      .insert({
        title: 'Fictional synced doc',
        source_type: 'url',
        url: 'https://docs.google.com/document/d/fictional',
        content: 'first revision',
        access_level: 'all',
        processing_status: 'ready',
      })
      .select('id')
      .single();
    if (error) throw error;
    sourceIds.push(data.id);

    const update = await service
      .from('knowledge_sources')
      .update({ content: 'second revision', processing_status: 'indexing' })
      .eq('id', data.id);
    expect(update.error).toBeNull();
    const { data: versions } = await service
      .from('knowledge_source_versions')
      .select('version_number, content, changed_by')
      .eq('source_id', data.id);
    expect(versions).toEqual([{ version_number: 1, content: 'first revision', changed_by: null }]);
  });

  it('still snapshots an edit with an attributable actor', async () => {
    const { data: owner } = await service
      .from('users')
      .select('id')
      .is('deleted_at', null)
      .limit(1)
      .single();
    const { data, error } = await service
      .from('knowledge_sources')
      .insert({
        title: 'Fictional manual source',
        source_type: 'manual',
        content: 'v1',
        created_by: owner?.id,
      })
      .select('id')
      .single();
    if (error) throw error;
    sourceIds.push(data.id);

    const update = await service
      .from('knowledge_sources')
      .update({ content: 'v2' })
      .eq('id', data.id);
    expect(update.error).toBeNull();
    const { data: versions } = await service
      .from('knowledge_source_versions')
      .select('version_number, content, changed_by')
      .eq('source_id', data.id);
    expect(versions).toEqual([{ version_number: 1, content: 'v1', changed_by: owner?.id }]);
  });
});
