import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HIDE_DRIVE_PLACEHOLDERS } from '../../apps/web/src/lib/drive-sync/placeholder';
import {
  type EmbedFn,
  checkRevision,
  recordSyncFailure,
  syncDocument,
} from '../../apps/web/src/lib/drive-sync/sync';
import { ingestDirect } from '../../scripts/drive/_drive-direct-ingest.mjs';
import { serviceClient, signInAs } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * LOCAL stack only (20261215200000, 20261215200002). A Drive Doc re-sync stages its chunks in
 * knowledge_embeddings_staging (service-role only, never searched) and publish_knowledge_staging
 * swaps them into knowledge_embeddings in one transaction:
 * - B1: a failure on the second batch leaves the old index fully searchable through
 *   match_unified_chunks_v2; the staged rows are never served and go on the next attempt.
 * - An employee session cannot read the staging table or call the staging functions.
 * - Search on ordinary uploaded sources is unchanged (no generation columns, no ready filter).
 * - B2: a Doc cleared to empty text publishes an empty index for that revision.
 * - B3: the knowledge_sources audit trigger rows carry neither the title nor the content.
 * - Version history snapshots system writes with a NULL changed_by.
 * - Fencing: revocation moves the fence; a run that read the old fence cannot publish (so it
 *   cannot reactivate the Doc); restored access publishes and reactivates; a source an admin
 *   switched off stays off; legacy non-Drive sources are never touched.
 *
 * Fixtures are fictional, inserted here and deleted in afterAll. Needs `pnpm e2e:seed`.
 */

const service = serviceClient();
const FILE_ID = `rlsStageDoc${randomUUID().replace(/-/g, '')}`;
const ADMIN_OFF_FILE_ID = `rlsStageOff${randomUUID().replace(/-/g, '')}`;
const FIRST_SYNC_FILE_ID = `rlsStageFirst${randomUUID().replace(/-/g, '')}`;
const CLI_FILE_ID = `rlsStageCli${randomUUID().replace(/-/g, '')}`;
const PLACEHOLDER_FILE_ID = `rlsStageHold${randomUUID().replace(/-/g, '')}`;
const HISTORY_FILE_ID = `rlsStageHist${randomUUID().replace(/-/g, '')}`;
const ALL_FILE_IDS = [
  HISTORY_FILE_ID,
  FILE_ID,
  ADMIN_OFF_FILE_ID,
  FIRST_SYNC_FILE_ID,
  CLI_FILE_ID,
  PLACEHOLDER_FILE_ID,
];
const TITLE = 'Fictional harbour roster TITLE_MARKER';
const savedKey = process.env.OPENAI_API_KEY;
const sourceIds: string[] = [];

const unitVector = (axis: number) => Array.from({ length: 1536 }, (_, i) => (i === axis ? 1 : 0));
const embedOnAxis =
  (axis: number): EmbedFn =>
  async (texts) => ({ embeddings: texts.map(() => unitVector(axis)), totalTokens: 0 });

/** About `chunks` chunks of fictional text (1,000-character chunks, 200 overlap). */
function docText(word: string, chunks: number): string {
  return `${word} CONTENT_MARKER roster line for the fictional depot. `
    .repeat(Math.ceil((chunks * 800) / 50))
    .slice(0, chunks * 800 + 100);
}

let minute = 0;
function fakeDrive(fileId: string, text: string, { sameRevision = false } = {}) {
  if (!sameRevision) minute += 1;
  const modifiedTime = new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString();
  const client = {
    files: {
      get: async () => ({
        data: {
          id: fileId,
          name: TITLE,
          mimeType: 'application/vnd.google-apps.document',
          modifiedTime,
        },
      }),
      export: async () => ({ data: text }),
    },
  };
  return () => client as never;
}

