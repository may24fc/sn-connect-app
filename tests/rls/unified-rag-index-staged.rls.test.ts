import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
 * PR2 follow-up (20261211000008), against the LOCAL stack only: a note at the 200,000-character
 * cap is published in bounded requests (`bsb_note_index_stage`, then `bsb_note_index_finalize`),
 * and no reader ever sees a ready mark over missing or partial chunks:
 *
 * - the indexer and the real backfill CLI (fake embeddings) index a cap-size note in full;
 * - a partial or mismatched staged set is refused at finalize (BSB02) and nothing is marked;
 * - staging refuses a revision that is already ready (BSB03), so served rows are never touched;
 * - both functions are service-role only (effective EXECUTE).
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
 * Exactly CAP characters in paragraphs of just under 1,200 characters: OKF counts a paragraph
 * as ceil(length / 1200) passages and allows 300, so this stays at about 168.
 */
function capText(seed: string): string {
  const sentence = `The ${seed} fixture team reviewed the fictional roster and agreed on the next step. `;
  const paragraph = sentence
    .repeat(Math.ceil(1_190 / sentence.length))
    .slice(0, 1_190)
    .trim();
  return Array.from({ length: Math.ceil(CAP / (paragraph.length + 2)) + 1 }, () => paragraph)
    .join('\n\n')
    .slice(0, CAP);
}

async function insertNote(key: string): Promise<{ id: string; text: string }> {
  const now = new Date().toISOString();
  const okf = parseOkfV02(capText(key));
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
  return { revision: row.content_revision, version: row.source_modified_at };
}

async function state(id: string) {
  const { data } = await service
    .from('bsb_note_index_state')
    .select('status,indexed_revision,chunk_count,last_error_code')
    .eq('source_id', id)
    .maybeSingle();
  return data as {
    status: string;
    indexed_revision: number | null;
    chunk_count: number;
    last_error_code: string | null;
  } | null;
}

async function storedChunks(id: string) {
  const { data, error } = await service
    .from('bsb_note_chunks')
    .select('chunk_index,start_offset,end_offset,chunk_text,source_revision')
    .eq('source_id', id)
    .order('chunk_index');
  if (error) throw error;
  return (data ?? []) as Array<{
    chunk_index: number;
    start_offset: number;
    end_offset: number;
    chunk_text: string;
    source_revision: number;
  }>;
}

