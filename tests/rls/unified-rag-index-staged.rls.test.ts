import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chunkBsbNote } from '../../apps/web/src/lib/ai/rag/bsb-chunks';
import {
  type EmbedBatchFn,
  STAGE_BATCH,
  indexBsbSource,
} from '../../apps/web/src/lib/ai/rag/bsb-index';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { localEnv, serviceClient } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * PR2 follow-up (20261211000008, 20261211000009), against the LOCAL stack only. A note at the
 * 200,000-character cap is published in bounded requests by an attempt bound to a token:
 * declare (token + manifest), stage (token, hashes recomputed in SQL), finalize (the stored set
 * is exactly the manifest, all from this attempt, then the ready mark in one transaction).
 *
 * - The indexer and the real backfill CLI (fake embeddings) index a cap-size note in full.
 * - R1-S1: two workers interleaving batches never produce a mixed set: the newer declaration
 *   wins, the older worker's stage and finalize get BSB06.
 * - R1-S2: a repeated finalize returns already_ready and keeps ready_at.
 * - R1-S4: staged rows are never served by the retrieval RPC; a retry after an interrupted
 *   stage replaces them; an edit or a revocation erases them.
 * - R1-S5: a chunk whose text or hash is not the manifest's is refused (BSB07).
 * - R1-S6: supersession is BSB04; a failed CHECK on a staged row is a plain 23514 (since
 *   round 2, a true source slice over the chunk-length CHECK: other bad rows are BSB08 first).
 * - The old publish is retired (BSB05); the new functions and the attempts table are not
 *   reachable by anon or authenticated, and the table not even by service_role.
 *
 * Fixtures are fictional, inserted here and deleted in afterAll.
 */

const service = serviceClient();
const runId = randomUUID();
const prefix = `rls-staged-${runId}`;
const ROOT = new URL('../../', import.meta.url);
const CAP = 200_000;

const unitVector = (axis: number) => Array.from({ length: 1536 }, (_, i) => (i === axis ? 1 : 0));
const unitEmbed: EmbedBatchFn = async (texts, { gate }) => {
  if (gate && !(await gate())) throw new Error('gate closed');
  return { embeddings: texts.map((_, i) => unitVector(i % 1536)), totalTokens: 0 };
};

/**
 * About `length` characters in paragraphs of just under 1,200 characters (OKF counts a
 * paragraph as ceil(length / 1200) passages and allows 300). Non-ASCII on purpose: the stage
 * re-hashes each chunk's UTF-8 bytes in SQL and must agree with the TypeScript chunker.
 */
function noteText(seed: string, length = CAP): string {
  // Composed (U+00E9) and decomposed (e + U+0301) accents hash differently; both must agree with
  // the TypeScript chunker byte for byte. Two astral characters shift UTF-16 offsets.
  const sentence = `The ${seed} fixture team (caf\u00e9, cafe\u0301, naïve, 🚀, 𝄞) reviewed the fictional roster. `;
  // Whole sentences only, so no paragraph ends inside the emoji's surrogate pair.
  const paragraph = sentence.repeat(Math.floor(1_190 / sentence.length)).trim();
  return Array.from({ length: Math.ceil(length / (paragraph.length + 2)) + 1 }, () => paragraph)
    .join('\n\n')
    .slice(0, length)
    .replace(/[\uD800-\uDBFF]$/, '') // never end on half of a surrogate pair (invalid JSON)
    .trim();
}

async function insertNote(key: string, length = CAP): Promise<{ id: string; text: string }> {
  const now = new Date().toISOString();
  const okf = parseOkfV02(noteText(key, length));
  const { data, error } = await service
    .from('bsb_okf_sources')
    .insert({
      drive_file_id: `${prefix}-${key}`,
      title: `Staged fixture ${key} ${runId}`,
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
      okf,
    })
    .select('id')
    .single();
  if (error || !data) throw error ?? new Error(`no ${key} note`);
  return { id: (data as { id: string }).id, text: okf.sourceText };
}

