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
 * - B2: a ready mark whose count does not match the stored chunks raises its own SQLSTATE
 *   (BSB01). The single-request publish this suite first covered is retired (20261211000009);
 *   staging, overlapping workers and interrupted runs are covered by
 *   `unified-rag-index-staged.rls.test.ts`. Follow-up R1-B: a revision left ready with one chunk
 *   is repaired to its full set, never reported `already_ready`.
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

describe('ready marks (B2) and the repair of an incomplete ready set (follow-up R1-B)', () => {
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

  // 20261211000009 retired bsb_note_index_publish, so the one-chunk ready set that a stray
  // publish could leave is fabricated here as postgres. The indexer must not call it ready.
  it('a revision left ready with one chunk is repaired to its full set', async () => {
    const id = ids.race as string;
    const snap = await snapshot(id);
    const [one] = chunkPayload(snap.text, 1);
    if (!one) throw new Error('no chunk');
    const vector = `[${one.embedding.join(',')}]`;
    const session = SqlSession.open();
    try {
      await session.run(
        `BEGIN; INSERT INTO public.bsb_note_chunks (source_id, source_revision, source_version, chunk_index, start_offset, end_offset, content_sha256, chunk_text, embedding) VALUES (${sqlString(id)}, ${snap.revision}, ${sqlString(snap.version)}, 0, ${one.start_offset}, ${one.end_offset}, ${sqlString(one.content_sha256)}, ${sqlString(one.chunk_text)}, ${sqlString(vector)}::vector); INSERT INTO public.bsb_note_index_state (source_id, status, indexed_revision, indexed_version, ready_at, chunk_count) VALUES (${sqlString(id)}, 'ready', ${snap.revision}, ${sqlString(snap.version)}, clock_timestamp(), 1) ON CONFLICT (source_id) DO UPDATE SET status = 'ready', indexed_revision = EXCLUDED.indexed_revision, indexed_version = EXCLUDED.indexed_version, ready_at = EXCLUDED.ready_at, chunk_count = 1; COMMIT;`
      );
    } finally {
      await session.close();
    }
    expect(await state(id)).toMatchObject({ status: 'ready', chunk_count: 1 });

    const result = await indexBsbSource({ admin: service, embed: unitEmbed }, id);
    expect(result.outcome).toBe('repaired');
    const full = chunkBsbNote(snap.text).length;
    expect(full).toBeGreaterThan(1);
    expect(result.chunks).toBe(full);
    expect(await state(id)).toMatchObject({
      status: 'ready',
      indexed_revision: snap.revision,
      chunk_count: full,
    });
    expect(await storedChunks(id, snap.revision)).toBe(full);

    // Now the stored set is exactly the manifest: a re-run leaves it alone.
    expect((await indexBsbSource({ admin: service, embed: unitEmbed }, id)).outcome).toBe(
      'already_ready'
    );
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
    expect((await indexBsbSource({ admin: service, embed: unitEmbed }, ready)).outcome).toBe(
      'indexed'
    );
    const before = await state(ready);
    expect(before).toMatchObject({ status: 'ready' });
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
