import type { LiveNote } from '@/lib/ai/rag/bsb-live';
import {
  CONTEXT_CHAR_BUDGET,
  RetrievalError,
  byScore,
  keepLiveChunks,
  parseRetrievedRows,
  rpcSearch,
  selectCompareChunks,
  selectLookupChunks,
  shouldAbstain,
} from '@/lib/ai/rag/retrieve';
import type { RetrievedChunk } from '@/lib/ai/rag/types';
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from '../eval/unified-rag/fake-supabase';
import { NOTES, idOf } from '../eval/unified-rag/fixtures';
import { scopeFor } from '../eval/unified-rag/scope-for';
import {
  QueryVectorError,
  buildWorld,
  fakeEmbed,
  fuseRanks,
  vectorNorm,
} from '../eval/unified-rag/world';

let seq = 0;
function uuid(n: number): string {
  return `0e1a3c51-3333-4c53-9c53-${String(n).padStart(12, '0')}`;
}

function chunk(overrides: Partial<RetrievedChunk> = {}): RetrievedChunk {
  seq += 1;
  return {
    kind: 'knowledge',
    chunkId: uuid(1000 + seq),
    sourceId: uuid(1),
    sourceTitle: 'Doc',
    sourceVersion: '2026-10-01T00:00:00+00:00',
    sourceRevision: null,
    chunkIndex: seq,
    chunkText: `chunk ${seq}`,
    metadata: null,
    startOffset: null,
    endOffset: null,
    contentSha256: null,
    similarity: 0.5,
    vectorRank: 1,
    ftsRank: null,
    rrfScore: 1 / (60 + seq),
    ...overrides,
  };
}

const employee = await scopeFor('employee');
const admin = await scopeFor('admin');

describe('parseRetrievedRows', () => {
  const row = {
    kind: 'bsb',
    chunk_id: uuid(10),
    source_id: uuid(11).toUpperCase(),
    source_title: 'Note',
    source_version: '2026-03-10T09:00:00+00:00',
    source_revision: '3',
    chunk_index: 0,
    chunk_text: 'text',
    metadata: null,
    start_offset: 0,
    end_offset: 4,
    content_sha256: 'b'.repeat(64),
    similarity: 0.4,
    vector_rank: 1,
    fts_rank: null,
    rrf_score: 0.016,
  };

  it('camel-cases rows, lowercases ids and reads bigint revisions', () => {
    const [parsed] = parseRetrievedRows([row]);
    expect(parsed).toMatchObject({
      kind: 'bsb',
      sourceId: uuid(11),
      sourceRevision: 3,
      startOffset: 0,
    });
  });

  it('drops malformed rows instead of trusting them', () => {
    expect(
      parseRetrievedRows([{ ...row, kind: 'performance' }, { ...row, content_sha256: 'xyz' }, null])
    ).toEqual([]);
    expect(parseRetrievedRows('nope')).toEqual([]);
  });
});

