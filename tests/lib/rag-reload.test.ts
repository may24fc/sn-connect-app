import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** D16: v2 reload. The live gate is mocked; the read RPC and RLS reads are fakes. Fictional ids. */

const mocks = vi.hoisted(() => ({ gateBsbNotes: vi.fn() }));
vi.mock('@/lib/ai/rag/bsb-live', () => ({ gateBsbNotes: mocks.gateBsbNotes }));

import {
  ReloadError,
  V2_PERFORMANCE_GONE,
  V2_REDACTED_NOTICE,
  loadV2Answers,
} from '@/lib/ai/rag/reload';
import type { RetrievalScope } from '@/lib/ai/rag/scope';
import type { SupabaseClient } from '@supabase/supabase-js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DOC = id(101);
const HIDDEN_DOC = id(102);
const NOTE_A = id(201);
const NOTE_B = id(202);
const MESSAGE = id(301);
const LEAK_MARKER = 'fictional-db-detail';

type Result = { data: unknown; error: unknown };

function table(result: Result) {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'in', 'eq', 'is']) builder[method] = vi.fn(() => builder);
  // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
  builder.then = (resolve: (value: Result) => unknown) => Promise.resolve(result).then(resolve);
  return builder;
}

function clients(options: {
  rows?: Array<unknown>;
  readError?: unknown;
  knowledge?: Array<unknown>;
  insight?: Array<unknown>;
}) {
  const rpc = vi.fn(async () =>
    options.readError
      ? { data: null, error: options.readError }
      : { data: options.rows ?? [], error: null }
  );
  const from = vi.fn((name: string) =>
    table({
      data: name === 'knowledge_sources' ? (options.knowledge ?? []) : (options.insight ?? []),
      error: null,
    })
  );
  return {
    admin: { rpc } as unknown as SupabaseClient,
    supabase: { from } as unknown as SupabaseClient,
    rpc,
    from,
  };
}

const scope = (includeBsb: boolean) =>
  ({
    allowedAccessLevels: includeBsb ? ['all', 'admin'] : ['all'],
    includeBsb,
  }) as unknown as RetrievalScope;

function turn(n: number, overrides: Record<string, unknown> = {}) {
  return {
    id: id(n),
    intent: 'lookup',
    status: 'complete',
    uses_bsb: false,
    performance_message_id: null,
    ...overrides,
  };
}

const refA = { sourceId: NOTE_A, version: '2026-11-24T02:01:16.986Z', revision: 2 };
const refB = { sourceId: NOTE_B, version: '2026-11-25T02:01:16.986Z', revision: 1 };

function stored(n: number, overrides: Record<string, unknown> = {}) {
  return {
    turn_id: id(n),
    answer: 'Fictional answer [1] [2].',
    citations: [{ n: 1, kind: 'knowledge', sourceId: DOC, chunkIndex: 0 }],
    model: 'fictional-model-1',
    created_at: '2026-12-12T00:00:00Z',
    redacted: false,
    redaction_reason: null,
    bsb_refs: [],
    ...overrides,
  };
}

const bsbCitation = (n: number, ref: typeof refA) => ({
  n,
  kind: 'bsb',
  sourceId: ref.sourceId,
  chunkIndex: 1,
  revision: ref.revision,
  version: ref.version,
  start: 0,
  end: 10,
  sha256: 'a'.repeat(64),
});

function liveFor(...alive: Array<string>) {
  mocks.gateBsbNotes.mockImplementation(
    async (_deps: unknown, notes: Array<{ sourceId: string }>) => {
      const live = new Map();
      for (const note of notes) {
        if (alive.includes(note.sourceId))
          live.set(note.sourceId, {
            sourceId: note.sourceId,
            title: `Fictional note ${note.sourceId.slice(-1)}`,
          });
      }
      return { live, dropped: new Map() };
    }
  );
}

