import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chunkBsbNote } from '../../apps/web/src/lib/ai/rag/bsb-chunks';
import { type EmbedBatchFn, indexBsbSource } from '../../apps/web/src/lib/ai/rag/bsb-index';
import { findStaleNotes } from '../../apps/web/src/lib/ai/rag/bsb-reconcile';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { localEnv, serviceClient } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * PR2 follow-up review round 2 (20261211000010), against the LOCAL stack only. The server, not
 * the declaring worker, decides whether a ready set is valid:
 *
 * - Stage refuses a chunk that is not the note's own text at its UTF-16 offsets (BSB08), even
 *   when its hash matches the declared manifest. Astral characters sit before and inside chunks,
 *   so code-point offsets would be wrong; UTF-16 offsets are accepted.
 * - A valid ready set survives a declaration with a different manifest (`already_ready`).
 * - A manifest is fixed per token (BSB09).
 * - Repair discovery through the real entry points: a legacy set whose hashes match but whose
 *   offsets are wrong is found by the backfill's `--verify` and repaired by `--verify --apply`;
 *   a ready set left with one of its chunks is picked by the shared candidate selector (the
 *   reconcile's) and repaired by the backfill CLI.
 * - The new helpers are internal; `bsb_note_index_verify_ready` is service_role only.
 *
 * Fixtures are fictional, inserted here and deleted in afterAll. Legacy states are fabricated as
 * postgres (the API cannot produce them any more).
 */

const service = serviceClient();
const runId = randomUUID();
const prefix = `rls-srccheck-${runId}`;
const ROOT = new URL('../../', import.meta.url);

const unitVector = (axis: number) => Array.from({ length: 1536 }, (_, i) => (i === axis ? 1 : 0));
const unitEmbed: EmbedBatchFn = async (texts, { gate }) => {
  if (gate && !(await gate())) throw new Error('gate closed');
  return { embeddings: texts.map((_, i) => unitVector(i % 1536)), totalTokens: 0 };
};
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** Paragraphs under OKF's 1,200-character passage size, with astral characters throughout. */
function noteText(seed: string, length: number): string {
  const sentence = `The ${seed} 🚀 fixture team (caf\u00e9, cafe\u0301, 𝄞) reviewed the fictional roster. `;
  const paragraph = sentence.repeat(Math.floor(1_190 / sentence.length)).trim();
  return Array.from({ length: Math.ceil(length / (paragraph.length + 2)) + 1 }, () => paragraph)
    .join('\n\n')
    .slice(0, length)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trim();
}

async function insertNote(key: string, length = 12_000): Promise<{ id: string; text: string }> {
  const now = new Date().toISOString();
  const okf = parseOkfV02(noteText(key, length));
  const { data, error } = await service
    .from('bsb_okf_sources')
    .insert({
      drive_file_id: `${prefix}-${key}`,
      title: `Source-check fixture ${key} ${runId}`,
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
    .select('status,chunk_count,ready_at')
    .eq('source_id', id)
    .maybeSingle();
  return data as { status: string; chunk_count: number; ready_at: string | null } | null;
}

async function storedChunks(id: string) {
  const { data, error } = await service
    .from('bsb_note_chunks')
    .select('chunk_index,start_offset,end_offset,chunk_text,content_sha256,attempt_id')
    .eq('source_id', id)
    .order('chunk_index');
  if (error) throw error;
  return (data ?? []) as Array<{
    chunk_index: number;
    start_offset: number;
    end_offset: number;
    chunk_text: string;
    content_sha256: string;
    attempt_id: string | null;
  }>;
}

/** Every stored chunk is the note's own UTF-16 slice, with the hash of its text. */
async function expectVerbatim(id: string, text: string) {
  const stored = await storedChunks(id);
  expect(stored.map((c) => c.chunk_index)).toEqual(chunkBsbNote(text).map((_, i) => i));
  for (const chunk of stored) {
    expect(text.slice(chunk.start_offset, chunk.end_offset)).toBe(chunk.chunk_text);
    expect(chunk.content_sha256).toBe(sha(chunk.chunk_text));
  }
}

async function asPostgres(sql: string) {
  const session = SqlSession.open();
  try {
    await session.run(sql);
  } finally {
    await session.close();
  }
}

/** The backfill CLI, JSON output, against the local stack only. */
function backfill(args: Array<string>) {
  const run = spawnSync('pnpm', ['--silent', 'ai:backfill-bsb-index', '--', '--json', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: true,
    timeout: 120_000,
  });
  const line = run.stdout
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.trim().startsWith('{'));
  return {
    status: run.status,
    printed: run.stdout + run.stderr,
    output: JSON.parse(line ?? '{}') as {
      plan?: Record<string, number>;
      report?: { outcomes: Record<string, number>; errors: Record<string, number> };
      auditRecordId?: string;
    },
  };
}

const auditIds: Array<string> = [];

beforeAll(() => {
  expect(new URL(localEnv.url).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
});

afterAll(async () => {
  if (auditIds.length > 0) await service.from('audit_logs').delete().in('record_id', auditIds);
  await service.from('bsb_okf_sources').delete().like('drive_file_id', `${prefix}-%`);
}, 60_000);

describe('stage checks the source, not just the manifest (BSB08)', () => {
  it('refuses text that is not the note at its offsets, even with a matching declared hash', async () => {
    const note = await insertNote('wrongtext');
    const chunks = chunkBsbNote(note.text);
    const second = chunks[1];
    if (!second) throw new Error('need two chunks');
    // Astral characters before and inside the chunk: UTF-16 and code-point offsets differ.
    const cpStart = [...note.text.slice(0, second.startOffset)].length;
    expect(cpStart).toBeLessThan(second.startOffset);
    expect([...second.text].length).toBeLessThan(second.text.length);

    const declareWith = async (texts: Array<string>) => {
      const attempt = randomUUID();
      const { error } = await service.rpc('bsb_note_index_declare', {
        ...(await snapshot(note.id)),
        p_attempt: attempt,
        p_hashes: texts.map(sha),
      });
      expect(error).toBeNull();
      return attempt;
    };
    const stageOne = async (attempt: string, row: Record<string, unknown>) =>
      service.rpc('bsb_note_index_stage', {
        ...(await snapshot(note.id)),
        p_attempt: attempt,
        p_chunks: [{ embedding: unitVector(0), ...row }],
      });
    const rowOf = (text: string, start: number, end: number, index = 1) => ({
      chunk_index: index,
      start_offset: start,
      end_offset: end,
      chunk_text: text,
      content_sha256: sha(text),
    });
    const texts = chunks.map((c) => c.text);

    // Edited text, declared honestly in the manifest: the hash checks pass, the source check not.
    const edited = second.text.replace('fixture', 'invented');
    expect(edited).not.toBe(second.text);
    let attempt = await declareWith(texts.map((t, i) => (i === 1 ? edited : t)));
    const editedReply = await stageOne(
      attempt,
      rowOf(edited, second.startOffset, second.endOffset)
    );
    expect(editedReply.error?.code).toBe('BSB08');

    // The real text at the wrong place: shifted by one unit, and at code-point offsets.
    attempt = await declareWith(texts);
    const shifted = rowOf(second.text, second.startOffset + 1, second.endOffset + 1);
    expect((await stageOne(attempt, shifted)).error?.code).toBe('BSB08');
    const codePoints = rowOf(second.text, cpStart, cpStart + [...second.text].length);
    expect((await stageOne(attempt, codePoints)).error?.code).toBe('BSB08');
    expect(await storedChunks(note.id)).toHaveLength(0);

    // UTF-16 offsets, exactly as the chunker cut them, are accepted.
    const right = await stageOne(attempt, rowOf(second.text, second.startOffset, second.endOffset));
    expect(right.error).toBeNull();
    expect(right.data).toBe(1);
  }, 60_000);

  it('slices by UTF-16 units: an astral pair is never split, composed and decomposed differ', async () => {
    const session = SqlSession.open();
    try {
      const probe = async (source: string, start: number, end: number, text: string) => {
        const { out } = await session.run(
          `SELECT public.bsb_chunk_is_source_slice(public.bsb_utf16_units(${sqlString(source)}), ${start}, ${end}, ${sqlString(text)});`
        );
        return out.trim();
      };
      const source = 'a🚀b\u00e9 e\u0301𝄞';
      // Each case: what JavaScript's slice says, then what SQL says.
      const cases: Array<[number, number, string]> = [
        [1, 3, '🚀'],
        [3, 5, 'b\u00e9'],
        [6, 8, 'e\u0301'],
        [8, 10, '𝄞'],
        [2, 4, '\uffffb'], // starts inside the 🚀 pair: never a match
        [3, 6, 'be\u0301'], // decomposed text against the composed source
        [1, 2, '🚀'], // the code-point width of an astral character
      ];
      for (const [start, end, text] of cases) {
        expect(await probe(source, start, end, text)).toBe(
          source.slice(start, end) === text ? 't' : 'f'
        );
      }
    } finally {
      await session.close();
    }
  });
});

describe('a valid ready set is decided by the server alone', () => {
  it('a declaration with another manifest is already_ready and the set survives', async () => {
    const note = await insertNote('flap');
    expect((await indexBsbSource({ admin: service, embed: unitEmbed }, note.id)).outcome).toBe(
      'indexed'
    );
    const before = await storedChunks(note.id);
    const readyBefore = await state(note.id);
    expect(before.length).toBeGreaterThan(1);

    // Two other manifests: a one-chunk prefix, and the same hashes in another order.
    const hashes = chunkBsbNote(note.text).map((c) => c.sha256);
    for (const manifest of [hashes.slice(0, 1), [...hashes].reverse()]) {
      const { data, error } = await service.rpc('bsb_note_index_declare', {
        ...(await snapshot(note.id)),
        p_attempt: randomUUID(),
        p_hashes: manifest,
      });
      expect(error).toBeNull();
      expect(data).toBe('already_ready');
    }
    expect(await storedChunks(note.id)).toEqual(before);
    expect(await state(note.id)).toEqual(readyBefore);
  }, 60_000);

  it('a manifest is fixed per token: a redeclare with another manifest is BSB09', async () => {
    const note = await insertNote('token');
    const hashes = chunkBsbNote(note.text).map((c) => c.sha256);
    const attempt = randomUUID();
    const call = async (manifest: Array<string>) =>
      service.rpc('bsb_note_index_declare', {
        ...(await snapshot(note.id)),
        p_attempt: attempt,
        p_hashes: manifest,
      });
    expect((await call(hashes)).data).toBe('declared');
    expect((await call(hashes)).data).toBe('declared'); // the same declaration again is fine
    expect((await call(hashes.slice(0, 1))).error?.code).toBe('BSB09');
  });
});

describe('repair discovery through the real entry points', () => {
  it('--verify finds a legacy set with matching hashes but wrong offsets, --apply repairs it', async () => {
    const note = await insertNote('offsets');
    expect((await indexBsbSource({ admin: service, embed: unitEmbed }, note.id)).outcome).toBe(
      'indexed'
    );
    // Legacy: the text and its hash are untouched, the offsets point one unit off.
    await asPostgres(
      `UPDATE public.bsb_note_chunks SET start_offset = start_offset + 1, end_offset = end_offset + 1 WHERE source_id = ${sqlString(note.id)} AND chunk_index = 1;`
    );
    // The cheap count check in the shared selector cannot see this one.
    expect((await findStaleNotes({ admin: service, sourceIds: [note.id] })).ids).toEqual([]);

    const dry = backfill(['--verify', `--source-ids=${note.id}`]);
    expect(dry.status).toBe(0);
    expect(dry.output.plan).toEqual({ checked: 1, valid: 0, invalid: 1, selected: 1 });
    expect(dry.printed).not.toContain(note.id);
    expect((await storedChunks(note.id))[1]?.start_offset).toBe(
      (chunkBsbNote(note.text)[1]?.startOffset ?? 0) + 1
    ); // a dry run writes nothing

    const apply = backfill(['--verify', `--source-ids=${note.id}`, '--apply', '--fake-embeddings']);
    if (apply.output.auditRecordId) auditIds.push(apply.output.auditRecordId);
    expect(apply.status).toBe(0);
    expect(apply.output.report).toMatchObject({ outcomes: { repaired: 1 }, errors: {} });
    expect(apply.printed).not.toContain(note.id);
    expect((await state(note.id))?.status).toBe('ready');
    await expectVerbatim(note.id, note.text);

    const after = backfill(['--verify', `--source-ids=${note.id}`]);
    expect(after.output.plan).toEqual({ checked: 1, valid: 1, invalid: 0, selected: 0 });
  }, 300_000);

  it('a ready set left with one chunk is selected by the shared selector and repaired by the CLI', async () => {
    const note = await insertNote('onechunk');
    expect((await indexBsbSource({ admin: service, embed: unitEmbed }, note.id)).outcome).toBe(
      'indexed'
    );
    const full = chunkBsbNote(note.text).length;
    expect(full).toBeGreaterThan(1);
    // The recorded count stays `full`; only chunk 0 is left.
    await asPostgres(
      `DELETE FROM public.bsb_note_chunks WHERE source_id = ${sqlString(note.id)} AND chunk_index > 0;`
    );
    expect(await state(note.id)).toMatchObject({ status: 'ready', chunk_count: full });

    // The reconcile's own selection picks it up.
    expect((await findStaleNotes({ admin: service, sourceIds: [note.id] })).ids).toEqual([note.id]);

    const run = backfill([`--source-ids=${note.id}`, '--apply', '--fake-embeddings']);
    if (run.output.auditRecordId) auditIds.push(run.output.auditRecordId);
    expect(run.status).toBe(0);
    expect(run.output.report).toMatchObject({ outcomes: { repaired: 1 }, errors: {} });
    expect(run.printed).not.toContain(note.id);
    expect(await state(note.id)).toMatchObject({ status: 'ready', chunk_count: full });
    await expectVerbatim(note.id, note.text);
    expect((await findStaleNotes({ admin: service, sourceIds: [note.id] })).ids).toEqual([]);
  }, 300_000);
});

describe('privileges', () => {
  it('the source checks are internal; verify_ready is service_role only', async () => {
    const session = SqlSession.open();
    try {
      const check = async (fn: string) => {
        const signature = `'public.${fn}'`;
        const { out } = await session.run(
          `SELECT has_function_privilege('anon', ${signature}, 'EXECUTE') || '|' || has_function_privilege('authenticated', ${signature}, 'EXECUTE') || '|' || has_function_privilege('service_role', ${signature}, 'EXECUTE');`
        );
        return `${fn} ${out.trim()}`;
      };
      const internal = [
        'bsb_utf16_units(text)',
        'bsb_chunk_is_source_slice(text, integer, integer, text)',
        'bsb_index_set_is_valid(uuid, bigint, timestamptz)',
      ];
      const results: Array<string> = [];
      for (const fn of [...internal, 'bsb_note_index_verify_ready(uuid, integer, uuid[])']) {
        results.push(await check(fn));
      }
      expect(results).toEqual([
        ...internal.map((fn) => `${fn} false|false|false`),
        'bsb_note_index_verify_ready(uuid, integer, uuid[]) false|false|true',
      ]);
    } finally {
      await session.close();
    }
  });
});
