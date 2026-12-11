import { type EmbedBatchFn, IndexError, indexBsbSource } from '@/lib/ai/rag/bsb-index';
// @vitest-environment node
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

/**
 * PR2 (D3): the indexer writes chunks for the note's current revision, then the ready mark last,
 * and treats a write-guard refusal (23514) as "superseded, skip". The database is a recording
 * fake: each call is one operation, answered by a handler.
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

type Op = {
  table: string;
  action: 'select' | 'insert' | 'upsert' | 'update' | 'delete' | 'rpc';
  payload?: unknown;
  filters: Array<[string, unknown]>;
};
type Reply = { data?: unknown; error?: { code?: string } | null };

function fakeAdmin(handle: (op: Op) => Reply) {
  const ops: Array<Op> = [];
  const builder = (table: string) => {
    const op: Op = { table, action: 'select', filters: [] };
    const run = () => {
      ops.push(op);
      const reply = handle(op);
      return { data: reply.data ?? null, error: reply.error ?? null };
    };
    const chain = {
      select: () => chain,
      insert: (payload: unknown) => Object.assign(op, { action: 'insert', payload }) && chain,
      upsert: (payload: unknown) => Object.assign(op, { action: 'upsert', payload }) && chain,
      update: (payload: unknown) => Object.assign(op, { action: 'update', payload }) && chain,
      delete: () => Object.assign(op, { action: 'delete' }) && chain,
      eq: (column: string, value: unknown) => {
        op.filters.push([column, value]);
        return chain;
      },
      maybeSingle: () => Promise.resolve(run()),
      // biome-ignore lint/suspicious/noThenProperty: a thenable query builder, like supabase-js
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(run()).then(resolve, reject),
    };
    return chain;
  };
  const client = {
    from: (table: string) => builder(table),
    rpc: (name: string, payload: unknown) => {
      const op: Op = { table: name, action: 'rpc', payload, filters: [] };
      ops.push(op);
      const reply = handle(op);
      return Promise.resolve({ data: reply.data ?? null, error: reply.error ?? null });
    },
  };
  return { client: client as unknown as SupabaseClient, ops };
}

const vectors: EmbedBatchFn = vi.fn(async (texts) => ({
  embeddings: texts.map(() => new Array(1536).fill(0.01)),
  totalTokens: texts.length * 10,
}));

interface World {
  note?: Record<string, unknown> | null;
  eligible?: boolean;
  state?: Record<string, unknown> | null;
  insertError?: { code: string } | null;
  readyError?: { code: string } | null;
}

function handlerFor(world: World) {
  return (op: Op): Reply => {
    if (op.action === 'rpc') return { data: world.eligible ?? true };
    if (op.table === 'bsb_okf_sources')
      return { data: world.note === undefined ? noteRow() : world.note };
    if (op.table === 'bsb_note_index_state' && op.action === 'select')
      return { data: world.state ?? null };
    if (op.table === 'bsb_note_chunks' && op.action === 'insert')
      return { error: world.insertError ?? null };
    if (op.table === 'bsb_note_index_state' && op.action === 'update')
      return { error: world.readyError ?? null };
    return {};
  };
}

function run(world: World, embed: EmbedBatchFn = vectors) {
  const fake = fakeAdmin(handlerFor(world));
  return { fake, result: indexBsbSource({ admin: fake.client, embed, now: NOW }, SOURCE_ID) };
}

describe('indexBsbSource', () => {
  it('writes chunks at the current revision, then marks that revision ready (last)', async () => {
    const { fake, result } = run({
      state: { status: 'stale', indexed_revision: null, attempt_count: 2 },
    });
    const outcome = await result;
    expect(outcome).toMatchObject({ outcome: 'indexed', revision: 3 });
    expect(outcome.chunks).toBeGreaterThan(1);

    const writes = fake.ops.filter((op) => op.action !== 'select' && op.action !== 'rpc');
    expect(writes.map((op) => `${op.action}:${op.table}`)).toEqual([
      'upsert:bsb_note_index_state',
      'delete:bsb_note_chunks',
      ...Array.from({ length: Math.ceil(outcome.chunks / 50) }, () => 'insert:bsb_note_chunks'),
      'update:bsb_note_index_state',
    ]);
    // The attempt is counted and timed before any work.
    expect(writes[0]?.payload).toMatchObject({ status: 'pending', attempt_count: 3 });
    // The leftover chunks of this revision are cleared first, scoped to the revision.
    expect(writes[1]?.filters).toEqual([
      ['source_id', SOURCE_ID],
      ['source_revision', 3],
    ]);
    const inserted = writes
      .filter((op) => op.action === 'insert')
      .flatMap((op) => op.payload as Array<Record<string, unknown>>);
    expect(inserted).toHaveLength(outcome.chunks);
    for (const row of inserted) {
      expect(row).toMatchObject({
        source_id: SOURCE_ID,
        source_revision: 3,
        source_version: VERSION,
      });
      expect(longText.slice(Number(row.start_offset), Number(row.end_offset))).toBe(row.chunk_text);
    }
    expect(writes.at(-1)?.payload).toMatchObject({
      status: 'ready',
      indexed_revision: 3,
      indexed_version: VERSION,
      chunk_count: outcome.chunks,
    });
  });

  it('does nothing when this revision is already ready (a re-run is a no-op)', async () => {
    const embed = vi.fn(vectors);
    const { fake, result } = run(
      { state: { status: 'ready', indexed_revision: 3, attempt_count: 1 } },
      embed
    );
    expect(await result).toMatchObject({ outcome: 'already_ready', chunks: 0 });
    expect(embed).not.toHaveBeenCalled();
    expect(fake.ops.some((op) => op.action !== 'select' && op.action !== 'rpc')).toBe(false);
  });

  it('re-indexes when the ready mark is for an older revision', async () => {
    const { result } = run({ state: { status: 'ready', indexed_revision: 2, attempt_count: 1 } });
    expect((await result).outcome).toBe('indexed');
  });

  it.each([
    ['missing', { note: null }],
    ['revoked', { note: noteRow({ decision: 'revoked', revoked_at: '2026-06-01T00:00:00Z' }) }],
    ['expired', { note: noteRow({ expires_at: '2026-01-01T00:00:00Z' }) }],
    ['a draft', { note: noteRow({ decision: 'draft' }) }],
    ['ineligible by the DB rule', { eligible: false }],
  ])('skips a note that is %s, with no write and no embedding', async (_label, world) => {
    const embed = vi.fn(vectors);
    const { fake, result } = run(world as World, embed);
    expect((await result).outcome).toBe('ineligible');
    expect(embed).not.toHaveBeenCalled();
    expect(fake.ops.some((op) => op.action !== 'select' && op.action !== 'rpc')).toBe(false);
  });

  it('treats a refused chunk insert (23514) as superseded: no ready mark, no error', async () => {
    const { fake, result } = run({ insertError: { code: '23514' } });
    expect((await result).outcome).toBe('superseded');
    expect(fake.ops.some((op) => op.action === 'update')).toBe(false);
  });

  it('treats a refused ready mark (23514) as superseded', async () => {
    const { result } = run({ readyError: { code: '23514' } });
    expect((await result).outcome).toBe('superseded');
  });

  it('records a fixed error code and throws for a retryable failure', async () => {
    const failing: EmbedBatchFn = async () => {
      throw new Error('provider said something with note text');
    };
    const { fake, result } = run({}, failing);
    await expect(result).rejects.toEqual(new IndexError('embed_failed'));
    const last = fake.ops.filter((op) => op.action === 'upsert').at(-1);
    expect(last?.payload).toMatchObject({ status: 'failed', last_error_code: 'embed_failed' });
    expect(JSON.stringify(fake.ops)).not.toContain('provider said');
  });

  it('fails a write error with write_failed, not superseded', async () => {
    const { result } = run({ insertError: { code: '23505' } });
    await expect(result).rejects.toEqual(new IndexError('write_failed'));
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
    const writes = fake.ops.filter((op) => op.action !== 'select' && op.action !== 'rpc');
    expect(writes).toHaveLength(1);
    expect(writes[0]?.payload).toMatchObject({ status: 'failed', last_error_code: 'no_chunks' });
  });

  it('embeds each chunk with the title and day prefix', async () => {
    const embed = vi.fn(vectors);
    await run({}, embed).result;
    const inputs = embed.mock.calls[0]?.[0] ?? [];
    expect(inputs.length).toBeGreaterThan(1);
    for (const input of inputs)
      expect(input.startsWith('Fictional Roster Meeting — 2026-03-10\n\n')).toBe(true);
  });
});
