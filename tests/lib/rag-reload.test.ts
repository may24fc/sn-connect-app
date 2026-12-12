import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * D16: v2 reload. The live gate is mocked; the read RPC, the snapshot-set RPC and RLS reads are
 * fakes. Round 1 adds the final set re-check (B2), the access-level redaction (B4), the check
 * concurrency and signal (S1) and the purge notice (S4). Round 2 (R2-3) replaces the B2 union
 * re-check with ONE final per-answer verdict statement. Fictional ids.
 */

const mocks = vi.hoisted(() => ({ gateBsbNotes: vi.fn() }));
vi.mock('@/lib/ai/rag/bsb-live', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/ai/rag/bsb-live')>()),
  gateBsbNotes: mocks.gateBsbNotes,
}));

import {
  RELOAD_CHECK_CONCURRENCY,
  ReloadError,
  V2_ACCESS_NOTICE,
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
  for (const method of ['select', 'in', 'eq', 'is', 'abortSignal'])
    builder[method] = vi.fn(() => builder);
  // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
  builder.then = (resolve: (value: Result) => unknown) => Promise.resolve(result).then(resolve);
  return builder;
}

type Snapshot = { id: string; revision: number; version: string };

function clients(options: {
  rows?: Array<unknown>;
  readError?: unknown;
  knowledge?: Array<unknown>;
  insight?: Array<unknown>;
  /** The final per-answer verdict (R2-3), per set; every set is eligible by default. */
  eligible?: (snapshots: Array<Snapshot>) => boolean;
  verdictError?: unknown;
}) {
  const answer = (name: string, args: Record<string, unknown>): Result => {
    if (name === 'bsb_snapshot_set_verdicts') {
      if (options.verdictError) return { data: null, error: options.verdictError };
      const sets = args.p_sets as Array<{ key: string; snapshots: Array<Snapshot> }>;
      return {
        data: sets.map((set) => ({
          set_key: set.key,
          eligible: options.eligible ? options.eligible(set.snapshots) : true,
        })),
        error: null,
      };
    }
    return options.readError
      ? { data: null, error: options.readError }
      : { data: options.rows ?? [], error: null };
  };
  // Awaitable like a PostgREST builder, with `abortSignal`.
  const rpc = vi.fn((name: string, args: Record<string, unknown>) => {
    const pending = Promise.resolve().then(() => answer(name, args));
    return Object.assign(pending, { abortSignal: vi.fn(() => pending) });
  });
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
    knowledge_access: 'all',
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
    expect(c.rpc).toHaveBeenCalledWith('read_unified_turn_answers_v2', { p_turn_ids: [id(1)] });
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

  it('judges every answer in one final statement, after a held Drive check (R2-3)', async () => {
    // Note B's live check is held open; note A is revoked meanwhile; then B's check answers.
    let releaseB: () => void = () => undefined;
    const bHeld = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let revokedA = false;
    const order: Array<string> = [];
    mocks.gateBsbNotes.mockImplementation(
      async (_deps: unknown, notes: Array<{ sourceId: string }>) => {
        const note = notes[0] as { sourceId: string };
        if (note.sourceId === NOTE_B) await bHeld;
        order.push(`gate:${note.sourceId.slice(-1)}`);
        return {
          live: new Map([[note.sourceId, { sourceId: note.sourceId, title: 'Fictional note' }]]),
          dropped: new Map(),
        };
      }
    );
    const c = clients({
      rows: [
        stored(1, {
          citations: [bsbCitation(1, refA), bsbCitation(2, refB)],
          bsb_refs: [refA, refB],
        }),
        stored(2, { citations: [bsbCitation(1, refB)], bsb_refs: [refB] }),
      ],
      eligible: (snapshots) => {
        order.push(`set:${snapshots.length}`);
        return !(revokedA && snapshots.some((s) => s.id === NOTE_A));
      },
    });
    const pending = loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(true), canSeePerformance: false },
      [turn(1, { uses_bsb: true }), turn(2, { uses_bsb: true })]
    );
    await vi.waitFor(() => expect(order).toContain('gate:1'));
    revokedA = true;
    releaseB();
    const result = await pending;
    expect(result.get(id(1))).toMatchObject({ content: V2_REDACTED_NOTICE, redacted: true });
    expect(result.get(id(2))?.redacted).toBe(false);
    // One statement, after every gate, with one set per answer.
    const verdictCalls = c.rpc.mock.calls.filter(([name]) => name === 'bsb_snapshot_set_verdicts');
    expect(verdictCalls).toHaveLength(1);
    expect(order.indexOf('set:2')).toBeGreaterThan(order.indexOf('gate:2'));
    expect(order.filter((entry) => entry.startsWith('set:'))).toEqual(['set:2', 'set:1']);
  });

  it('judges more than 50 snapshots in the same one statement, revoked mid-batch (R2-3)', async () => {
    // 3 answers x 20 notes = 60 distinct snapshots: more than one snapshot-set call could take.
    const refs = Array.from({ length: 60 }, (_, index) => ({
      sourceId: id(600 + index),
      version: '2026-11-24T02:01:16.986Z',
      revision: 1,
    }));
    const revokedNote = refs[0]?.sourceId as string;
    const heldNote = refs[59]?.sourceId as string;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let revoked = false;
    const gated: Array<string> = [];
    mocks.gateBsbNotes.mockImplementation(
      async (_deps: unknown, notes: Array<{ sourceId: string }>) => {
        const note = notes[0] as { sourceId: string };
        if (note.sourceId === heldNote) await held;
        gated.push(note.sourceId);
        return {
          live: new Map([[note.sourceId, { sourceId: note.sourceId, title: 'Fictional note' }]]),
          dropped: new Map(),
        };
      }
    );
    const c = clients({
      rows: [0, 1, 2].map((group) =>
        stored(group + 1, {
          citations: [bsbCitation(1, refs[group * 20] as typeof refA)],
          bsb_refs: refs.slice(group * 20, group * 20 + 20),
        })
      ),
      eligible: (snapshots) => !(revoked && snapshots.some((s) => s.id === revokedNote)),
    });
    const pending = loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(true), canSeePerformance: false },
      [1, 2, 3].map((n) => turn(n, { uses_bsb: true }))
    );
    // The first note passed its live check long ago; it is revoked while the last batch is held.
    await vi.waitFor(() => expect(gated).toContain(revokedNote));
    await vi.waitFor(() => expect(gated.length).toBeGreaterThanOrEqual(54));
    revoked = true;
    release();
    const result = await pending;
    expect(result.get(id(1))).toMatchObject({ content: V2_REDACTED_NOTICE, redacted: true });
    expect(result.get(id(2))?.redacted).toBe(false);
    expect(result.get(id(3))?.redacted).toBe(false);
    const verdictCalls = c.rpc.mock.calls.filter(([name]) => name === 'bsb_snapshot_set_verdicts');
    expect(verdictCalls).toHaveLength(1);
    expect(c.rpc.mock.calls.map(([name]) => name)).not.toContain('bsb_sources_snapshot_eligible');
  });

  it('redacts every answer with notes when the final verdict fails, logging only the code (R2-3)', async () => {
    const c = clients({
      rows: [
        stored(1, { citations: [bsbCitation(1, refA)], bsb_refs: [refA] }),
        stored(2, { citations: [bsbCitation(1, refB)], bsb_refs: [refB] }),
        stored(3),
      ],
      knowledge: [{ id: DOC, title: 'Fictional handbook' }],
      verdictError: { code: '57014', message: LEAK_MARKER },
    });
    const result = await loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(true), canSeePerformance: false },
      [turn(1, { uses_bsb: true }), turn(2, { uses_bsb: true }), turn(3)]
    );
    expect(result.get(id(1))?.content).toBe(V2_REDACTED_NOTICE);
    expect(result.get(id(2))?.content).toBe(V2_REDACTED_NOTICE);
    expect(result.get(id(3))?.redacted).toBe(false);
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain('57014');
    expect(logged).not.toContain(LEAK_MARKER);
  });

  it('withholds an answer built from admin-only knowledge from a demoted reader (B4)', async () => {
    const rows = [
      stored(1, { knowledge_access: 'admin' }),
      // Rows written before the column existed count as admin.
      stored(2, { knowledge_access: null }),
      stored(3),
    ];
    const c = clients({ rows, knowledge: [{ id: DOC, title: 'Fictional handbook' }] });
    const turns = [turn(1), turn(2), turn(3)];
    const asAdmin = await loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(true), canSeePerformance: false },
      turns
    );
    expect(asAdmin.get(id(1))?.redacted).toBe(false);

    const demoted = await loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(false), canSeePerformance: false },
      turns
    );
    for (const n of [1, 2]) {
      expect(demoted.get(id(n))).toEqual({
        content: V2_ACCESS_NOTICE,
        citations: [],
        status: 'complete',
        redacted: true,
      });
    }
    expect(demoted.get(id(3))).toMatchObject({ content: 'Fictional answer [1] [2].' });
  });

  it('runs at most six live checks at once and passes the request signal (S1)', async () => {
    let inFlight = 0;
    let peak = 0;
    const signals: Array<unknown> = [];
    mocks.gateBsbNotes.mockImplementation(
      async (deps: { signal?: AbortSignal }, notes: Array<{ sourceId: string }>) => {
        signals.push(deps.signal);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        const note = notes[0] as { sourceId: string };
        return {
          live: new Map([[note.sourceId, { sourceId: note.sourceId, title: 'Fictional note' }]]),
          dropped: new Map(),
        };
      }
    );
    const refs = Array.from({ length: 14 }, (_, index) => ({
      sourceId: id(500 + index),
      version: '2026-11-24T02:01:16.986Z',
      revision: 1,
    }));
    const c = clients({
      rows: refs.map((ref, index) =>
        stored(10 + index, { citations: [bsbCitation(1, ref)], bsb_refs: [ref] })
      ),
    });
    const controller = new AbortController();
    await loadV2Answers(
      {
        supabase: c.supabase,
        admin: c.admin,
        scope: scope(true),
        canSeePerformance: false,
        signal: controller.signal,
      },
      refs.map((_, index) => turn(10 + index, { uses_bsb: true }))
    );
    expect(mocks.gateBsbNotes).toHaveBeenCalledTimes(14);
    expect(peak).toBeLessThanOrEqual(RELOAD_CHECK_CONCURRENCY);
    expect(signals.every((signal) => signal === controller.signal)).toBe(true);
  });

  it('fails the reload when the request is cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const c = clients({ rows: [stored(1)] });
    await expect(
      loadV2Answers(
        {
          supabase: c.supabase,
          admin: c.admin,
          scope: scope(true),
          canSeePerformance: false,
          signal: controller.signal,
        },
        [turn(1)]
      )
    ).rejects.toBeInstanceOf(ReloadError);
  });

  it('shows the retention notice for a reflection answer the purge erased (S4)', async () => {
    const c = clients({ rows: [stored(1, { answer: '', citations: [] })] });
    const result = await loadV2Answers(
      { supabase: c.supabase, admin: c.admin, scope: scope(false), canSeePerformance: true },
      [
        turn(1, {
          intent: 'performance',
          performance_message_id: null,
          performance_purged_at: '2026-12-12T00:00:00Z',
        }),
      ]
    );
    expect(result.get(id(1))).toMatchObject({ content: V2_PERFORMANCE_GONE, redacted: true });
  });
});