describe('loadV2Answers (D16)', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.clearAllMocks();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    liveFor(NOTE_A, NOTE_B);
  });
  afterEach(() => errorSpy.mockRestore());

  it('never reads a BSB answer for a caller who fails the gate, and shows the notice', async () => {
    const c = clients({ rows: [stored(1)] });
    const result = await loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(false), canSeePerformance: false },
      [turn(1), turn(2, { uses_bsb: true })]
    );
    expect(c.rpc).toHaveBeenCalledWith('read_unified_turn_answers', { p_turn_ids: [id(1)] });
    expect(result.get(id(2))).toEqual({
      content: V2_REDACTED_NOTICE,
      citations: [],
      status: 'complete',
      redacted: true,
    });
    expect(mocks.gateBsbNotes).not.toHaveBeenCalled();
  });

  it('titles live notes from the gate, keeps readable knowledge and drops unreadable knowledge', async () => {
    const c = clients({
      rows: [
        stored(1, {
          citations: [
            { n: 1, kind: 'knowledge', sourceId: DOC, chunkIndex: 0 },
            { n: 2, kind: 'knowledge', sourceId: HIDDEN_DOC, chunkIndex: 0 },
            bsbCitation(3, refA),
          ],
          bsb_refs: [refA],
        }),
      ],
      knowledge: [{ id: DOC, title: 'Fictional handbook' }],
    });
    const result = await loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(true), canSeePerformance: true },
      [turn(1, { uses_bsb: true })]
    );
    const answer = result.get(id(1));
    expect(answer?.redacted).toBe(false);
    expect(answer?.content).toBe('Fictional answer [1] [2].');
    expect(answer?.citations).toEqual([
      {
        n: 1,
        kind: 'knowledge',
        sourceId: DOC,
        title: 'Fictional handbook',
        locator: 'Document, section 1',
      },
      {
        n: 3,
        kind: 'bsb',
        sourceId: NOTE_A,
        title: 'Fictional note 1',
        locator: 'Meeting note, passage 2',
      },
    ]);
  });

  it('redacts the whole answer when any note fails the live check, checking each note once', async () => {
    liveFor(NOTE_A);
    const c = clients({
      rows: [
        stored(1, {
          citations: [bsbCitation(1, refA), bsbCitation(2, refB)],
          bsb_refs: [refA, refB],
        }),
        stored(2, { citations: [bsbCitation(1, refA)], bsb_refs: [refA] }),
      ],
    });
    const result = await loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(true), canSeePerformance: false },
      [turn(1, { uses_bsb: true }), turn(2, { uses_bsb: true })]
    );
    expect(result.get(id(1))).toMatchObject({
      content: V2_REDACTED_NOTICE,
      citations: [],
      redacted: true,
    });
    expect(result.get(id(2))?.redacted).toBe(false);
    expect(mocks.gateBsbNotes).toHaveBeenCalledTimes(2);
  });

  it('treats a gate exception as a failed note', async () => {
    mocks.gateBsbNotes.mockRejectedValue(new Error(LEAK_MARKER));
    const c = clients({
      rows: [stored(1, { citations: [bsbCitation(1, refA)], bsb_refs: [refA] })],
    });
    const result = await loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(true), canSeePerformance: false },
      [turn(1, { uses_bsb: true })]
    );
    expect(result.get(id(1))?.content).toBe(V2_REDACTED_NOTICE);
  });

  it('shows the notice for an answer the read RPC marked redacted', async () => {
    const c = clients({
      rows: [
        stored(1, {
          answer: null,
          citations: [],
          redacted: true,
          redaction_reason: 'bsb_source_withdrawn',
        }),
      ],
    });
    const result = await loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(true), canSeePerformance: false },
      [turn(1, { uses_bsb: true })]
    );
    expect(result.get(id(1))).toMatchObject({ content: V2_REDACTED_NOTICE, redacted: true });
  });

  it('reads a performance answer through RLS by pointer, and says when it is gone', async () => {
    const c = clients({
      rows: [stored(1, { answer: '', citations: [] }), stored(2, { answer: '', citations: [] })],
      insight: [{ id: MESSAGE, content: 'Fictional reflection summary.', status: 'complete' }],
    });
    const deps = {
      supabase: c.supabase,
      admin: c.admin,
      scope: scope(false),
      canSeePerformance: true,
    };
    const turns = [
      turn(1, { intent: 'performance', performance_message_id: MESSAGE }),
      turn(2, { intent: 'performance', performance_message_id: id(399) }),
    ];
    const result = await loadV2Answers(deps, turns);
    expect(result.get(id(1))).toMatchObject({
      content: 'Fictional reflection summary.',
      redacted: false,
    });
    expect(result.get(id(2))).toMatchObject({ content: V2_PERFORMANCE_GONE, redacted: true });
    expect(c.from).toHaveBeenCalledWith('performance_insight_messages');

    const nonAdmin = await loadV2Answers({ ...deps, canSeePerformance: false }, turns);
    expect(nonAdmin.get(id(1))?.content).toBe(V2_PERFORMANCE_GONE);
  });

  it('fails the reload on a read error and logs only the code', async () => {
    const c = clients({
      readError: { code: '42501', message: LEAK_MARKER, details: LEAK_MARKER, hint: LEAK_MARKER },
    });
    await expect(
      loadV2Answers(
        { supabase: c.supabase, admin: c.admin, scope: scope(true), canSeePerformance: false },
        [turn(1)]
      )
    ).rejects.toBeInstanceOf(ReloadError);
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain('42501');
    expect(logged).not.toContain(LEAK_MARKER);
  });
});
