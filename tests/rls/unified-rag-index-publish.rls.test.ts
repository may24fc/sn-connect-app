import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chunkBsbNote } from '../../apps/web/src/lib/ai/rag/bsb-chunks';
import { type EmbedBatchFn, indexBsbSource } from '../../apps/web/src/lib/ai/rag/bsb-index';
import { findStaleNotes } from '../../apps/web/src/lib/ai/rag/bsb-reconcile';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { anonClient, localEnv, serviceClient } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * PR2 review round 1 (20261211000006), against the LOCAL stack only:
 *
 * - B2: `bsb_note_index_publish` replaces a revision's chunks and sets the ready mark in one
 *   transaction, serialized per note. Two overlapping workers, one interrupted midway (its
 *   transaction rolls back while the other waits), end with a ready mark whose count matches the
 *   stored chunks; a reader never sees a ready mark over missing chunks. A chunk-count mismatch
 *   has its own SQLSTATE (BSB01), distinct from supersession (23514).
 * - `bsb_note_index_record_attempt` counts attempts atomically and never downgrades ready.
 * - B3: `sweep_ineligible_bsb_content_v2` reports drained = false when a lock was skipped, and
 *   true once the work is done.
 * - S1: `bsb_index_candidates` applies eligibility, staleness and attempt order before its
 *   limit, so a note beyond PostgREST's 1,000-row cap is still selected.
 * - All new functions are service-role only.
 *
 * Fixtures are fictional, inserted here and deleted in afterAll.
 */

const service = serviceClient();
const runId = randomUUID();
const prefix = `rls-publish-${runId}`;
const ids: Record<string, string> = {};

const unitVector = (axis: number) => Array.from({ length: 1536 }, (_, i) => (i === axis ? 1 : 0));
const unitEmbed: EmbedBatchFn = async (texts, { gate }) => {
  if (gate && !(await gate())) throw new Error('gate closed');
  return { embeddings: texts.map((_, i) => unitVector(i % 1536)), totalTokens: 0 };
};

function text(seed: string, paragraphs = 80): string {
  return Array.from(
    { length: paragraphs },
    (_, i) =>
      `Paragraph ${i + 1} of the ${seed} fixture: the fictional team reviewed the roster and agreed on the next step.`
  ).join('\n\n');
}

function noteFields(key: string, body: string, overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    drive_file_id: `${prefix}-${key}`,
    title: `Publish fixture ${key} ${runId}`,
    source_modified_at: new Date(Date.now() - 3_600_000).toISOString(),
    source_owner_email: 'owner@example.test',
    classification: 'Imported Google Doc',
    retention_rule: 'never',
    processor: 'openai',
    acl_checked_at: now,
    decided_at: now,
    decision: 'approved',
    approval_origin: 'auto',
    import_source: 'auto',
    imported_by: null,
    reviewer_id: null,
    okf: parseOkfV02(body),
    ...overrides,
  };
}

async function insertNote(key: string, overrides: Record<string, unknown> = {}) {
  const { data, error } = await service
    .from('bsb_okf_sources')
    .insert(noteFields(key, text(key), overrides))
    .select('id')
    .single();
  if (error || !data) throw error ?? new Error(`no ${key} note`);
  ids[key] = (data as { id: string }).id;
  return ids[key];
}

async function snapshot(id: string) {
  const { data, error } = await service
    .from('bsb_okf_sources')
    .select('content_revision,source_modified_at,okf')
    .eq('id', id)
    .single();
  if (error || !data) throw error ?? new Error('note missing');
  const row = data as {
    content_revision: number;
    source_modified_at: string;
    okf: { sourceText: string };
  };
  return {
    revision: row.content_revision,
    version: row.source_modified_at,
    text: row.okf.sourceText,
  };
}

function chunkPayload(sourceText: string, count?: number) {
  const chunks = chunkBsbNote(sourceText).slice(0, count);
  return chunks.map((chunk, i) => ({
    chunk_index: chunk.chunkIndex,
    start_offset: chunk.startOffset,
    end_offset: chunk.endOffset,
    content_sha256: chunk.sha256,
    chunk_text: chunk.text,
    embedding: unitVector(i),
  }));
}