/** Service client whose second staging insert fails and whose cleanup after it also fails. */
function crashingAdmin(): SupabaseClient {
  let inserts = 0;
  return new Proxy(service, {
    get(target, prop, receiver) {
      if (prop === 'from') {
        return (table: string) => {
          const builder = target.from(table);
          if (table !== 'knowledge_embeddings_staging') return builder;
          return new Proxy(builder, {
            get(b, p, r) {
              if (p !== 'insert') return Reflect.get(b, p, r);
              return (rows: unknown) => {
                inserts += 1;
                if (inserts === 2)
                  return Promise.resolve({ data: null, error: { code: '08006', message: 'x' } });
                return b.insert(rows as never);
              };
            },
          });
        };
      }
      if (prop === 'rpc') {
        return (name: string, args: Record<string, unknown>) =>
          name === 'discard_knowledge_staging' && inserts >= 2
            ? Promise.resolve({ data: null, error: { code: '08006', message: 'x' } })
            : target.rpc(name, args);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

type SourceRow = {
  id: string;
  is_active: boolean;
  processing_status: string;
  content: string;
  metadata: Record<string, unknown>;
  drive_sync_fence: number;
  drive_inactive_reason: string | null;
};

async function source(fileId = FILE_ID): Promise<SourceRow> {
  const { data, error } = await service
    .from('knowledge_sources')
    .select(
      'id, is_active, processing_status, content, metadata, drive_sync_fence, drive_inactive_reason'
    )
    .eq('metadata->>google_drive_file_id', fileId)
    .single();
  if (error) throw error;
  if (!sourceIds.includes(data.id)) sourceIds.push(data.id);
  return data as SourceRow;
}

async function served(id: string, axis: number): Promise<string[]> {
  const { data, error } = await service.rpc('match_unified_chunks_v2', {
    query_embedding: JSON.stringify(unitVector(axis)),
    query_text: 'roster',
    allowed_access_levels: ['all', 'admin'],
    include_bsb: false,
    source_ids: [id],
  });
  if (error) throw error;
  return ((data ?? []) as Array<{ source_id: string; chunk_id: string }>)
    .filter((row) => row.source_id === id)
    .map((row) => row.chunk_id);
}

async function servingIds(id: string): Promise<string[]> {
  const { data, error } = await service
    .from('knowledge_embeddings')
    .select('id')
    .eq('source_id', id);
  if (error) throw error;
  return (data ?? []).map((row: { id: string }) => row.id).sort();
}

async function stagedCount(id: string): Promise<number> {
  const { count, error } = await service
    .from('knowledge_embeddings_staging')
    .select('source_id', { count: 'exact', head: true })
    .eq('source_id', id);
  if (error) throw error;
  return count ?? 0;
}

beforeAll(() => {
  process.env.OPENAI_API_KEY = 'OPENAI_KEY_MARKER';
});

afterAll(async () => {
  process.env.OPENAI_API_KEY = savedKey;
  await service.from('drive_watch_channels').delete().in('file_id', ALL_FILE_IDS);
  if (sourceIds.length) {
    await service.from('knowledge_source_versions').delete().in('source_id', sourceIds);
    await service.from('knowledge_sources').delete().in('id', sourceIds);
  }
});

describe('Drive index staging (local stack)', () => {
  let oldIds: string[] = [];

  it('publishes the first sync as one ready, active index', async () => {
    const result = await syncDocument({
      admin: service,
      drive: fakeDrive(FILE_ID, docText('alpha', 80)),
      fileId: FILE_ID,
      embed: embedOnAxis(0),
    });
    expect(result.status).toBe('processed');
    const row = await source();
    expect(row).toMatchObject({
      is_active: true,
      processing_status: 'ready',
      drive_inactive_reason: null,
    });
    oldIds = await servingIds(row.id);
    expect(oldIds.length).toBeGreaterThan(50);
    expect(await stagedCount(row.id)).toBe(0);
    const hits = await served(row.id, 0);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((id) => oldIds.includes(id))).toBe(true);
  });

  it('B1: a failed second batch leaves the old index fully intact and searchable', async () => {
    await expect(
      syncDocument({
        admin: crashingAdmin(),
        drive: fakeDrive(FILE_ID, docText('bravo', 80)),
        fileId: FILE_ID,
        embed: embedOnAxis(1),
      })
    ).rejects.toMatchObject({ code: 'db_unavailable', retriable: true });

    const after = await source();
    expect(after).toMatchObject({ is_active: true, processing_status: 'ready' });
    expect(after.content).toContain('alpha');
    expect(await servingIds(after.id)).toEqual(oldIds);
    // The first batch is still staged (cleanup "crashed") but never served.
    expect(await stagedCount(after.id)).toBe(50);
    for (const axis of [0, 1]) {
      const hits = await served(after.id, axis);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((id) => oldIds.includes(id))).toBe(true);
    }
  });

  it('an employee session cannot read or write the staging table or call its functions', async () => {
    const row = await source();
    expect(await stagedCount(row.id)).toBe(50);
    const { client } = await signInAs('employee');
    const read = await client
      .from('knowledge_embeddings_staging')
      .select('source_id')
      .eq('source_id', row.id);
    expect(read.data ?? []).toHaveLength(0);
    const insert = await client.from('knowledge_embeddings_staging').insert({
      source_id: row.id,
      run_id: randomUUID(),
      chunk_index: 999,
      chunk_text: 'forged',
      embedding: JSON.stringify(unitVector(0)),
    });
    expect(insert.error).not.toBeNull();
    const discard = await client.rpc('discard_knowledge_staging', {
      p_source_id: row.id,
      p_run_id: randomUUID(),
    });
    expect(discard.error).not.toBeNull();
    const ensure = await client.rpc('ensure_drive_knowledge_source', {
      p_drive_file_id: PLACEHOLDER_FILE_ID,
    });
    expect(ensure.error).not.toBeNull();
    expect(discard.error).not.toBeNull();
    expect(await stagedCount(row.id)).toBe(50);
  });

  it('B1: the next attempt publishes only its own run; the crashed run goes once abandoned', async () => {
    const before = await source();
    // Abandoned for over an hour: the next attempt's cleanup may remove it.
    const session = SqlSession.open();
    try {
      await session.run(
        `UPDATE public.knowledge_embeddings_staging SET created_at = now() - interval '2 hours' WHERE source_id = '${before.id}';`
      );
    } finally {
      await session.close();
    }
    const result = await syncDocument({
      admin: service,
      drive: fakeDrive(FILE_ID, docText('charlie', 2)),
      fileId: FILE_ID,
      embed: embedOnAxis(2),
    });
    expect(result.status).toBe('processed');
    const row = await source();
    expect(await stagedCount(row.id)).toBe(0);
    const current = await servingIds(row.id);
    expect(current.some((id) => oldIds.includes(id))).toBe(false);
    const hits = await served(row.id, 2);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((id) => current.includes(id))).toBe(true);
  });

  it('a publish waiting on a concurrent discard of its run leaves the live index intact', async () => {
    const row = await source();
    const live = await servingIds(row.id);
    const runId = randomUUID();
    const staged = Array.from({ length: 3 }, (_, i) => ({
      source_id: row.id,
      run_id: runId,
      chunk_index: i,
      chunk_text: `Fictional staged roster line ${i}.`,
      embedding: JSON.stringify(unitVector(11)),
    }));
    expect((await service.from('knowledge_embeddings_staging').insert(staged)).error).toBeNull();

    const session = SqlSession.open();
    try {
      // The discard has deleted the run's rows but not committed when publish reaches them.
      await session.run(
        `BEGIN; DELETE FROM public.knowledge_embeddings_staging WHERE run_id = '${runId}';`
      );
      const publish = service.rpc('publish_knowledge_staging', {
        p_source_id: row.id,
        p_run_id: runId,
        p_expected_fence: row.drive_sync_fence,
        p_expected_chunks: 3,
        p_title: 'Fictional racing title',
        p_content: 'Fictional racing content',
        p_drive_file_id: FILE_ID,
        p_modified_time: new Date(Date.UTC(2026, 11, 2)).toISOString(),
        p_synced_at: new Date().toISOString(),
      });
      await session.waitForLockWaiter('publish_knowledge_staging', publish);
      await session.run('COMMIT;');
      expect(await publish).toMatchObject({ data: 'count_mismatch', error: null });
    } finally {
      await session.close();
    }
    expect(await servingIds(row.id)).toEqual(live);
    expect((await source()).content).toBe(row.content);
  });

  it('a copy that inserts fewer rows than expected raises and rolls back the delete', async () => {
    const row = await source();
    const live = await servingIds(row.id);
    const runId = randomUUID();
    const staged = Array.from({ length: 3 }, (_, i) => ({
      source_id: row.id,
      run_id: runId,
      chunk_index: i,
      chunk_text: `Fictional staged roster line ${i}.`,
      embedding: JSON.stringify(unitVector(12)),
    }));
    expect((await service.from('knowledge_embeddings_staging').insert(staged)).error).toBeNull();

    // Stands in for rows vanishing between the count and the copy: the copy loses one row.
    const fn = `pg_temp_drop_${runId.replace(/-/g, '')}`;
    const session = SqlSession.open();
    try {
      await session.run(
        `CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF NEW.source_id = '${row.id}' AND NEW.chunk_index = 1 THEN RETURN NULL; END IF; RETURN NEW; END $f$;
         CREATE TRIGGER ${fn} BEFORE INSERT ON public.knowledge_embeddings FOR EACH ROW EXECUTE FUNCTION public.${fn}();`
      );
      const result = await service.rpc('publish_knowledge_staging', {
        p_source_id: row.id,
        p_run_id: runId,
        p_expected_fence: row.drive_sync_fence,
        p_expected_chunks: 3,
        p_title: 'Fictional short title',
        p_content: 'Fictional short content',
        p_drive_file_id: FILE_ID,
        p_modified_time: new Date(Date.UTC(2026, 11, 3)).toISOString(),
        p_synced_at: new Date().toISOString(),
      });
      expect(result.error?.code).toBe('P0001');
    } finally {
      await session.run(
        `DROP TRIGGER IF EXISTS ${fn} ON public.knowledge_embeddings; DROP FUNCTION IF EXISTS public.${fn}();`
      );
      await session.close();
    }
    expect(await servingIds(row.id)).toEqual(live);
    expect((await source()).content).toBe(row.content);
    // The staged run survives the rollback; this run's own cleanup removes it.
    expect(
      (await service.rpc('discard_knowledge_staging', { p_source_id: row.id, p_run_id: runId }))
        .data
    ).toBe(3);
  });

  it('snapshots the system write with a NULL changed_by', async () => {
    const row = await source();
    const { data, error } = await service
      .from('knowledge_source_versions')
      .select('changed_by')
      .eq('source_id', row.id);
    if (error) throw error;
    expect((data ?? []).length).toBeGreaterThan(0);
    expect((data ?? []).every((v: { changed_by: string | null }) => v.changed_by === null)).toBe(
      true
    );
  });

  it('B3: audit trigger rows for the insert and the re-syncs carry no title or content', async () => {
    const row = await source();
    const { data, error } = await service
      .from('audit_logs')
      .select('operation, old_values, new_values')
      .eq('table_name', 'knowledge_sources')
      .eq('record_id', row.id);
    if (error) throw error;
    const rows = data ?? [];
    expect(rows.some((r: { operation: string }) => r.operation === 'INSERT')).toBe(true);
    expect(rows.some((r: { operation: string }) => r.operation === 'UPDATE')).toBe(true);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('TITLE_MARKER');
    expect(serialized).not.toContain('CONTENT_MARKER');
    for (const r of rows.filter((x: { new_values: unknown }) => x.new_values !== null) as Array<{
      new_values: Record<string, unknown>;
    }>) {
      expect(r.new_values).toMatchObject({ content_redacted: true });
      expect(r.new_values).not.toHaveProperty('title');
      expect(r.new_values).not.toHaveProperty('content');
    }
  });

  it('B2: a Doc cleared to empty text commits an empty index for that revision', async () => {
    const drive = fakeDrive(FILE_ID, '   \n');
    const result = await syncDocument({
      admin: service,
      drive,
      fileId: FILE_ID,
      embed: embedOnAxis(3),
    });
    expect(result.status).toBe('cleared');
    const row = await source();
    expect(row).toMatchObject({ processing_status: 'ready', content: '   \n' });
    expect(await servingIds(row.id)).toHaveLength(0);
    const stored = (await drive().files.get()).data.modifiedTime;
    expect(row.metadata.google_drive_modified_time).toBe(stored);
  });
});

describe('revocation fence (local stack)', () => {
  it('a run that started before a revocation cannot publish or reactivate the Doc', async () => {
    await syncDocument({
      admin: service,
      drive: fakeDrive(FILE_ID, docText('delta', 2)),
      fileId: FILE_ID,
      embed: embedOnAxis(4),
    });
    const before = await source();
    expect(before.is_active).toBe(true);
    const servedBefore = await servingIds(before.id);

    // The revocation lands while this run is embedding.
    const revokingEmbed: EmbedFn = async (texts) => {
      await recordSyncFailure(service, FILE_ID, 'google_access_revoked');
      return embedOnAxis(5)(texts);
    };
    await expect(
      syncDocument({
        admin: service,
        drive: fakeDrive(FILE_ID, docText('echo', 2)),
        fileId: FILE_ID,
        embed: revokingEmbed,
        fence: before.drive_sync_fence,
      })
    ).rejects.toMatchObject({ code: 'sync_fenced', retriable: false });

    const after = await source();
    expect(after).toMatchObject({
      is_active: false,
      drive_inactive_reason: 'drive_revoked',
      drive_sync_fence: before.drive_sync_fence + 1,
    });
    expect(after.content).toContain('delta');
    expect(await servingIds(after.id)).toEqual(servedBefore);
    expect(await stagedCount(after.id)).toBe(0);
    expect(await served(after.id, 4)).toHaveLength(0);
  });

  it('restored access with no edit publishes the same revision and reactivates the Doc', async () => {
    const revoked = await source();
    const result = await syncDocument({
      admin: service,
      drive: fakeDrive(FILE_ID, docText('delta', 2), { sameRevision: true }),
      fileId: FILE_ID,
      embed: embedOnAxis(6),
      fence: revoked.drive_sync_fence,
    });
    expect(result.status).toBe('processed');
    const restored = await source();
    expect(restored).toMatchObject({ is_active: true, drive_inactive_reason: null });
    expect((await served(restored.id, 6)).length).toBeGreaterThan(0);
  });

  it('never re-enables a source an admin switched off, even across a revocation', async () => {
    await syncDocument({
      admin: service,
      drive: fakeDrive(ADMIN_OFF_FILE_ID, docText('foxtrot', 2)),
      fileId: ADMIN_OFF_FILE_ID,
      embed: embedOnAxis(7),
    });
    const live = await source(ADMIN_OFF_FILE_ID);
    expect(live.is_active).toBe(true);
    const off = await service
      .from('knowledge_sources')
      .update({ is_active: false })
      .eq('id', live.id);
    expect(off.error).toBeNull();

    await syncDocument({
      admin: service,
      drive: fakeDrive(ADMIN_OFF_FILE_ID, docText('golf', 2)),
      fileId: ADMIN_OFF_FILE_ID,
      embed: embedOnAxis(8),
    });
    expect(await source(ADMIN_OFF_FILE_ID)).toMatchObject({
      is_active: false,
      drive_inactive_reason: null,
    });

    await recordSyncFailure(service, ADMIN_OFF_FILE_ID, 'google_access_revoked');
    const fenced = await source(ADMIN_OFF_FILE_ID);
    expect(fenced).toMatchObject({ is_active: false, drive_inactive_reason: null });
    await syncDocument({
      admin: service,
      drive: fakeDrive(ADMIN_OFF_FILE_ID, docText('hotel', 2)),
      fileId: ADMIN_OFF_FILE_ID,
      embed: embedOnAxis(9),
    });
    expect((await source(ADMIN_OFF_FILE_ID)).is_active).toBe(false);
  });

  it('a re-enabled source loses the pipeline reason, so a later admin switch-off sticks', async () => {
    const row = await source();
    await service.from('knowledge_sources').update({ is_active: false }).eq('id', row.id);
    await recordSyncFailure(service, FILE_ID, 'google_access_revoked');
    expect((await source()).drive_inactive_reason).toBeNull();
    await service.from('knowledge_sources').update({ is_active: true }).eq('id', row.id);
  });
});

describe('pre-export fence on a first sync and in the CLI (local stack)', () => {
  it('a revocation during a first sync blocks its publish', async () => {
    const drive = fakeDrive(FIRST_SYNC_FILE_ID, docText('india', 2));
    const step1 = await checkRevision({
      admin: service,
      drive,
      fileId: FIRST_SYNC_FILE_ID,
      force: false,
    });
    expect(step1).toEqual({ action: 'sync', fence: 0 });
    // Step 1 left a placeholder, so the revocation has a row to fence.
    const placeholder = await source(FIRST_SYNC_FILE_ID);
    expect(placeholder).toMatchObject({
      is_active: false,
      drive_inactive_reason: 'drive_pending',
      processing_status: 'pending',
      content: null,
    });

    const revokingEmbed: EmbedFn = async (texts) => {
      await recordSyncFailure(service, FIRST_SYNC_FILE_ID, 'google_access_revoked');
      return embedOnAxis(13)(texts);
    };
    await expect(
      syncDocument({
        admin: service,
        drive,
        fileId: FIRST_SYNC_FILE_ID,
        embed: revokingEmbed,
        fence: step1.action === 'sync' ? step1.fence : -1,
      })
    ).rejects.toMatchObject({ code: 'sync_fenced', retriable: false });

    const after = await source(FIRST_SYNC_FILE_ID);
    expect(after).toMatchObject({ is_active: false, drive_sync_fence: 1, content: null });
    expect(await servingIds(after.id)).toHaveLength(0);
    expect(await stagedCount(after.id)).toBe(0);
  });

  it('the CLI reads the fence before export: a revocation before publish blocks it', async () => {
    const embed = async (texts: string[]) => texts.map(() => unitVector(14));
    const first = await ingestDirect({
      supabase: service,
      drive: fakeDrive(CLI_FILE_ID, docText('juliet', 2))(),
      embed,
      fileId: CLI_FILE_ID,
    });
    expect(first).toMatchObject({ cleared: false });
    const live = await source(CLI_FILE_ID);
    expect(live.is_active).toBe(true);
    const liveIds = await servingIds(live.id);

    const drive = fakeDrive(CLI_FILE_ID, docText('kilo', 2))();
    const exportDoc = drive.files.export;
    let exported = false;
    drive.files.export = async () => {
      exported = true;
      return exportDoc();
    };
    const revokingEmbed = async (texts: string[]) => {
      expect(exported).toBe(true);
      await recordSyncFailure(service, CLI_FILE_ID, 'google_access_revoked');
      return embed(texts);
    };
    await expect(
      ingestDirect({ supabase: service, drive, embed: revokingEmbed, fileId: CLI_FILE_ID })
    ).rejects.toThrow('publish_fenced');

    const after = await source(CLI_FILE_ID);
    expect(after).toMatchObject({ is_active: false, drive_inactive_reason: 'drive_revoked' });
    expect(after.content).toContain('juliet');
    expect(await servingIds(after.id)).toEqual(liveIds);
    expect(await stagedCount(after.id)).toBe(0);
  });

  it('a placeholder is never searched and is hidden from the admin list', async () => {
    const { data, error } = await service.rpc('ensure_drive_knowledge_source', {
      p_drive_file_id: PLACEHOLDER_FILE_ID,
    });
    if (error) throw error;
    const [row] = data as Array<{ source_id: string; fence: number }>;
    if (!row) throw new Error('no placeholder');
    sourceIds.push(row.source_id);
    // Idempotent: a second call returns the same row.
    const again = await service.rpc('ensure_drive_knowledge_source', {
      p_drive_file_id: PLACEHOLDER_FILE_ID,
    });
    expect(again.data).toEqual([row]);

    expect(await served(row.source_id, 0)).toHaveLength(0);
    const listed = await service
      .from('knowledge_sources')
      .select('id')
      .is('deleted_at', null)
      .or(HIDE_DRIVE_PLACEHOLDERS)
      .in('id', [row.source_id, ...sourceIds.filter((id) => id !== row.source_id)]);
    if (listed.error) throw listed.error;
    const ids = (listed.data ?? []).map((r: { id: string }) => r.id);
    expect(ids).not.toContain(row.source_id);
    // Published and revoked Drive sources and ordinary sources stay listed.
    expect(ids).toContain((await source()).id);
    expect(ids).toContain((await source(CLI_FILE_ID)).id);
  });
});

describe('version history and placeholders (local stack)', () => {
  const versions = async (id: string) => {
    const { data, error } = await service
      .from('knowledge_source_versions')
      .select('version_number, title')
      .eq('source_id', id)
      .order('version_number', { ascending: true });
    if (error) throw error;
    return data ?? [];
  };

  it('renaming an ordinary source with no content and no Drive reason still snapshots', async () => {
    const { data, error } = await service
      .from('knowledge_sources')
      .insert({
        title: 'Fictional depot handbook',
        source_type: 'pdf',
        file_path: `fictional/${randomUUID()}.pdf`,
        content: null,
        access_level: 'all',
        processing_status: 'ready',
      })
      .select('id, content, drive_inactive_reason')
      .single();
    if (error) throw error;
    sourceIds.push(data.id);
    expect(data).toMatchObject({ content: null, drive_inactive_reason: null });

    const rename = await service
      .from('knowledge_sources')
      .update({ title: 'Fictional depot handbook (2027)' })
      .eq('id', data.id);
    expect(rename.error).toBeNull();
    expect(await versions(data.id)).toEqual([
      { version_number: 1, title: 'Fictional depot handbook' },
    ]);
  });

  it("a placeholder's first publish is not snapshotted; the next re-sync is", async () => {
    await syncDocument({
      admin: service,
      drive: fakeDrive(HISTORY_FILE_ID, docText('lima', 2)),
      fileId: HISTORY_FILE_ID,
      embed: embedOnAxis(15),
    });
    const published = await source(HISTORY_FILE_ID);
    expect(published).toMatchObject({ is_active: true, drive_inactive_reason: null });
    expect(await versions(published.id)).toEqual([]);

    await syncDocument({
      admin: service,
      drive: fakeDrive(HISTORY_FILE_ID, docText('mike', 2)),
      fileId: HISTORY_FILE_ID,
      embed: embedOnAxis(16),
    });
    expect(await versions(published.id)).toEqual([{ version_number: 1, title: TITLE }]);
  });
});

describe('ordinary uploaded sources (local stack)', () => {
  let legacyId = '';
  const LEGACY_FILE_MARKER = `rlsLegacyNotDrive${randomUUID().replace(/-/g, '')}`;

  it('are searched exactly as before, whatever their processing status', async () => {
    const { data, error } = await service
      .from('knowledge_sources')
      .insert({
        title: 'Fictional legacy policy',
        source_type: 'manual',
        content: 'Fictional legacy policy text for the depot roster.',
        access_level: 'all',
        processing_status: 'pending',
      })
      .select('id')
      .single();
    if (error) throw error;
    legacyId = data.id;
    sourceIds.push(data.id);
    const chunk = {
      source_id: data.id,
      chunk_index: 0,
      chunk_text: 'Fictional legacy policy text for the depot roster.',
      embedding: JSON.stringify(unitVector(10)),
    };
    expect((await service.from('knowledge_embeddings').insert(chunk)).error).toBeNull();
    expect((await service.from('knowledge_embeddings').insert(chunk)).error?.code).toBe('23505');
    expect(await served(data.id, 10)).toHaveLength(1);
    // No staging columns leaked into the serving table.
    const generation = await service.from('knowledge_embeddings').select('generation').limit(1);
    expect(generation.error).not.toBeNull();
  });

  it('are never touched by the Drive publish or revoke functions', async () => {
    const publish = await service.rpc('publish_knowledge_staging', {
      p_source_id: legacyId,
      p_run_id: randomUUID(),
      p_expected_fence: 0,
      p_expected_chunks: 0,
      p_title: 'Forged',
      p_content: 'Forged',
      p_drive_file_id: LEGACY_FILE_MARKER,
      p_modified_time: new Date().toISOString(),
      p_synced_at: new Date().toISOString(),
    });
    expect(publish).toMatchObject({ data: 'missing', error: null });
    const revoke = await service.rpc('revoke_drive_knowledge_source', {
      p_drive_file_id: LEGACY_FILE_MARKER,
    });
    expect(revoke).toMatchObject({ data: 0, error: null });
    const { data } = await service
      .from('knowledge_sources')
      .select('title, is_active, drive_sync_fence')
      .eq('id', legacyId)
      .single();
    expect(data).toEqual({
      title: 'Fictional legacy policy',
      is_active: true,
      drive_sync_fence: 0,
    });
    expect(await served(legacyId, 10)).toHaveLength(1);
  });
});
