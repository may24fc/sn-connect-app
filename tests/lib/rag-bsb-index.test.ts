// @vitest-environment node

import { type EmbedBatchFn, IndexError, indexBsbSource } from '@/lib/ai/rag/bsb-index';
import { EmbedGateClosedError } from '@hr-portal/ai';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

/**
 * PR2 (D3), review round 1: the indexer counts the attempt, re-checks the exact snapshot before
 * every embedding request (B1), and publishes chunks plus the ready mark in one RPC (B2). A
 * refusal (23514) or a closed gate is "superseded, skip"; a count mismatch (BSB01) is a failure.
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
type Reply = { data?: unknown; error?: { code?: string } | null };

function fakeAdmin(handle: (op: Op) => Reply) {
  const ops: Array<Op> = [];
  const answer = (op: Op) => {
    ops.push(op);
    const reply = handle(op);
    return { data: reply.data ?? null, error: reply.error ?? null };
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
  state?: Record<string, unknown> | null;
  /** Snapshot verdicts, one per gate call; the last repeats. 'error' and 'throw' fail the check. */
  gate?: Array<boolean | 'error' | 'throw'>;
  publishError?: { code: string } | null;
}

function handlerFor(world: World) {
  const verdicts = [...(world.gate ?? [true])];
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
      case 'select:bsb_note_index_state':
        return { data: world.state ?? null };
      case 'bsb_note_index_publish':
        return world.publishError
          ? { error: world.publishError }
          : { data: (op.payload as { p_chunks: Array<unknown> }).p_chunks.length };
      default:
        return {};
    }
  };
}

function run(world: World, embed: EmbedBatchFn = batchedEmbed()) {
  const fake = fakeAdmin(handlerFor(world));
  return { fake, result: indexBsbSource({ admin: fake.client, embed, now: NOW }, SOURCE_ID) };
}

const writes = (ops: Array<Op>) =>
  ops.filter(
    (op) => op.name === 'bsb_note_index_record_attempt' || op.name === 'bsb_note_index_publish'
  );

describe('indexBsbSource', () => {
  it('counts the attempt, then publishes chunks and the ready mark in one RPC', async () => {
    const { fake, result } = run({ state: { status: 'stale', indexed_revision: null } });
    const outcome = await result;
    expect(outcome).toMatchObject({ outcome: 'indexed', revision: 3 });
    expect(outcome.chunks).toBeGreaterThan(1);

    expect(writes(fake.ops).map((op) => op.name)).toEqual([
      'bsb_note_index_record_attempt',
      'bsb_note_index_publish',
    ]);
    expect(writes(fake.ops)[0]?.payload).toEqual({
      p_source_id: SOURCE_ID,
      p_status: 'pending',
      p_error_code: null,
      p_count_attempt: true,
    });
    const publish = writes(fake.ops)[1]?.payload as {
      p_revision: number;
      p_version: string;
      p_chunks: Array<Record<string, unknown>>;
    };
    expect(publish).toMatchObject({ p_source_id: SOURCE_ID, p_revision: 3, p_version: VERSION });
    expect(publish.p_chunks).toHaveLength(outcome.chunks);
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
    expect(fake.ops.some((op) => op.name === 'bsb_note_index_publish')).toBe(false);
  });

  it('B1: a note withdrawn between batches stops the next batch and publishes nothing', async () => {
    const calls = { sent: 0 };
    const { fake, result } = run({ gate: [true, false] }, batchedEmbed(calls));
    expect((await result).outcome).toBe('superseded');
    expect(calls.sent).toBe(1);
    expect(fake.ops.some((op) => op.name === 'bsb_note_index_publish')).toBe(false);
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
      expect(fake.ops.some((op) => op.name === 'bsb_note_index_publish')).toBe(false);
      expect(writes(fake.ops).at(-1)?.payload).toMatchObject({
        p_status: 'failed',
        p_error_code: 'gate_check_failed',
        p_count_attempt: false,
      });
    }
  );

  it('does nothing when this revision is already ready (a re-run is a no-op)', async () => {
    const embed = batchedEmbed();
    const { fake, result } = run({ state: { status: 'ready', indexed_revision: 3 } }, embed);
    expect(await result).toMatchObject({ outcome: 'already_ready', chunks: 0 });
    expect(embed).not.toHaveBeenCalled();
    expect(writes(fake.ops)).toHaveLength(0);
  });

  it('re-indexes when the ready mark is for an older revision', async () => {
    const { result } = run({ state: { status: 'ready', indexed_revision: 2 } });
    expect((await result).outcome).toBe('indexed');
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

  it('treats a refused publish (23514) as superseded, with no failure recorded', async () => {
    const { fake, result } = run({ publishError: { code: '23514' } });
    expect((await result).outcome).toBe('superseded');
    expect(
      writes(fake.ops).filter((op) => op.name === 'bsb_note_index_record_attempt')
    ).toHaveLength(1);
  });

  it('B2: a chunk-count mismatch (BSB01) is a failure with its own code, not supersession', async () => {
    const { fake, result } = run({ publishError: { code: 'BSB01' } });
    await expect(result).rejects.toEqual(new IndexError('count_mismatch'));
    expect(writes(fake.ops).at(-1)?.payload).toMatchObject({
      p_status: 'failed',
      p_error_code: 'count_mismatch',
      p_count_attempt: false,
    });
  });

  it('fails any other publish error with write_failed (retryable)', async () => {
    const { result } = run({ publishError: { code: '55P03' } });
    await expect(result).rejects.toEqual(new IndexError('write_failed'));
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