async function snapshot(id: string) {
  const { data, error } = await service
    .from('bsb_okf_sources')
    .select('content_revision,source_modified_at')
    .eq('id', id)
    .single();
  if (error || !data) throw error ?? new Error('note missing');
  const row = data as { content_revision: number; source_modified_at: string };
  return { p_source_id: id, p_revision: row.content_revision, p_version: row.source_modified_at };
}

async function state(id: string) {
  const { data } = await service
    .from('bsb_note_index_state')
    .select('status,indexed_revision,chunk_count,ready_at,last_error_code')
    .eq('source_id', id)
    .maybeSingle();
  return data as {
    status: string;
    indexed_revision: number | null;
    chunk_count: number;
    ready_at: string | null;
    last_error_code: string | null;
  } | null;
}

async function storedChunks(id: string) {
  const { data, error } = await service
    .from('bsb_note_chunks')
    .select('chunk_index,start_offset,end_offset,chunk_text,source_revision,attempt_id')
    .eq('source_id', id)
    .order('chunk_index');
  if (error) throw error;
  return (data ?? []) as Array<{
    chunk_index: number;
    start_offset: number;
    end_offset: number;
    chunk_text: string;
    source_revision: number;
    attempt_id: string | null;
  }>;
}

/** Stage rows with vectors on axes starting at `axis` (distinct per worker). */
function rows(text: string, axis = 0) {
  return chunkBsbNote(text).map((chunk, i) => ({
    chunk_index: chunk.chunkIndex,
    start_offset: chunk.startOffset,
    end_offset: chunk.endOffset,
    content_sha256: chunk.sha256,
    chunk_text: chunk.text,
    embedding: unitVector((axis + i) % 1536),
  }));
}

const hashes = (text: string) => chunkBsbNote(text).map((chunk) => chunk.sha256);

async function declare(id: string, text: string, attempt = randomUUID()) {
  const reply = await service.rpc('bsb_note_index_declare', {
    ...(await snapshot(id)),
    p_attempt: attempt,
    p_hashes: hashes(text),
  });
  return { attempt, ...reply };
}

async function stage(id: string, attempt: string, chunks: Array<unknown>) {
  return service.rpc('bsb_note_index_stage', {
    ...(await snapshot(id)),
    p_attempt: attempt,
    p_chunks: chunks,
  });
}

async function finalize(id: string, attempt: string) {
  return service.rpc('bsb_note_index_finalize', { ...(await snapshot(id)), p_attempt: attempt });
}

async function stageAll(id: string, attempt: string, all: Array<unknown>) {
  for (let offset = 0; offset < all.length; offset += STAGE_BATCH) {
    const { error } = await stage(id, attempt, all.slice(offset, offset + STAGE_BATCH));
    expect(error).toBeNull();
  }
}

/** The note's rows as served by the real retrieval RPC (vector on axis 0, plus full text). */
async function served(id: string) {
  const { data, error } = await service.rpc('match_unified_chunks', {
    query_embedding: unitVector(0),
    query_text: 'fixture roster',
    allowed_access_levels: ['all', 'admin'],
    include_bsb: true,
    source_ids: [id],
  });
  if (error) throw error;
  return ((data ?? []) as Array<{ source_id: string }>).filter((row) => row.source_id === id);
}