function rows(text: string) {
  return chunkBsbNote(text).map((chunk, i) => ({
    chunk_index: chunk.chunkIndex,
    start_offset: chunk.startOffset,
    end_offset: chunk.endOffset,
    content_sha256: chunk.sha256,
    chunk_text: chunk.text,
    embedding: unitVector(i),
  }));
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

describe('a note at the 200,000-character cap (PR2 follow-up)', () => {
  it('the indexer publishes every chunk, verbatim, with a matching ready mark', async () => {
    const note = await insertNote('indexer');
    expect(note.text.length).toBe(CAP);
    const expected = chunkBsbNote(note.text);
    expect(expected.length).toBeGreaterThan(STAGE_BATCH);

    const result = await indexBsbSource({ admin: service, embed: unitEmbed }, note.id);
    expect(result).toMatchObject({ outcome: 'indexed', chunks: expected.length });

    const { revision } = await snapshot(note.id);
    expect(await state(note.id)).toMatchObject({
      status: 'ready',
      indexed_revision: revision,
      chunk_count: expected.length,
      last_error_code: null,
    });
    const stored = await storedChunks(note.id);
    expect(stored.map((c) => c.chunk_index)).toEqual(expected.map((_, i) => i));
    for (const chunk of stored) {
      expect(chunk.source_revision).toBe(revision);
      expect(note.text.slice(chunk.start_offset, chunk.end_offset)).toBe(chunk.chunk_text);
    }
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

describe('staged publish keeps the atomic guarantee', () => {
  it('a partial staged set is refused at finalize (BSB02) and nothing is marked ready', async () => {
    const note = await insertNote('partial');
    const { revision, version } = await snapshot(note.id);
    const all = rows(note.text);
    const first = await service.rpc('bsb_note_index_stage', {
      p_source_id: note.id,
      p_revision: revision,
      p_version: version,
      p_chunks: all.slice(0, STAGE_BATCH),
      p_reset: true,
    });
    expect(first.error).toBeNull();
    expect(first.data).toBe(STAGE_BATCH);

    const finalize = await service.rpc('bsb_note_index_finalize', {
      p_source_id: note.id,
      p_revision: revision,
      p_version: version,
      p_hashes: all.map((row) => row.content_sha256),
    });
    expect(finalize.error?.code).toBe('BSB02');
    expect((await state(note.id))?.status ?? null).not.toBe('ready');

    // A full set with one slot holding other content is refused too.
    for (let offset = STAGE_BATCH; offset < all.length; offset += STAGE_BATCH) {
      const { error } = await service.rpc('bsb_note_index_stage', {
        p_source_id: note.id,
        p_revision: revision,
        p_version: version,
        p_chunks: all.slice(offset, offset + STAGE_BATCH),
        p_reset: false,
      });
      expect(error).toBeNull();
    }
    const swapped = all.map((row) => row.content_sha256);
    [swapped[0], swapped[1]] = [swapped[1] as string, swapped[0] as string];
    const mismatch = await service.rpc('bsb_note_index_finalize', {
      p_source_id: note.id,
      p_revision: revision,
      p_version: version,
      p_hashes: swapped,
    });
    expect(mismatch.error?.code).toBe('BSB02');
    expect((await state(note.id))?.status ?? null).not.toBe('ready');

    const ok = await service.rpc('bsb_note_index_finalize', {
      p_source_id: note.id,
      p_revision: revision,
      p_version: version,
      p_hashes: all.map((row) => row.content_sha256),
    });
    expect(ok.error).toBeNull();
    expect(ok.data).toBe(all.length);
    expect(await state(note.id)).toMatchObject({ status: 'ready', chunk_count: all.length });
  }, 120_000);

  it('staging refuses a revision that is already ready (BSB03) and leaves its chunks alone', async () => {
    const note = await insertNote('ready');
    expect((await indexBsbSource({ admin: service, embed: unitEmbed }, note.id)).outcome).toBe(
      'indexed'
    );
    const before = await storedChunks(note.id);
    const { revision, version } = await snapshot(note.id);
    const { error } = await service.rpc('bsb_note_index_stage', {
      p_source_id: note.id,
      p_revision: revision,
      p_version: version,
      p_chunks: rows(note.text).slice(0, 1),
      p_reset: true,
    });
    expect(error?.code).toBe('BSB03');
    expect(await storedChunks(note.id)).toEqual(before);
    expect((await state(note.id))?.status).toBe('ready');
  }, 120_000);

  it('stage and finalize refuse a stale revision (23514) and bad input (22023)', async () => {
    const note = await insertNote('stale');
    const { revision, version } = await snapshot(note.id);
    const stale = await service.rpc('bsb_note_index_stage', {
      p_source_id: note.id,
      p_revision: revision + 1,
      p_version: version,
      p_chunks: rows(note.text).slice(0, 1),
      p_reset: true,
    });
    expect(stale.error?.code).toBe('23514');
    const tooMany = await service.rpc('bsb_note_index_stage', {
      p_source_id: note.id,
      p_revision: revision,
      p_version: version,
      p_chunks: rows(note.text).slice(0, 33),
      p_reset: true,
    });
    expect(tooMany.error?.code).toBe('22023');
    const badHash = await service.rpc('bsb_note_index_finalize', {
      p_source_id: note.id,
      p_revision: revision,
      p_version: version,
      p_hashes: ['not-a-hash'],
    });
    expect(badHash.error?.code).toBe('22023');
    expect(await storedChunks(note.id)).toHaveLength(0);
  }, 60_000);
});

describe('effective EXECUTE on the staged publish functions', () => {
  it('anon and authenticated are denied; service_role is granted', async () => {
    const functions = [
      'bsb_note_index_stage(uuid, bigint, timestamptz, jsonb, boolean)',
      'bsb_note_index_finalize(uuid, bigint, timestamptz, text[])',
    ];
    const session = SqlSession.open();
    try {
      const results: Array<string> = [];
      for (const fn of functions) {
        const signature = `'public.${fn}'`;
        const { out } = await session.run(
          `SELECT has_function_privilege('anon', ${signature}, 'EXECUTE') || '|' || has_function_privilege('authenticated', ${signature}, 'EXECUTE') || '|' || has_function_privilege('service_role', ${signature}, 'EXECUTE');`
        );
        results.push(`${fn} ${out.trim()}`);
      }
      expect(results).toEqual(functions.map((fn) => `${fn} false|false|true`));
    } finally {
      await session.close();
    }
  });
});