async function state(id: string) {
  const { data } = await service
    .from('bsb_note_index_state')
    .select('status,indexed_revision,chunk_count,attempt_count,last_error_code')
    .eq('source_id', id)
    .maybeSingle();
  return data as {
    status: string;
    indexed_revision: number | null;
    chunk_count: number;
    attempt_count: number;
    last_error_code: string | null;
  } | null;
}

async function storedChunks(id: string, revision?: number) {
  let query = service
    .from('bsb_note_chunks')
    .select('id', { count: 'exact', head: true })
    .eq('source_id', id);
  if (revision !== undefined) query = query.eq('source_revision', revision);
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

beforeAll(async () => {
  expect(new URL(localEnv.url).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
  await insertNote('race');
  await insertNote('commitRace');
  await insertNote('plain');
  await insertNote('attempts');
}, 60_000);

afterAll(async () => {
  const { data } = await service
    .from('bsb_okf_sources')
    .select('id')
    .like('drive_file_id', `${prefix}-%`);
  const all = ((data ?? []) as Array<{ id: string }>).map((row) => row.id);
  for (let i = 0; i < all.length; i += 200) {
    const batch = all.slice(i, i + 200);
    await service.from('audit_logs').delete().in('record_id', batch);
  }
  await service.from('bsb_okf_sources').delete().like('drive_file_id', `${prefix}-%`);
}, 120_000);

describe('privileges', () => {
  it.each([
    [
      'bsb_note_index_publish',
      {
        p_source_id: randomUUID(),
        p_revision: 1,
        p_version: new Date().toISOString(),
        p_chunks: [],
      },
    ],
    ['bsb_note_index_record_attempt', { p_source_id: randomUUID(), p_status: 'pending' }],
    ['sweep_ineligible_bsb_content_v2', { p_limit: 1 }],
    ['bsb_index_candidates', { p_limit: 1 }],
  ])('refuses %s to anon (service role only)', async (name, args) => {
    const { error } = await anonClient().rpc(name, args);
    expect(error?.code).toBe('42501');
  });
});

describe('atomic publish (B2)', () => {
  it('publishes chunks and the ready mark together, and a second publish replaces them', async () => {
    const id = ids.plain as string;
    const snap = await snapshot(id);
    const first = chunkPayload(snap.text);
    const { data, error } = await service.rpc('bsb_note_index_publish', {
      p_source_id: id,
      p_revision: snap.revision,
      p_version: snap.version,
      p_chunks: first,
    });
    expect(error).toBeNull();
    expect(data).toBe(first.length);
    expect(await state(id)).toMatchObject({
      status: 'ready',
      indexed_revision: snap.revision,
      chunk_count: first.length,
    });
    expect(await storedChunks(id, snap.revision)).toBe(first.length);

    expect(first.length).toBeGreaterThan(1);
    const second = chunkPayload(snap.text, 1);
    const again = await service.rpc('bsb_note_index_publish', {
      p_source_id: id,
      p_revision: snap.revision,
      p_version: snap.version,
      p_chunks: second,
    });
    expect(again.error).toBeNull();
    expect(await state(id)).toMatchObject({ status: 'ready', chunk_count: 1 });
    expect(await storedChunks(id, snap.revision)).toBe(1);
  });

  it('refuses a stale revision or version with 23514 and writes nothing', async () => {
    const id = ids.attempts as string;
    const snap = await snapshot(id);
    for (const [revision, version] of [
      [snap.revision + 1, snap.version],
      [snap.revision, new Date(0).toISOString()],
    ] as const) {
      const { error } = await service.rpc('bsb_note_index_publish', {
        p_source_id: id,
        p_revision: revision,
        p_version: version,
        p_chunks: chunkPayload(snap.text, 1),
      });
      expect(error?.code).toBe('23514');
    }
    expect(await storedChunks(id)).toBe(0);
    expect(await state(id)).toBeNull();
  });

  it('refuses malformed input with 22023', async () => {
    const id = ids.attempts as string;
    const snap = await snapshot(id);
    const { error } = await service.rpc('bsb_note_index_publish', {
      p_source_id: id,
      p_revision: snap.revision,
      p_version: snap.version,
      p_chunks: [],
    });
    expect(error?.code).toBe('22023');
  });

  it('reports a ready mark with the wrong chunk count as BSB01, not as supersession', async () => {
    const id = ids.plain as string;
    const snap = await snapshot(id);
    const { error } = await service.from('bsb_note_index_state').upsert({
      source_id: id,
      status: 'ready',
      indexed_revision: snap.revision,
      indexed_version: snap.version,
      ready_at: new Date().toISOString(),
      chunk_count: 99,
    });
    expect(error?.code).toBe('BSB01');
  });

  it('two overlapping workers, one interrupted midway: the survivor publishes a complete set', async () => {
    const id = ids.race as string;
    const snap = await snapshot(id);
    const session = SqlSession.open();
    try {
      // Worker A: publishes 1 chunk inside a transaction it never commits (it dies midway).
      const payloadA = JSON.stringify(chunkPayload(snap.text, 1));
      await session.run(
        `BEGIN; SELECT public.bsb_note_index_publish(${sqlString(id)}::uuid, ${snap.revision}, ${sqlString(snap.version)}::timestamptz, ${sqlString(payloadA)}::jsonb);`
      );
      // Worker B: the real indexer, through the API. It waits on A (A's uncommitted state row
      // blocks B's attempt record; A's per-note lock would block B's publish).
      const pending = indexBsbSource({ admin: service, embed: unitEmbed }, id);
      await session.waitForLockWaiter('bsb_note_index_', pending);

      // While A holds its uncommitted set, readers see no ready mark and no chunks.
      expect((await state(id))?.status ?? null).not.toBe('ready');
      expect(await storedChunks(id)).toBe(0);

      await session.run('ROLLBACK;');
      const result = await pending;
      expect(result.outcome).toBe('indexed');
      const full = chunkBsbNote(snap.text).length;
      expect(result.chunks).toBe(full);
      expect(await state(id)).toMatchObject({
        status: 'ready',
        indexed_revision: snap.revision,
        chunk_count: full,
      });
      expect(await storedChunks(id, snap.revision)).toBe(full);
    } finally {
      await session.run('ROLLBACK;').catch(() => undefined);
      await session.close();
    }
  }, 60_000);

  // PR2 follow-up (20261211000008): the indexer now stages and finalizes, and staging refuses a
  // revision that is already ready (BSB03). The later worker leaves the published set alone
  // instead of replacing it, so rows that may be served are never rewritten.
  it('two overlapping workers that both finish: the later one finds the revision published and leaves it', async () => {
    const id = ids.commitRace as string;
    const snap = await snapshot(id);
    const session = SqlSession.open();
    try {
      const payloadA = JSON.stringify(chunkPayload(snap.text, 1));
      await session.run(
        `BEGIN; SELECT public.bsb_note_index_publish(${sqlString(id)}::uuid, ${snap.revision}, ${sqlString(snap.version)}::timestamptz, ${sqlString(payloadA)}::jsonb);`
      );
      const pending = indexBsbSource({ admin: service, embed: unitEmbed }, id);
      await session.waitForLockWaiter('bsb_note_index_', pending);
      await session.run('COMMIT;');
      const result = await pending;
      expect(result.outcome).toBe('already_ready');
      const st = await state(id);
      expect(st).toMatchObject({
        status: 'ready',
        indexed_revision: snap.revision,
        chunk_count: 1,
      });
      expect(await storedChunks(id, snap.revision)).toBe(1);
    } finally {
      await session.close();
    }
  }, 60_000);
});

describe('attempt bookkeeping', () => {
  it('counts attempts atomically and never downgrades a ready mark', async () => {
    const id = ids.attempts as string;
    await Promise.all(
      Array.from({ length: 5 }, () =>
        service.rpc('bsb_note_index_record_attempt', { p_source_id: id, p_status: 'pending' })
      )
    );
    expect(await state(id)).toMatchObject({ status: 'pending', attempt_count: 5 });

    const ready = ids.plain as string;
    const before = await state(ready);
    const { error } = await service.rpc('bsb_note_index_record_attempt', {
      p_source_id: ready,
      p_status: 'failed',
      p_error_code: 'embed_failed',
      p_count_attempt: false,
    });
    expect(error).toBeNull();
    expect(await state(ready)).toMatchObject({
      status: 'ready',
      chunk_count: before?.chunk_count,
      attempt_count: before?.attempt_count,
      last_error_code: null,
    });
  });

  it('refuses a free-text error code', async () => {
    const { error } = await service.rpc('bsb_note_index_record_attempt', {
      p_source_id: ids.attempts,
      p_status: 'failed',
      p_error_code: 'Provider said: note text',
    });
    expect(error?.code).toBe('22023');
  });
});

describe('sweep v2 (B3)', () => {
  it('reports drained = false when a lock was skipped, then true once the note is erased', async () => {
    const id = await insertNote('expiring', {
      expires_at: new Date(Date.now() + 6_000).toISOString(),
    });
    const result = await indexBsbSource({ admin: service, embed: unitEmbed }, id);
    expect(result.outcome).toBe('indexed');
    // Wait for the deadline: the note becomes ineligible with no row update (no trigger runs).
    await new Promise((resolve) => setTimeout(resolve, 6_500));
    expect(await storedChunks(id)).toBeGreaterThan(0);

    const session = SqlSession.open();
    try {
      await session.run(
        `BEGIN; SELECT 1 FROM public.bsb_okf_sources WHERE id = ${sqlString(id)} FOR SHARE;`
      );
      const blocked = await service.rpc('sweep_ineligible_bsb_content_v2', { p_limit: 200 });
      expect(blocked.error).toBeNull();
      const row = (blocked.data as Array<Record<string, unknown>>)[0];
      expect(row?.sources_skipped).toBeGreaterThanOrEqual(1);
      expect(row?.drained).toBe(false);
      expect(await storedChunks(id)).toBeGreaterThan(0);
      await session.run('ROLLBACK;');
    } finally {
      await session.close();
    }

    const again = await service.rpc('sweep_ineligible_bsb_content_v2', { p_limit: 200 });
    expect(again.error).toBeNull();
    expect((again.data as Array<Record<string, unknown>>)[0]?.drained).toBe(true);
    expect(await storedChunks(id)).toBe(0);
    expect((await state(id))?.status).toBe('stale');
  }, 60_000);
});

describe('candidate selection past the row cap (S1)', () => {
  const COUNT = 1_005;
  let lastId = '';

  beforeAll(async () => {
    const rows = Array.from({ length: COUNT }, (_, i) =>
      noteFields(`cap-${i}`, `A short fictional cap fixture number ${i} for the selector test.`)
    );
    const inserted: Array<string> = [];
    for (let i = 0; i < rows.length; i += 250) {
      const { data, error } = await service
        .from('bsb_okf_sources')
        .insert(rows.slice(i, i + 250))
        .select('id');
      if (error) throw error;
      inserted.push(...((data ?? []) as Array<{ id: string }>).map((row) => row.id));
    }
    inserted.sort();
    lastId = inserted.at(-1) as string;
    // Every note but the last (by id) was attempted recently and failed; the last never was.
    const attempted = inserted.slice(0, -1).map((source_id) => ({
      source_id,
      status: 'failed',
      attempt_count: 1,
      last_attempt_at: new Date().toISOString(),
      last_error_code: 'embed_failed',
    }));
    for (let i = 0; i < attempted.length; i += 250) {
      const { error } = await service
        .from('bsb_note_index_state')
        .insert(attempted.slice(i, i + 250));
      if (error) throw error;
    }
  }, 180_000);

  it('the API caps a plain read at 1,000 rows (the limit the old selector ran into)', async () => {
    const { data, error } = await service
      .from('bsb_okf_sources')
      .select('id')
      .like('drive_file_id', `${prefix}-cap-%`)
      .order('id')
      .limit(2_000);
    expect(error).toBeNull();
    expect(data?.length).toBe(1_000);
    expect((data ?? []).some((row) => (row as { id: string }).id === lastId)).toBe(false);
  });

  it('still selects the never-attempted note that sorts after the cap, first', async () => {
    const found = await findStaleNotes({ admin: service }, 1);
    expect(found.ids).toEqual([lastId]);
    expect(found.candidates).toBeGreaterThanOrEqual(COUNT);
  });
});