beforeAll(() => {
  expect(new URL(localEnv.url).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
});

afterAll(async () => {
  const { data } = await service
    .from('bsb_okf_sources')
    .select('id')
    .like('drive_file_id', `${prefix}-%`);
  const ids = ((data ?? []) as Array<{ id: string }>).map((row) => row.id);
  if (ids.length > 0) await service.from('audit_logs').delete().in('record_id', ids);
  await service.from('bsb_okf_sources').delete().like('drive_file_id', `${prefix}-%`);
}, 60_000);

describe('a note at the 200,000-character cap', () => {
  it('the indexer publishes every chunk, verbatim, from one attempt, with a matching mark', async () => {
    const note = await insertNote('indexer');
    expect(note.text.length).toBeGreaterThan(CAP - 10);
    const expected = chunkBsbNote(note.text);
    expect(expected.length).toBeGreaterThan(STAGE_BATCH);

    const result = await indexBsbSource({ admin: service, embed: unitEmbed }, note.id);
    expect(result).toMatchObject({ outcome: 'indexed', chunks: expected.length });

    const { p_revision } = await snapshot(note.id);
    expect(await state(note.id)).toMatchObject({
      status: 'ready',
      indexed_revision: p_revision,
      chunk_count: expected.length,
      last_error_code: null,
    });
    const stored = await storedChunks(note.id);
    expect(stored.map((c) => c.chunk_index)).toEqual(expected.map((_, i) => i));
    expect(new Set(stored.map((c) => c.attempt_id)).size).toBe(1);
    for (const chunk of stored) {
      expect(note.text.slice(chunk.start_offset, chunk.end_offset)).toBe(chunk.chunk_text);
    }
    expect((await served(note.id)).length).toBeGreaterThan(0);

    // A second run finds exactly this set ready and does nothing.
    const again = await indexBsbSource({ admin: service, embed: unitEmbed }, note.id);
    expect(again.outcome).toBe('already_ready');
  }, 120_000);

  it('the backfill CLI (fake embeddings) indexes it with no failure', async () => {
    const note = await insertNote('cli');
    const run = spawnSync(
      'pnpm',
      [
        '--silent',
        'ai:backfill-bsb-index',
        '--',
        '--json',
        `--source-ids=${note.id}`,
        '--apply',
        '--fake-embeddings',
      ],
      { cwd: ROOT, encoding: 'utf8', shell: true, timeout: 120_000 }
    );
    expect(run.status).toBe(0);
    const line = run.stdout
      .split(/\r?\n/)
      .reverse()
      .find((l) => l.trim().startsWith('{'));
    const output = JSON.parse(line ?? '{}') as {
      report?: { outcomes: Record<string, number>; errors: Record<string, number> };
      auditRecordId?: string;
    };
    if (output.auditRecordId) {
      await service.from('audit_logs').delete().eq('record_id', output.auditRecordId);
    }
    expect(output.report).toMatchObject({ outcomes: { indexed: 1 }, errors: {} });
    expect(run.stdout + run.stderr).not.toContain(note.id);
    expect((await state(note.id))?.status).toBe('ready');
    expect((await storedChunks(note.id)).length).toBe(chunkBsbNote(note.text).length);
  }, 150_000);
});

describe('two workers (R1-S1, R1-S2)', () => {
  it('interleaved batches end in one worker’s full set, never a mix', async () => {
    const note = await insertNote('interleave', 60_000);
    const a = rows(note.text, 0);
    const b = rows(note.text, 700);
    expect(a.length).toBeGreaterThan(STAGE_BATCH);
    const batches = (all: typeof a) =>
      Array.from({ length: Math.ceil(all.length / STAGE_BATCH) }, (_, i) =>
        all.slice(i * STAGE_BATCH, (i + 1) * STAGE_BATCH)
      );

    const workerA = await declare(note.id, note.text);
    expect(workerA.data).toBe('declared');
    expect((await stage(note.id, workerA.attempt, batches(a)[0] ?? [])).error).toBeNull();
    const workerB = await declare(note.id, note.text);
    expect(workerB.data).toBe('declared');

    // Alternate the two workers' batches: A's are refused from now on.
    for (const [i, batchB] of batches(b).entries()) {
      const batchA = batches(a)[i + 1];
      if (batchA) {
        expect((await stage(note.id, workerA.attempt, batchA)).error?.code).toBe('BSB06');
      }
      expect((await stage(note.id, workerB.attempt, batchB)).error).toBeNull();
    }
    expect((await finalize(note.id, workerA.attempt)).error?.code).toBe('BSB06');
    const done = await finalize(note.id, workerB.attempt);
    expect(done.error).toBeNull();
    expect(done.data).toBe('indexed');

    const stored = await storedChunks(note.id);
    expect(stored).toHaveLength(b.length);
    expect(stored.every((c) => c.attempt_id === workerB.attempt)).toBe(true);
    const session = SqlSession.open();
    try {
      // Every stored vector is worker B's (axis 700 + index), none of A's.
      const { out } = await session.run(
        `SELECT count(*) FROM public.bsb_note_chunks c WHERE c.source_id = '${note.id}' AND (c.embedding::real[])[701 + c.chunk_index] = 1;`
      );
      expect(Number(out.split('\n').pop())).toBe(b.length);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('a repeated finalize returns already_ready and keeps ready_at', async () => {
    const note = await insertNote('double', 30_000);
    const worker = await declare(note.id, note.text);
    await stageAll(note.id, worker.attempt, rows(note.text));
    expect((await finalize(note.id, worker.attempt)).data).toBe('indexed');
    const first = await state(note.id);
    const second = await finalize(note.id, worker.attempt);
    expect(second.error).toBeNull();
    expect(second.data).toBe('already_ready');
    expect((await state(note.id))?.ready_at).toBe(first?.ready_at);
  }, 60_000);
});

describe('staged rows are never served and are erased (R1-S4)', () => {
  it('the retrieval RPC returns nothing from a staged, unfinalized note', async () => {
    const note = await insertNote('unserved', 30_000);
    const worker = await declare(note.id, note.text);
    await stageAll(note.id, worker.attempt, rows(note.text));
    expect((await storedChunks(note.id)).length).toBeGreaterThan(0);
    expect(await served(note.id)).toHaveLength(0);
    expect((await finalize(note.id, worker.attempt)).data).toBe('indexed');
    expect((await served(note.id)).length).toBeGreaterThan(0);
  }, 60_000);

  it('a fresh run after an interrupted stage replaces the leftovers', async () => {
    const note = await insertNote('retry', 60_000);
    const dead = await declare(note.id, note.text);
    expect((await stage(note.id, dead.attempt, rows(note.text, 900).slice(0, 3))).error).toBeNull();

    const result = await indexBsbSource({ admin: service, embed: unitEmbed }, note.id);
    expect(result.outcome).toBe('indexed');
    const stored = await storedChunks(note.id);
    expect(stored).toHaveLength(result.chunks);
    expect(stored.some((c) => c.attempt_id === dead.attempt)).toBe(false);
  }, 60_000);

  it.each([
    ['an edit', { okf: parseOkfV02(noteText('edited', 20_000)) }],
    ['a revocation', { decision: 'revoked', revoked_at: new Date().toISOString() }],
  ])(
    '%s after a committed stage erases the staged rows',
    async (_label, update) => {
      const note = await insertNote(`erase-${randomUUID().slice(0, 8)}`, 30_000);
      const worker = await declare(note.id, note.text);
      await stageAll(note.id, worker.attempt, rows(note.text));
      expect((await storedChunks(note.id)).length).toBeGreaterThan(0);
      const before = await snapshot(note.id);

      const { error } = await service.from('bsb_okf_sources').update(update).eq('id', note.id);
      expect(error).toBeNull();
      expect(await storedChunks(note.id)).toHaveLength(0);
      // The old attempt can no longer finalize its snapshot: it is superseded.
      const late = await service.rpc('bsb_note_index_finalize', {
        ...before,
        p_attempt: worker.attempt,
      });
      expect(late.error?.code).toBe('BSB04');
    },
    60_000
  );
});

describe('the database checks what is staged (R1-S5, R1-S6)', () => {
  it('refuses a chunk whose text or hash is not the declared one (BSB07)', async () => {
    const note = await insertNote('manifest', 20_000);
    const worker = await declare(note.id, note.text);
    const [first] = rows(note.text);
    if (!first) throw new Error('no chunk');
    // The text changed, the declared hash kept: the SQL hash of the text no longer matches.
    const edited = { ...first, chunk_text: `${first.chunk_text.slice(0, -1)}X` };
    expect((await stage(note.id, worker.attempt, [edited])).error?.code).toBe('BSB07');
    // A self-consistent chunk the manifest never declared.
    const other = rows(noteText('other', 20_000))[0];
    expect((await stage(note.id, worker.attempt, [other])).error?.code).toBe('BSB07');
    // An index outside the manifest.
    expect(
      (await stage(note.id, worker.attempt, [{ ...first, chunk_index: 999 }])).error?.code
    ).toBe('BSB07');
    expect(await storedChunks(note.id)).toHaveLength(0);
  }, 60_000);

  it('a finalize over a partial set is refused (BSB02), nothing is marked ready', async () => {
    const note = await insertNote('partial', 60_000);
    const worker = await declare(note.id, note.text);
    const all = rows(note.text);
    expect((await stage(note.id, worker.attempt, all.slice(0, STAGE_BATCH))).error).toBeNull();
    expect((await finalize(note.id, worker.attempt)).error?.code).toBe('BSB02');
    expect((await state(note.id))?.status ?? null).not.toBe('ready');
  }, 60_000);

  it('supersession is BSB04, and a failed CHECK on a staged row is a plain 23514', async () => {
    const note = await insertNote('codes', 20_000);
    const snap = await snapshot(note.id);
    const stale = await service.rpc('bsb_note_index_declare', {
      ...snap,
      p_revision: snap.p_revision + 1,
      p_attempt: randomUUID(),
      p_hashes: hashes(note.text),
    });
    expect(stale.error?.code).toBe('BSB04');

    // A true slice of the note that matches its manifest but breaks the chunk-length CHECK
    // (12,000 code points): it passes BSB07 and BSB08 and fails on the row itself (round 2).
    let end = 13_000;
    if (/[\uD800-\uDBFF]/.test(note.text.charAt(end - 1))) end -= 1;
    const text = note.text.slice(0, end);
    expect([...text].length).toBeGreaterThan(12_000);
    const [first] = rows(note.text);
    if (!first) throw new Error('no chunk');
    const long = { ...first, start_offset: 0, end_offset: end, chunk_text: text };
    long.content_sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
    const attempt = randomUUID();
    const declared = await service.rpc('bsb_note_index_declare', {
      ...snap,
      p_attempt: attempt,
      p_hashes: [long.content_sha256],
    });
    expect(declared.error).toBeNull();
    expect((await stage(note.id, attempt, [long])).error?.code).toBe('23514');
    expect(await storedChunks(note.id)).toHaveLength(0);
  }, 60_000);

  it('the retired publish raises BSB05 and writes nothing', async () => {
    const note = await insertNote('retired', 20_000);
    const { error } = await service.rpc('bsb_note_index_publish', {
      ...(await snapshot(note.id)),
      p_chunks: rows(note.text).slice(0, 1),
    });
    expect(error?.code).toBe('BSB05');
    expect(await storedChunks(note.id)).toHaveLength(0);
  });
});

describe('privileges', () => {
  it('anon and authenticated cannot execute the attempt functions; service_role can', async () => {
    const functions = [
      'bsb_note_index_declare(uuid, bigint, timestamptz, uuid, text[])',
      'bsb_note_index_stage(uuid, bigint, timestamptz, uuid, jsonb)',
      'bsb_note_index_finalize(uuid, bigint, timestamptz, uuid)',
    ];
    const helpers = [
      'bsb_note_index_lock_snapshot(uuid, bigint, timestamptz)',
      'bsb_note_index_set_matches(uuid, bigint, text[], uuid)',
    ];
    const session = SqlSession.open();
    try {
      const check = async (fn: string) => {
        const signature = `'public.${fn}'`;
        const { out } = await session.run(
          `SELECT has_function_privilege('anon', ${signature}, 'EXECUTE') || '|' || has_function_privilege('authenticated', ${signature}, 'EXECUTE') || '|' || has_function_privilege('service_role', ${signature}, 'EXECUTE');`
        );
        return `${fn} ${out.trim()}`;
      };
      const results: Array<string> = [];
      for (const fn of [...functions, ...helpers]) results.push(await check(fn));
      expect(results).toEqual([
        ...functions.map((fn) => `${fn} false|false|true`),
        ...helpers.map((fn) => `${fn} false|false|false`),
      ]);
      const { out } = await session.run(
        "SELECT has_table_privilege('anon', 'public.bsb_note_index_attempts', 'SELECT') || '|' || has_table_privilege('authenticated', 'public.bsb_note_index_attempts', 'SELECT') || '|' || has_table_privilege('service_role', 'public.bsb_note_index_attempts', 'SELECT');"
      );
      expect(out.trim()).toBe('false|false|false');
    } finally {
      await session.close();
    }
  });
});