describe('rpcSearch', () => {
  it('passes only the scope-derived access levels and BSB flag, and valid source ids', async () => {
    const fake = fakeSupabase({
      tables: {},
      rpcs: { match_unified_chunks_v2: () => ({ data: [], error: null }) },
    });
    await rpcSearch(fake.client)({
      embedding: [0.1, 0.2],
      queryText: 'leave',
      scope: employee,
      sourceIds: [uuid(1), 'not-a-uuid'],
    });
    expect(fake.calls[0]?.args).toEqual({
      query_embedding: '[0.1,0.2]',
      query_text: 'leave',
      allowed_access_levels: ['all'],
      include_bsb: false,
      source_ids: [uuid(1)],
    });
  });

  it('surfaces only the Postgres code on error', async () => {
    const fake = fakeSupabase({
      tables: {},
      rpcs: {
        match_unified_chunks_v2: () => ({
          data: null,
          error: { code: '22023', message: 'echo of the query' },
        }),
      },
    });
    const error = await rpcSearch(fake.client)({
      embedding: [1],
      queryText: 'q',
      scope: admin,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(RetrievalError);
    expect(error.code).toBe('22023');
    expect(error.message).toBe('Retrieval failed');
  });
});

describe('selection (D5)', () => {
  it('takes 8 chunks with at most 3 per source, best first', () => {
    const many = [
      ...Array.from({ length: 6 }, () => chunk({ sourceId: uuid(1) })),
      ...Array.from({ length: 6 }, () => chunk({ sourceId: uuid(2) })),
      ...Array.from({ length: 6 }, () => chunk({ sourceId: uuid(3) })),
    ];
    const picked = selectLookupChunks(many);
    expect(picked).toHaveLength(8);
    for (const id of [uuid(1), uuid(2), uuid(3)]) {
      expect(picked.filter((c) => c.sourceId === id).length).toBeLessThanOrEqual(3);
    }
    const scores = picked.map((c) => c.rrfScore);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it('stays within the character budget', () => {
    const big = Array.from({ length: 8 }, (_, i) =>
      chunk({ sourceId: uuid(20 + i), chunkText: 'x'.repeat(9_000) })
    );
    const picked = selectLookupChunks(big);
    expect(picked.reduce((sum, c) => sum + c.chunkText.length, 0)).toBeLessThanOrEqual(
      CONTEXT_CHAR_BUDGET
    );
    expect(picked.length).toBe(2);
  });

  it('gives each compare subquery its share before leftovers', () => {
    const strong = Array.from({ length: 12 }, (_, i) =>
      chunk({ sourceId: uuid(30 + i), rrfScore: 1 })
    );
    const weak = Array.from({ length: 12 }, (_, i) =>
      chunk({ sourceId: uuid(60 + i), rrfScore: 0.01 })
    );
    const picked = selectCompareChunks([strong, weak]);
    expect(picked).toHaveLength(12);
    expect(picked.filter((c) => c.rrfScore === 0.01)).toHaveLength(6);
  });

  it('abstains only without a full-text hit or a cosine ≥ 0.30', () => {
    expect(shouldAbstain([chunk({ similarity: 0.29 })])).toBe(true);
    expect(shouldAbstain([chunk({ similarity: 0.3 })])).toBe(false);
    expect(shouldAbstain([chunk({ similarity: 0.1, ftsRank: 4 })])).toBe(false);
    expect(shouldAbstain([])).toBe(true);
  });
});

describe('keepLiveChunks', () => {
  const noteId = uuid(90);
  const sourceText = 'Header\n\nThe decision was made.';
  const live = new Map<string, LiveNote>([
    [
      noteId,
      {
        sourceId: noteId,
        title: 'Note',
        version: '2026-03-10T09:00:00+00:00',
        revision: 1,
        okf: {
          version: '0.2',
          sourceText,
          facts: [{ id: 'F1', exactQuote: 'The decision was made.' }],
        },
      },
    ],
  ]);

  it('keeps knowledge chunks and BSB chunks that match the live note text', () => {
    const ok = chunk({
      kind: 'bsb',
      sourceId: noteId,
      sourceVersion: '2026-03-10T09:00:00.000Z',
      sourceRevision: 1,
      chunkText: 'The decision was made.',
      startOffset: 8,
      endOffset: 30,
    });
    const knowledge = chunk();
    expect(keepLiveChunks([ok, knowledge], live)).toEqual([ok, knowledge]);
  });

  it('checks every chunk against the approved snapshot, not just the first per note (B2)', () => {
    const current = chunk({
      kind: 'bsb',
      sourceId: noteId,
      sourceVersion: '2026-03-10T09:00:00+00:00',
      sourceRevision: 1,
      chunkText: 'The decision was made.',
      startOffset: 8,
      endOffset: 30,
    });
    // Same note and identical text, but indexed from an older revision or version (a stale
    // sibling a parallel compare search could return next to the current chunk).
    const olderRevision = { ...current, chunkId: uuid(3001), sourceRevision: 0 };
    const olderVersion = { ...current, chunkId: uuid(3002), sourceVersion: '2026-02-01T00:00:00Z' };
    expect(keepLiveChunks([current, olderRevision, olderVersion], live)).toEqual([current]);
  });

  it('drops notes that failed the gate or whose text moved', () => {
    const moved = chunk({
      kind: 'bsb',
      sourceId: noteId,
      chunkText: 'Something else entirely',
      startOffset: 8,
      endOffset: 30,
    });
    const gone = chunk({
      kind: 'bsb',
      sourceId: uuid(91),
      chunkText: 'x',
      startOffset: 0,
      endOffset: 1,
    });
    const noOffsets = chunk({ kind: 'bsb', sourceId: noteId, chunkText: 'The decision was made.' });
    expect(keepLiveChunks([moved, gone, noOffsets], live)).toEqual([]);
  });
});

describe('scope brand', () => {
  it('gives BSB only to an active, confirmed AI admin', () => {
    expect(employee.includeBsb).toBe(false);
    expect(admin.includeBsb).toBe(true);
    expect(admin.allowedAccessLevels).toEqual(['all', 'admin']);
    expect(Object.isFrozen(admin)).toBe(true);
  });

  it.each([
    ['an unconfirmed email', 'admin', { emailConfirmed: false }],
    ['an inactive account', 'super_admin', { status: 'inactive' }],
    ['a missing users row', 'admin', { status: null }],
  ] as const)('denies BSB to an admin with %s', async (_label, role, options) => {
    expect((await scopeFor(role, options)).includeBsb).toBe(false);
  });

  it('exposes no way to build a scope from caller-supplied facts', async () => {
    const scopeModule: Record<string, unknown> = await import('@/lib/ai/rag/scope');
    expect(Object.keys(scopeModule).sort()).toEqual(['resolveRetrievalScope']);
  });

  it('reads the account status only for admins and fails closed on error', async () => {
    const { resolveRetrievalScope } = await import('@/lib/ai/rag/scope');
    const failing = fakeSupabase({ tables: { users: [] }, failingTables: ['users'] });
    const scope = await resolveRetrievalScope({
      supabase: failing.client,
      user: { id: uuid(1), email: 'a@x.test', email_confirmed_at: '2026-01-01' },
      role: 'admin',
    });
    expect(scope.includeBsb).toBe(false);

    const employeeClient = fakeSupabase({ tables: { users: [] } });
    const spy = vi.spyOn(employeeClient.client, 'from');
    await resolveRetrievalScope({
      supabase: employeeClient.client,
      user: { id: uuid(2), email: 'e@x.test', email_confirmed_at: '2026-01-01' },
      role: 'employee',
    });
    expect(spy).not.toHaveBeenCalled();

    const active = fakeSupabase({ tables: { users: [{ id: uuid(3), status: 'active' }] } });
    const adminScope = await resolveRetrievalScope({
      supabase: active.client,
      user: { id: uuid(3), email: 'a@x.test', email_confirmed_at: '2026-01-01' },
      role: 'super_admin',
    });
    expect(adminScope.includeBsb).toBe(true);
  });

  it('turns BSB off for everyone, without a status read, when the kill switch is on', async () => {
    vi.stubEnv('AI_BSB_GENERATION_DISABLED', 'true');
    try {
      const { resolveRetrievalScope } = await import('@/lib/ai/rag/scope');
      const active = fakeSupabase({ tables: { users: [{ id: uuid(4), status: 'active' }] } });
      const spy = vi.spyOn(active.client, 'from');
      const scope = await resolveRetrievalScope({
        supabase: active.client,
        user: { id: uuid(4), email: 'a@x.test', email_confirmed_at: '2026-01-01' },
        role: 'super_admin',
      });
      expect(scope.includeBsb).toBe(false);
      expect(scope.allowedAccessLevels).toEqual(['all', 'admin']);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('#12: the app and the eval order and filter like the RPC', () => {
  it('orders by rrf DESC, similarity DESC NULLS LAST, then chunk id (byte order)', () => {
    const rrf = 1 / 61;
    const a = chunk({
      chunkId: 'b0000000-0000-4000-8000-000000000000',
      rrfScore: rrf,
      similarity: 0.4,
    });
    const b = chunk({
      chunkId: 'a0000000-0000-4000-8000-000000000000',
      rrfScore: rrf,
      similarity: 0.6,
    });
    const c = chunk({
      chunkId: '00000000-0000-4000-8000-000000000000',
      rrfScore: rrf,
      similarity: null,
    });
    const d = chunk({
      chunkId: 'a1000000-0000-4000-8000-000000000000',
      rrfScore: rrf,
      similarity: 0.4,
    });
    const e = chunk({
      chunkId: 'ffffffff-0000-4000-8000-000000000000',
      rrfScore: 1 / 60,
      similarity: 0.1,
    });
    expect([a, b, c, d, e].sort(byScore)).toEqual([e, b, d, a, c]);
  });

  it('keeps a full-text-only hit (FULL JOIN) with its full-text rank', () => {
    const ranks = fuseRanks(
      [
        { chunk: { chunkId: 'a' }, cos: 0.9, fts: 0 },
        { chunk: { chunkId: 'b' }, cos: 0.1, fts: 3 },
      ],
      1
    );
    expect(ranks.get('a')).toEqual({ vr: 1, fr: null, cos: 0.9 });
    expect(ranks.get('b')).toEqual({ vr: null, fr: 1, cos: 0.1 });
  });

  it('gives a stored zero vector no vector rank, as the RPC does (NaN distance)', () => {
    const ranks = fuseRanks([
      { chunk: { chunkId: 'zero' }, cos: Number.NaN, fts: 2 },
      { chunk: { chunkId: 'vector-only-zero' }, cos: Number.NaN, fts: 0 },
      { chunk: { chunkId: 'b' }, cos: 0.5, fts: 0 },
    ]);
    expect(ranks.get('zero')).toEqual({ vr: null, fr: 1, cos: Number.NaN });
    expect(ranks.has('vector-only-zero')).toBe(false);
    expect(ranks.get('b')).toMatchObject({ vr: 1, fr: null });
  });

  it('rejects a zero-norm query vector, as the RPC does', async () => {
    const world = await buildWorld({ embed: fakeEmbed });
    const zero = new Array<number>(513).fill(0);
    await expect(
      world.search({ embedding: zero, queryText: 'nap time', scope: admin })
    ).rejects.toThrow(QueryVectorError);
  });

  it('never embeds text as a zero vector, and token-free text matches nothing by vector', async () => {
    const vector = await fakeEmbed('?!');
    expect(vectorNorm(vector)).toBeCloseTo(1);
    const world = await buildWorld({ embed: fakeEmbed });
    const hits = await world.search({ embedding: vector, queryText: '?!', scope: admin });
    expect(hits).toEqual([]);
  });

  it('does not match a meeting note by its title in full-text search', async () => {
    const base = NOTES.find((note) => note.key === 'B1');
    if (!base) throw new Error('fixture missing');
    // "Zephyrine" is only in the title: the chunk text never mentions it.
    const titled = {
      ...base,
      key: 'BT',
      id: '0e1a3c51-2222-4b52-9b52-0000000000fe',
      title: 'Zephyrine Quarterly Sync',
    };
    expect(titled.sourceText.toLowerCase()).not.toContain('zephyrine');
    const world = await buildWorld({ embed: fakeEmbed, extraNotes: [titled] });
    const hits = await world.search({
      embedding: await fakeEmbed('zephyrine'),
      queryText: 'zephyrine',
      scope: admin,
    });
    expect(hits.filter((hit) => hit.ftsRank !== null)).toEqual([]);
  });

  it.each([
    ['an index that is not ready', { indexStatus: 'pending' as const }],
    ['an index at an older revision', { indexedRevision: 0 }],
    ['an index at another version', { indexedVersion: '2026-01-01T00:00:00Z' }],
    ['chunks from an older revision', { chunkRevision: 0 }],
  ])('excludes a note with %s', async (_label, patch) => {
    const base = NOTES.find((note) => note.key === 'B1');
    if (!base) throw new Error('fixture missing');
    const extra = { ...base, ...patch, key: 'BX', id: '0e1a3c51-2222-4b52-9b52-0000000000ff' };
    const world = await buildWorld({ embed: fakeEmbed, extraNotes: [extra] });
    const hits = await world.search({
      embedding: await fakeEmbed('nap time toddler room'),
      queryText: 'nap time toddler room',
      scope: admin,
    });
    expect(hits.some((hit) => hit.sourceId === extra.id)).toBe(false);
    expect(hits.some((hit) => hit.sourceId === idOf('B1'))).toBe(true);
  });
});
