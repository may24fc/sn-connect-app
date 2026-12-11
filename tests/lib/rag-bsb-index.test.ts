// @vitest-environment node

import {
  type EmbedBatchFn,
  IndexError,
  STAGE_BATCH,
  classifyWriteError,
  indexBsbSource,
} from '@/lib/ai/rag/bsb-index';
import { EmbedGateClosedError } from '@hr-portal/ai';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

/**
 * PR2 (D3), review round 1: the indexer counts the attempt, re-checks the exact snapshot before
 * every embedding request (B1), stages the revision's chunks in batches and then checks the set
 * and sets the ready mark in one finalize RPC (B2, PR2 follow-up). A refusal (23514) or a closed
 * gate is "superseded, skip"; a write failure is a fixed class, never the database's message.
 * The database is a recording fake: each call is one operation, answered by a handler.
 */

const SOURCE_ID = '00000000-0000-4000-8000-0000000000a1';
const VERSION = '2026-03-10T09:00:00+00:00';
const NOW = () => new Date('2026-12-11T00:00:00Z');

const longText = Array.from(
  { length: 30 },
  (_, i) => `Fictional point ${i + 1}: the team agreed on the next roster step after discussion.`
)
  .join(' ')
  .repeat(6);

function noteRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: SOURCE_ID,
    tenant_key: 'sn-group',
    decision: 'approved',
    revoked_at: null,
    expires_at: null,
    retention_rule: 'never',
    retention_until: null,
    classification: 'internal',
    processor: 'openai',
    source_owner_email: 'owner@example.test',
    acl_checked_at: '2026-01-01T00:00:00+00:00',
    okf: {
      version: '0.2',
      sourceText: longText,
      facts: [{ id: 'f1', exactQuote: 'Fictional point 1' }],
    },
    title: 'Fictional Roster Meeting',
    source_modified_at: VERSION,
    content_revision: 3,
    ...overrides,
  };
}

type Op = { name: string; payload?: unknown };
type Reply = {
  data?: unknown;
  error?: { code?: string; message?: string } | null;
  status?: number;
};

function fakeAdmin(handle: (op: Op) => Reply) {
  const ops: Array<Op> = [];
  const answer = (op: Op) => {
    ops.push(op);
    const reply = handle(op);
    return {
      data: reply.data ?? null,
      error: reply.error ?? null,
      status: reply.status ?? (reply.error ? 400 : 200),
    };
  };
  const client = {
    from: (table: string) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: () => Promise.resolve(answer({ name: `select:${table}` })),
      };
      return chain;
    },
    rpc: (name: string, payload: unknown) => Promise.resolve(answer({ name, payload })),
  };
  return { client: client as unknown as SupabaseClient, ops };
}

/** Embeds per batch of 2, honoring the gate before each batch, like embedTexts. */
function batchedEmbed(calls: { sent: number } = { sent: 0 }) {
  return vi.fn<EmbedBatchFn>(async (texts, { gate }) => {
    const embeddings: Array<Array<number>> = [];
    for (let offset = 0; offset < texts.length; offset += 2) {
      if (gate && !(await gate())) throw new EmbedGateClosedError();
      calls.sent += 1;
      for (const _ of texts.slice(offset, offset + 2)) embeddings.push(new Array(1536).fill(0.01));
    }
    return { embeddings, totalTokens: texts.length * 10 };
  });
}

interface World {
  note?: Record<string, unknown> | null;
  eligible?: boolean;
  /** The declare reply; defaults to 'declared'. */
  declare?: Reply;
  /** Snapshot verdicts, one per gate call; the last repeats. 'error' and 'throw' fail the check. */
  gate?: Array<boolean | 'error' | 'throw'>;
  /** Replies for the stage calls by call number (0-based); unlisted calls succeed. */
  stage?: Record<number, Reply>;
  finalize?: Reply;
}

