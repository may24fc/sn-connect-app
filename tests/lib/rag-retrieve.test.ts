// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { LiveNote } from '@/lib/ai/rag/bsb-live';
import {
  CONTEXT_CHAR_BUDGET,
  RetrievalError,
  keepLiveChunks,
  parseRetrievedRows,
  rpcSearch,
  selectCompareChunks,
  selectLookupChunks,
  shouldAbstain,
} from '@/lib/ai/rag/retrieve';
import type { RetrievedChunk } from '@/lib/ai/rag/types';
import { fakeSupabase } from '../eval/unified-rag/fake-supabase';
import { scopeFor } from '../eval/unified-rag/scope-for';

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
      rpcs: { match_unified_chunks: () => ({ data: [], error: null }) },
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
        match_unified_chunks: () => ({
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
});