function handlerFor(world: World) {
  const verdicts = [...(world.gate ?? [true])];
  let stageCalls = 0;
  return (op: Op): Reply => {
    switch (op.name) {
      case 'bsb_source_is_eligible':
        return { data: world.eligible ?? true };
      case 'bsb_source_snapshot_is_eligible': {
        const verdict = verdicts.length > 1 ? verdicts.shift() : verdicts[0];
        if (verdict === 'throw') throw new Error('fetch failed');
        if (verdict === 'error') return { error: { code: '57014' } };
        return { data: verdict };
      }
      case 'select:bsb_okf_sources':
        return { data: world.note === undefined ? noteRow() : world.note };
      case 'bsb_note_index_declare':
        return world.declare ?? { data: 'declared' };
      case 'bsb_note_index_stage': {
        const call = stageCalls++;
        return (
          world.stage?.[call] ?? {
            data: (op.payload as { p_chunks: Array<unknown> }).p_chunks.length,
          }
        );
      }
      case 'bsb_note_index_finalize':
        return world.finalize ?? { data: 'indexed' };
      default:
        return {};
    }
  };
}

function run(world: World, embed: EmbedBatchFn = batchedEmbed()) {
  const fake = fakeAdmin(handlerFor(world));
  return { fake, result: indexBsbSource({ admin: fake.client, embed, now: NOW }, SOURCE_ID) };
}

const WRITES = [
  'bsb_note_index_declare',
  'bsb_note_index_record_attempt',
  'bsb_note_index_stage',
  'bsb_note_index_finalize',
];
const writes = (ops: Array<Op>) => ops.filter((op) => WRITES.includes(op.name));
const published = (ops: Array<Op>) =>
  ops.some((op) => op.name === 'bsb_note_index_stage' || op.name === 'bsb_note_index_finalize');

type StagePayload = {
  p_source_id: string;
  p_revision: number;
  p_version: string;
  p_attempt: string;
  p_chunks: Array<Record<string, unknown>>;
};

describe('indexBsbSource', () => {
  it('declares the attempt and its manifest, counts it, stages with the token, then finalizes', async () => {
    const { fake, result } = run({});
    const outcome = await result;
    expect(outcome).toMatchObject({ outcome: 'indexed', revision: 3 });
    expect(outcome.chunks).toBeGreaterThan(1);
    expect(outcome.chunks).toBeLessThanOrEqual(STAGE_BATCH);

    expect(writes(fake.ops).map((op) => op.name)).toEqual([
      'bsb_note_index_declare',
      'bsb_note_index_record_attempt',
      'bsb_note_index_stage',
      'bsb_note_index_finalize',
    ]);
    const declare = writes(fake.ops)[0]?.payload as { p_attempt: string; p_hashes: Array<string> };
    expect(declare).toMatchObject({ p_source_id: SOURCE_ID, p_revision: 3, p_version: VERSION });
    expect(declare.p_attempt).toMatch(/^[0-9a-f-]{36}$/);
    expect(writes(fake.ops)[1]?.payload).toEqual({
      p_source_id: SOURCE_ID,
      p_status: 'pending',
      p_error_code: null,
      p_count_attempt: true,
    });
    const publish = writes(fake.ops)[2]?.payload as StagePayload;
    expect(publish).toMatchObject({
      p_source_id: SOURCE_ID,
      p_revision: 3,
      p_version: VERSION,
      p_attempt: declare.p_attempt,
    });
    expect(publish.p_chunks).toHaveLength(outcome.chunks);
    expect(declare.p_hashes).toEqual(publish.p_chunks.map((chunk) => chunk.content_sha256));
    expect(writes(fake.ops)[3]?.payload).toEqual({
      p_source_id: SOURCE_ID,
      p_revision: 3,
      p_version: VERSION,
      p_attempt: declare.p_attempt,
    });
    for (const chunk of publish.p_chunks) {
      expect(longText.slice(Number(chunk.start_offset), Number(chunk.end_offset))).toBe(
        chunk.chunk_text
      );
      expect(chunk.embedding).toHaveLength(1536);
    }
  });

  it('checks the exact snapshot (id, revision, version) before every embedding batch', async () => {
    const calls = { sent: 0 };
    const { fake, result } = run({}, batchedEmbed(calls));
    const outcome = await result;
    const gates = fake.ops.filter((op) => op.name === 'bsb_source_snapshot_is_eligible');
    expect(gates.length).toBe(calls.sent);
    expect(gates.length).toBe(Math.ceil(outcome.chunks / 2));
    for (const gate of gates) {
      expect(gate.payload).toEqual({ p_source_id: SOURCE_ID, p_revision: 3, p_version: VERSION });
    }
  });

  it('B1: a note withdrawn before the first submission sends nothing and is superseded', async () => {
    const calls = { sent: 0 };
    const { fake, result } = run({ gate: [false] }, batchedEmbed(calls));
    expect((await result).outcome).toBe('superseded');
    expect(calls.sent).toBe(0);
    expect(published(fake.ops)).toBe(false);
  });

  it('B1: a note withdrawn between batches stops the next batch and publishes nothing', async () => {
    const calls = { sent: 0 };
    const { fake, result } = run({ gate: [true, false] }, batchedEmbed(calls));
    expect((await result).outcome).toBe('superseded');
    expect(calls.sent).toBe(1);
    expect(published(fake.ops)).toBe(false);
  });

  it.each([
    ['returns an error before the first batch', ['error'], 0],
    ['returns an error between batches', [true, 'error'], 1],
    ['throws between batches', [true, 'throw'], 1],
  ] as const)(
    'R2-S3: a gate check that %s is a retryable failure, not superseded',
    async (_label, gate, sentBatches) => {
      const calls = { sent: 0 };
      const { fake, result } = run({ gate: [...gate] }, batchedEmbed(calls));
      await expect(result).rejects.toEqual(new IndexError('gate_check_failed'));
      expect(calls.sent).toBe(sentBatches);
      expect(published(fake.ops)).toBe(false);
      expect(writes(fake.ops).at(-1)?.payload).toMatchObject({
        p_status: 'failed',
        p_error_code: 'gate_check_failed',
        p_count_attempt: false,
      });
    }
  );

  it('does nothing when the database finds this exact set ready (a re-run is a no-op)', async () => {
    const embed = batchedEmbed();
    const { fake, result } = run({ declare: { data: 'already_ready' } }, embed);
    expect(await result).toMatchObject({ outcome: 'already_ready', chunks: 0 });
    expect(embed).not.toHaveBeenCalled();
    expect(writes(fake.ops).map((op) => op.name)).toEqual(['bsb_note_index_declare']);
  });

  it('R1-B: a ready set that differs from the manifest is repaired, not reported ready', async () => {
    const { result } = run({ declare: { data: 'repair' } });
    const outcome = await result;
    expect(outcome.outcome).toBe('repaired');
    expect(outcome.chunks).toBeGreaterThan(1);
  });

  it.each([
    ['declare', { declare: { error: { code: 'BSB04' } } }, 'superseded'],
    ['stage', { stage: { 0: { error: { code: 'BSB04' } } } }, 'superseded'],
    ['finalize', { finalize: { error: { code: 'BSB04' } } }, 'superseded'],
    ['stage', { stage: { 0: { error: { code: 'BSB06' } } } }, 'attempt_superseded'],
    ['finalize', { finalize: { error: { code: 'BSB06' } } }, 'attempt_superseded'],
    ['finalize', { finalize: { data: 'already_ready' } }, 'already_ready'],
  ] as const)(
    'a %s answer of %o ends the run as %s, with no failure recorded',
    async (_step, world, outcome) => {
      const { fake, result } = run(world as World);
      expect((await result).outcome).toBe(outcome);
      const failed = fake.ops.filter(
        (op) =>
          op.name === 'bsb_note_index_record_attempt' &&
          (op.payload as { p_status: string }).p_status === 'failed'
      );
      expect(failed).toHaveLength(0);
    }
  );

  it('R1-S3: a failed attempt record is classified like the writes', async () => {
    const fake = fakeAdmin((op) => {
      if (op.name === 'bsb_note_index_record_attempt') {
        return { error: { code: '57014' }, status: 500 };
      }
      return handlerFor({})(op);
    });
    const result = indexBsbSource(
      { admin: fake.client, embed: batchedEmbed(), now: NOW },
      SOURCE_ID
    );
    await expect(result).rejects.toEqual(new IndexError('statement_timeout'));
  });

  it.each([
    ['missing', { note: null }],
    ['revoked', { note: noteRow({ decision: 'revoked', revoked_at: '2026-06-01T00:00:00Z' }) }],
    ['expired', { note: noteRow({ expires_at: '2026-01-01T00:00:00Z' }) }],
    ['a draft', { note: noteRow({ decision: 'draft' }) }],
    ['ineligible by the DB rule', { eligible: false }],
  ])('skips a note that is %s, with no write and no embedding', async (_label, world) => {
    const embed = batchedEmbed();
    const { fake, result } = run(world as World, embed);
    expect((await result).outcome).toBe('ineligible');
    expect(embed).not.toHaveBeenCalled();
    expect(writes(fake.ops)).toHaveLength(0);
  });

  it.each([
    [
      'stage',
      'HTTP 413',
      { status: 413, error: { message: 'Request Entity Too Large' } },
      'payload_too_large',
    ],
    ['stage', 'statement timeout', { error: { code: '57014' }, status: 500 }, 'statement_timeout'],
    ['stage', 'lock timeout', { error: { code: '55P03' }, status: 500 }, 'lock_timeout'],
    ['stage', 'gateway 544', { error: { message: 'timeout' }, status: 544 }, 'gateway_timeout'],
    ['stage', 'no connection', { error: { code: 'PGRST003' }, status: 504 }, 'gateway_timeout'],
    [
      'stage',
      'fetch failure',
      { error: { code: '', message: 'TypeError: fetch failed' }, status: 0 },
      'network',
    ],
    ['stage', 'another error', { error: { code: '22023' }, status: 400 }, 'write_failed'],
    ['finalize', 'incomplete set', { error: { code: 'BSB02' }, status: 400 }, 'incomplete_set'],
    ['stage', 'manifest mismatch', { error: { code: 'BSB07' }, status: 400 }, 'invalid_chunk'],
    ['stage', 'failed CHECK', { error: { code: '23514' }, status: 400 }, 'invalid_chunk'],
    ['stage', 'not the source text', { error: { code: 'BSB08' }, status: 400 }, 'invalid_chunk'],
    ['finalize', 'count mismatch', { error: { code: 'BSB01' }, status: 400 }, 'count_mismatch'],
    [
      'finalize',
      'statement timeout',
      { error: { code: '57014' }, status: 500 },
      'statement_timeout',
    ],
  ] as const)(
    'a %s failure (%s) is recorded and thrown as its fixed class',
    async (step, _label, reply, code) => {
      const world: World = step === 'stage' ? { stage: { 0: reply } } : { finalize: reply };
      const { fake, result } = run(world);
      await expect(result).rejects.toEqual(new IndexError(code));
      // Exactly the fixed fields: no status text or database message is stored.
      expect(writes(fake.ops).at(-1)?.payload).toEqual({
        p_source_id: SOURCE_ID,
        p_status: 'failed',
        p_error_code: code,
        p_count_attempt: false,
      });
    }
  );

  it('an unexpected finalize answer is a write failure', async () => {
    const { result } = run({ finalize: { data: 7 } });
    await expect(result).rejects.toEqual(new IndexError('write_failed'));
  });

  it('PR2 follow-up: a note at the 200,000-character cap is staged in bounded batches', async () => {
    const unit =
      'Fictional roster point: the team agreed on the next step after a long discussion. ';
    const capText = unit.repeat(Math.ceil(200_000 / unit.length)).slice(0, 200_000);
    const okf = {
      version: '0.2',
      sourceText: capText,
      facts: [{ id: 'f1', exactQuote: 'Fictional roster point' }],
    };
    const { fake, result } = run({ note: noteRow({ okf }) });
    const outcome = await result;
    expect(outcome.outcome).toBe('indexed');

    const stages = fake.ops
      .filter((op) => op.name === 'bsb_note_index_stage')
      .map((op) => op.payload as StagePayload);
    expect(stages.length).toBe(Math.ceil(outcome.chunks / STAGE_BATCH));
    expect(stages.length).toBeGreaterThan(1);
    expect(new Set(stages.map((stage) => stage.p_attempt)).size).toBe(1);
    const staged = stages.flatMap((stage) => stage.p_chunks);
    expect(staged.map((chunk) => chunk.chunk_index)).toEqual(staged.map((_, i) => i));
    for (const stage of stages) {
      expect(stage.p_chunks.length).toBeLessThanOrEqual(STAGE_BATCH);
      // Each request stays far below every documented limit (the old single request was ~2.5 MB).
      expect(JSON.stringify(stage).length).toBeLessThan(1_000_000);
    }
    const declare = fake.ops.find((op) => op.name === 'bsb_note_index_declare');
    expect((declare?.payload as { p_hashes: Array<string> }).p_hashes).toEqual(
      staged.map((chunk) => chunk.content_sha256)
    );
    expect(fake.ops.at(-1)?.name).toBe('bsb_note_index_finalize');
  });

  it('a failure in a later stage batch publishes nothing and never finalizes', async () => {
    const unit =
      'Fictional roster point: the team agreed on the next step after a long discussion. ';
    const okf = {
      version: '0.2',
      sourceText: unit.repeat(1_500).slice(0, 120_000),
      facts: [{ id: 'f1', exactQuote: 'Fictional roster point' }],
    };
    const { fake, result } = run({
      note: noteRow({ okf }),
      stage: { 1: { error: { code: '57014' }, status: 500 } },
    });
    await expect(result).rejects.toEqual(new IndexError('statement_timeout'));
    expect(fake.ops.some((op) => op.name === 'bsb_note_index_finalize')).toBe(false);
  });

  it('records a fixed error code and throws for an embedding failure, with no provider text', async () => {
    const failing: EmbedBatchFn = async () => {
      throw new Error('provider said something with note text');
    };
    const { fake, result } = run({}, failing);
    await expect(result).rejects.toEqual(new IndexError('embed_failed'));
    expect(writes(fake.ops).at(-1)?.payload).toMatchObject({
      p_status: 'failed',
      p_error_code: 'embed_failed',
    });
    expect(JSON.stringify(fake.ops)).not.toContain('provider said');
  });

  it('marks a note with nothing after the header as failed (no_chunks), never ready', async () => {
    const header = 'Date: 2026-03-10\nRecorded by: Fictional App\nLanguage: en-AU\n';
    const { fake, result } = run({
      note: noteRow({
        okf: {
          version: '0.2',
          sourceText: header,
          facts: [{ id: 'f1', exactQuote: 'Fictional App' }],
        },
      }),
    });
    expect((await result).outcome).toBe('no_content');
    expect(writes(fake.ops)).toHaveLength(1);
    expect(writes(fake.ops)[0]?.payload).toMatchObject({
      p_status: 'failed',
      p_error_code: 'no_chunks',
      p_count_attempt: true,
    });
  });

  it('embeds each chunk with the title and day prefix', async () => {
    const embed = batchedEmbed();
    await run({}, embed).result;
    const inputs = embed.mock.calls[0]?.[0] ?? [];
    expect(inputs.length).toBeGreaterThan(1);
    for (const input of inputs) {
      expect(input.startsWith('Fictional Roster Meeting — 2026-03-10\n\n')).toBe(true);
    }
  });
});

describe('classifyWriteError', () => {
  it('uses the status and code only, and treats no status as a network failure', () => {
    expect(classifyWriteError({ code: '57014' }, 500)).toBe('statement_timeout');
    expect(classifyWriteError(null, 413)).toBe('payload_too_large');
    expect(classifyWriteError({ code: '' }, 0)).toBe('network');
    expect(classifyWriteError({ code: '' })).toBe('network');
    expect(classifyWriteError({ code: 'XX000' }, 500)).toBe('write_failed');
  });
});
