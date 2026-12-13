// @vitest-environment node
import {
  type ConversationState,
  FIXED_TURN_STATE,
  type TurnState,
  emptyConversation,
  labelReferents,
  listState,
  loadConversationState,
  regateReferents,
  stateForRefs,
  subjectState,
  turnStateSchema,
} from '@/lib/ai/rag/conversation';
import type { RetrievalScope } from '@/lib/ai/rag/scope';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from '../eval/unified-rag/fake-supabase';
import { idOf } from '../eval/unified-rag/fixtures';
import { scopeFor } from '../eval/unified-rag/scope-for';
import { type World, buildWorld, fakeEmbed } from '../eval/unified-rag/world';

/** Conversation state: the stored shape, loading earlier turns, labels and re-gating. Fictional. */

const USER = '0e1a3c51-aaaa-4aaa-9aaa-000000000001';
const THREAD = '0e1a3c51-bbbb-4bbb-9bbb-000000000001';
const DOC_A = '0e1a3c51-cccc-4ccc-9ccc-000000000001';
const DOC_B = '0e1a3c51-cccc-4ccc-9ccc-000000000002';
const NOTE_A = '0e1a3c51-dddd-4ddd-9ddd-000000000001';
const NOTE_B = '0e1a3c51-dddd-4ddd-9ddd-000000000002';

/** Turn ids ascend with recency, so the fake's `order('id', desc)` is newest first. */
const turnId = (n: number) => `0e1a3c51-eeee-4eee-9eee-${String(n).padStart(12, '0')}`;

describe('turnStateSchema mirrors the database validator', () => {
  const valid: TurnState = {
    v: 1,
    shape: 'options',
    pending: 'summarize',
    options: [
      { kind: 'bsb', sourceId: NOTE_A },
      { kind: 'knowledge', sourceId: DOC_A },
    ],
    subject: [],
    origin: turnId(1),
  };

  it('accepts a list state, an answer state and the fixed state', () => {
    expect(turnStateSchema.safeParse(valid).success).toBe(true);
    expect(
      turnStateSchema.safeParse(subjectState('summary', [{ kind: 'bsb', sourceId: NOTE_A }]))
        .success
    ).toBe(true);
    expect(turnStateSchema.safeParse(FIXED_TURN_STATE).success).toBe(true);
  });

  it.each([
    ['an extra key', { ...valid, title: 'Alex Rivera' }],
    ['text in a ref', { ...valid, options: [{ kind: 'bsb', sourceId: NOTE_A, title: 'x' }] }],
    ['an uppercase id', { ...valid, options: [{ kind: 'bsb', sourceId: NOTE_A.toUpperCase() }] }],
    ['a non-uuid id', { ...valid, options: [{ kind: 'bsb', sourceId: 'Alex Rivera listing' }] }],
    ['a missing kind', { ...valid, options: [{ sourceId: NOTE_A }] }],
    ['an unknown kind', { ...valid, options: [{ kind: 'web', sourceId: NOTE_A }] }],
    ['a free-text origin', { ...valid, origin: 'the listing one' }],
    ['options on an answer', { ...valid, shape: 'answer' }],
    ['a pending action on a summary', { ...FIXED_TURN_STATE, shape: 'summary', pending: 'lookup' }],
    [
      'nine options',
      { ...valid, options: Array.from({ length: 9 }, () => ({ kind: 'bsb', sourceId: NOTE_A })) },
    ],
    [
      'five subjects',
      {
        ...FIXED_TURN_STATE,
        shape: 'compare',
        subject: Array.from({ length: 5 }, () => ({ kind: 'bsb', sourceId: NOTE_A })),
      },
    ],
    ['version 2', { ...valid, v: 2 }],
    ['a missing key', { v: 1, shape: 'fixed', options: [], subject: [] }],
  ])('rejects %s', (_label, state) => {
    expect(turnStateSchema.safeParse(state).success).toBe(false);
  });
});

describe('stateForRefs (C3: the state names only notes the answer records)', () => {
  const refs = [{ sourceId: NOTE_A }];

  it('keeps a state whose notes are all recorded, and documents always', () => {
    const state = listState('options', 'summarize', [
      { kind: 'bsb', sourceId: NOTE_A },
      { kind: 'knowledge', sourceId: DOC_A },
    ]);
    expect(stateForRefs(state, refs)).toEqual({ state, filtered: 0 });
  });

  it('drops an options list whole rather than renumber it', () => {
    const state = listState(
      'options',
      'summarize',
      [
        { kind: 'bsb', sourceId: NOTE_A },
        { kind: 'bsb', sourceId: NOTE_B },
      ],
      turnId(1)
    );
    expect(stateForRefs(state, refs)).toEqual({
      state: { ...FIXED_TURN_STATE, origin: turnId(1) },
      filtered: 2,
    });
  });

  it('filters an unrecorded note out of the subject', () => {
    const state = subjectState('compare', [
      { kind: 'bsb', sourceId: NOTE_B },
      { kind: 'knowledge', sourceId: DOC_A },
    ]);
    expect(stateForRefs(state, refs)).toEqual({
      state: subjectState('compare', [{ kind: 'knowledge', sourceId: DOC_A }]),
      filtered: 1,
    });
    expect(stateForRefs(null, refs)).toEqual({ state: null, filtered: 0 });
  });
});

interface TurnFixture {
  n: number;
  question: string;
  status?: string;
  answerVersion?: number;
  usesBsb?: boolean;
  /** Not visible through the caller's RLS (a meeting-note turn after a demotion). */
  hidden?: boolean;
  /** The RPC row; omitted = no row (the RPC returns none for an excluded id). */
  stored?: {
    redacted?: boolean;
    citations?: Array<Record<string, unknown>>;
    knowledgeAccess?: 'all' | 'admin' | null;
    state?: unknown;
    /** Default: every note the state names, at `SNAPSHOT_1` (C3). */
    bsbRefs?: Array<{ sourceId: string; version: string; revision: number }>;
    /** The answer text the read returns (the SQL returns it only for knowledge-only turns). */
    answer?: string | null;
  };
}

const SNAPSHOT_1 = { version: '2026-11-02T09:00:00+00:00', revision: 1 };

/** The notes a stored state names, at `SNAPSHOT_1` (what the answer would have recorded). */
function refsOf(state: unknown): Array<{ sourceId: string; version: string; revision: number }> {
  const parsed = turnStateSchema.safeParse(state);
  if (!parsed.success) return [];
  return [...parsed.data.options, ...parsed.data.subject]
    .filter((ref) => ref.kind === 'bsb')
    .map((ref) => ({ sourceId: ref.sourceId, ...SNAPSHOT_1 }));
}

interface ClientOptions {
  failState?: boolean;
  failTurns?: boolean;
  /** The service-role latest-turn read fails. */
  failLatest?: boolean;
}

function clients(turns: Array<TurnFixture>, options: ClientOptions = {}) {
  const all = turns.map((turn) => ({
    id: turnId(turn.n),
    thread_id: THREAD,
    user_id: USER,
    question: turn.question,
    status: turn.status ?? 'complete',
    answer_version: turn.answerVersion ?? 2,
    uses_bsb: turn.usesBsb ?? false,
    created_at: `2026-12-12T00:00:${String(turn.n).padStart(2, '0')}Z`,
    hidden: turn.hidden ?? false,
  }));
  const rows = all.filter((row) => !row.hidden);
  const rls = fakeSupabase({
    tables: { unified_ai_turns: rows },
    ...(options.failTurns ? { failingTables: ['unified_ai_turns'] } : {}),
  });
  const read = vi.fn((args: Record<string, unknown>) => {
    if (options.failState) return { data: null, error: { code: 'XX000', message: 'row (text)' } };
    const ids = (args.p_turn_ids as Array<string>) ?? [];
    const data = turns
      .filter((turn) => ids.includes(turnId(turn.n)) && turn.stored)
      .map((turn) => ({
        turn_id: turnId(turn.n),
        redacted: turn.stored?.redacted ?? false,
        citations: turn.stored?.citations ?? [],
        bsb_refs: turn.stored?.bsbRefs ?? refsOf(turn.stored?.state),
        knowledge_access: turn.stored?.knowledgeAccess ?? 'all',
        turn_state: turn.stored?.redacted ? null : (turn.stored?.state ?? null),
        answer: turn.stored?.redacted ? null : (turn.stored?.answer ?? null),
      }));
    return { data, error: null };
  });
  // Service role: every turn of the thread (the id-only latest-turn read).
  const admin = fakeSupabase({
    tables: { unified_ai_turns: all },
    rpcs: { read_unified_turn_state: read },
    ...(options.failLatest ? { failingTables: ['unified_ai_turns'] } : {}),
  });
  return { rls, admin, read };
}

async function load(
  turns: Array<TurnFixture>,
  scope: RetrievalScope,
  options: ClientOptions = {}
): Promise<{
  state: ConversationState;
  read: ReturnType<typeof clients>['read'];
  rls: ReturnType<typeof clients>['rls'];
  admin: ReturnType<typeof clients>['admin'];
}> {
  const { rls, admin, read } = clients(turns, options);
  const state = await loadConversationState({
    supabase: rls.client,
    admin: admin.client,
    userId: USER,
    scope,
    threadId: THREAD,
  });
  return { state, read, rls, admin };
}

const OPTIONS_STATE = listState('options', 'summarize', [
  { kind: 'bsb', sourceId: NOTE_A },
  { kind: 'bsb', sourceId: NOTE_B },
  { kind: 'knowledge', sourceId: DOC_A },
]);
const ASK = 'Summarize a document that involves Alex Rivera. What are the main points?';

describe('loadConversationState', () => {
  let admin: RetrievalScope;
  let employee: RetrievalScope;
  beforeEach(async () => {
    admin = await scopeFor('admin');
    employee = await scopeFor('employee');
  });

  it('reads the live list of the previous turn, with its own question as the request', async () => {
    const { state, read } = await load(
      [
        { n: 1, question: 'Earlier question?', stored: { state: subjectState('answer', []) } },
        { n: 2, question: ASK, usesBsb: true, stored: { state: OPTIONS_STATE } },
      ],
      admin
    );
    expect(state.history).toEqual(['Earlier question?', ASK]);
    expect(state.list).toEqual({
      turnId: turnId(2),
      turnsAgo: 0,
      distanceVerified: true,
      shape: 'options',
      pending: 'summarize',
      // Notes carry the snapshot the list recorded (item 2).
      options: [
        { kind: 'bsb', sourceId: NOTE_A, snapshot: SNAPSHOT_1 },
        { kind: 'bsb', sourceId: NOTE_B, snapshot: SNAPSHOT_1 },
        { kind: 'knowledge', sourceId: DOC_A },
      ],
      request: ASK,
      originTurnId: turnId(2),
    });
    // One state read, for the verified user, of the v2 complete turns.
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toEqual({
      p_user_id: USER,
      p_turn_ids: [turnId(2), turnId(1)],
    });
    expect(state.metrics).toEqual({ stateMissing: 0, stateReadFailed: false, dropped: {} });
  });

  it('follows origin to the turn whose question is the request', async () => {
    const relist = { ...OPTIONS_STATE, origin: turnId(1) };
    const { state } = await load(
      [
        { n: 1, question: ASK, stored: { state: OPTIONS_STATE } },
        { n: 2, question: 'the follow-up one', stored: { state: relist } },
      ],
      admin
    );
    expect(state.list).toMatchObject({ turnId: turnId(2), request: ASK, originTurnId: turnId(1) });
  });

  it('reads an origin outside the loaded turns through RLS, in this thread', async () => {
    const relist = { ...OPTIONS_STATE, origin: turnId(1) };
    const turns: Array<TurnFixture> = [{ n: 1, question: ASK, stored: { state: OPTIONS_STATE } }];
    for (let n = 2; n <= 7; n += 1)
      turns.push({ n, question: `Question ${n}?`, stored: { state: FIXED_TURN_STATE } });
    turns.push({ n: 8, question: 'which one?', stored: { state: relist } });
    const { state, rls } = await load(turns, admin);
    expect(state.history).not.toContain(ASK);
    expect(state.list).toMatchObject({ request: ASK, originTurnId: turnId(1) });
    expect(rls.calls.filter((call) => call.name === 'unified_ai_turns')).toHaveLength(2);
  });

  it('never uses an origin question from a meeting-note turn out of BSB scope', async () => {
    const relist = {
      ...listState('options', 'summarize', [{ kind: 'knowledge', sourceId: DOC_A }]),
      origin: turnId(1),
    };
    const turns: Array<TurnFixture> = [
      { n: 1, question: ASK, usesBsb: true, stored: { state: OPTIONS_STATE } },
    ];
    turns.push({ n: 2, question: 'which one?', stored: { state: relist } });
    const { state } = await load(turns, employee);
    expect(state.history).toEqual(['which one?']);
    expect(state.list).toBeNull();
  });

  it('marks a list from an earlier turn as not the previous one', async () => {
    const { state } = await load(
      [
        { n: 1, question: ASK, stored: { state: OPTIONS_STATE } },
        { n: 2, question: 'Something else?', stored: { state: subjectState('answer', []) } },
      ],
      admin
    );
    expect(state.list?.turnsAgo).toBe(1);
  });

  it('ignores a list older than the window', async () => {
    const turns: Array<TurnFixture> = [{ n: 1, question: ASK, stored: { state: OPTIONS_STATE } }];
    for (let n = 2; n <= 5; n += 1)
      turns.push({ n, question: `Q${n}?`, stored: { state: FIXED_TURN_STATE } });
    const { state } = await load(turns, admin);
    expect(state.list).toBeNull();
  });

  it('carries only the previous turn’s citations, within scope', async () => {
    const citations = [
      { n: 1, kind: 'knowledge', sourceId: DOC_A, chunkIndex: 0 },
      { n: 2, kind: 'bsb', sourceId: NOTE_A, chunkIndex: 0 },
      { n: 3, kind: 'knowledge', sourceId: DOC_A, chunkIndex: 1 },
    ];
    const { state } = await load(
      [{ n: 1, question: 'Q?', stored: { citations, state: subjectState('answer', []) } }],
      admin
    );
    expect(state.cited).toEqual([DOC_A, NOTE_A]);
    expect(state.citedRefs).toEqual([
      { kind: 'knowledge', sourceId: DOC_A },
      { kind: 'bsb', sourceId: NOTE_A },
    ]);
    const scoped = await load(
      [{ n: 1, question: 'Q?', stored: { citations, state: subjectState('answer', []) } }],
      employee
    );
    expect(scoped.state.cited).toEqual([DOC_A]);
  });

  it('a redacted turn contributes its question only (counted)', async () => {
    const { state } = await load(
      [
        {
          n: 1,
          question: ASK,
          stored: {
            redacted: true,
            state: OPTIONS_STATE,
            citations: [{ kind: 'knowledge', sourceId: DOC_A }],
          },
        },
      ],
      admin
    );
    expect(state.history).toEqual([ASK]);
    expect(state.list).toBeNull();
    expect(state.cited).toEqual([]);
    expect(state.metrics.dropped).toEqual({ turn_redacted: 1 });
  });

  it('an incomplete turn contributes its question only and is not read', async () => {
    const { state, read } = await load(
      [{ n: 1, question: ASK, status: 'error', stored: { state: OPTIONS_STATE } }],
      admin
    );
    expect(state.history).toEqual([ASK]);
    expect(state.list).toBeNull();
    expect(state.metrics.dropped).toEqual({ turn_incomplete: 1 });
    expect(read.mock.calls[0]?.[0]).toBeUndefined();
  });

  it('counts legacy turns (v1, or v2 without a state) as state missing', async () => {
    const { state } = await load(
      [
        { n: 1, question: 'Old v1?', answerVersion: 1 },
        { n: 2, question: ASK, stored: { state: null } },
      ],
      admin
    );
    expect(state.history).toEqual(['Old v1?', ASK]);
    expect(state.list).toBeNull();
    expect(state.metrics.stateMissing).toBe(2);
  });

  it('skips a meeting-note turn entirely without BSB scope (kill switch, demotion)', async () => {
    const { state, read } = await load(
      [
        { n: 1, question: 'Earlier?', stored: { state: FIXED_TURN_STATE } },
        { n: 2, question: ASK, usesBsb: true, stored: { state: OPTIONS_STATE } },
      ],
      employee
    );
    expect(state.history).toEqual(['Earlier?']);
    expect(state.list).toBeNull();
    expect(state.metrics.dropped).toEqual({ bsb_out_of_scope: 1 });
    expect(read.mock.calls[0]?.[0]).toMatchObject({ p_turn_ids: [turnId(1)] });
  });

  it('nulls out-of-scope note options, keeping the displayed numbering', async () => {
    const { state } = await load(
      [{ n: 1, question: ASK, stored: { state: OPTIONS_STATE } }],
      employee
    );
    expect(state.list?.options).toEqual([null, null, { kind: 'knowledge', sourceId: DOC_A }]);
    expect(state.metrics.dropped).toEqual({ bsb_out_of_scope: 2 });
  });

  it('skips a turn stamped admin for a reader without admin-level access', async () => {
    const { state } = await load(
      [
        {
          n: 1,
          question: 'What is in the board register?',
          stored: {
            knowledgeAccess: 'admin',
            state: listState('options', 'summarize', [{ kind: 'knowledge', sourceId: DOC_B }]),
          },
        },
      ],
      employee
    );
    expect(state.history).toEqual([]);
    expect(state.list).toBeNull();
    expect(state.metrics.dropped).toEqual({ access_level: 1 });
  });

  it('degrades to questions only when the state read fails (logged by code)', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { state } = await load(
      [
        {
          n: 1,
          question: ASK,
          stored: { state: OPTIONS_STATE, citations: [{ kind: 'knowledge', sourceId: DOC_A }] },
        },
      ],
      admin,
      { failState: true }
    );
    expect(state).toEqual(
      emptyConversation({
        history: [ASK],
        metrics: { stateMissing: 0, stateReadFailed: true, dropped: {} },
      })
    );
    expect(JSON.stringify(errors.mock.calls)).toContain('XX000');
    expect(JSON.stringify(errors.mock.calls)).not.toContain('row (text)');
    errors.mockRestore();
  });

  describe("rule: a bare pick or carry uses only the thread's actual latest turn", () => {
    const DOC_LIST = listState('options', 'summarize', [
      { kind: 'knowledge', sourceId: DOC_A },
      { kind: 'knowledge', sourceId: DOC_B },
    ]);
    const cited = [{ n: 1, kind: 'knowledge', sourceId: DOC_A, chunkIndex: 0 }];

    it('list → a turn hidden by RLS (demotion): the list is not the previous turn', async () => {
      const { state, admin: service } = await load(
        [
          { n: 1, question: ASK, stored: { state: DOC_LIST, citations: cited } },
          { n: 2, question: 'What did the huddle decide?', usesBsb: true, hidden: true },
        ],
        employee
      );
      expect(state.list?.turnId).toBe(turnId(1));
      expect(state.list?.turnsAgo).toBe(1);
      expect(state.cited).toEqual([]);
      expect(state.metrics.dropped).toMatchObject({ latest_hidden: 1 });
      // The latest-turn read is service role, id only, in this user's thread.
      expect(service.calls.filter((call) => call.name === 'unified_ai_turns')).toHaveLength(1);
    });

    it('list → a meeting-note turn → kill switch: the list is not the previous turn', async () => {
      vi.stubEnv('AI_BSB_GENERATION_DISABLED', 'true');
      try {
        const killed = await scopeFor('admin');
        expect(killed.includeBsb).toBe(false);
        const { state } = await load(
          [
            { n: 1, question: ASK, stored: { state: DOC_LIST, citations: cited } },
            {
              n: 2,
              question: 'What did the huddle decide?',
              usesBsb: true,
              stored: { state: subjectState('answer', []) },
            },
          ],
          killed
        );
        expect(state.history).toEqual([ASK]);
        expect(state.list?.turnsAgo).toBe(1);
        expect(state.cited).toEqual([]);
        expect(state.metrics.dropped).toEqual({ bsb_out_of_scope: 1 });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('a failed latest-turn read fails closed: no previous turn', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { state } = await load(
        [{ n: 1, question: ASK, stored: { state: DOC_LIST, citations: cited } }],
        admin,
        { failLatest: true }
      );
      expect(state.list?.turnsAgo).toBe(1);
      expect(state.cited).toEqual([]);
      expect(state.metrics.dropped).toEqual({ latest_hidden: 1 });
      errors.mockRestore();
    });

    it('the visible newest turn that is the latest stays the previous turn', async () => {
      const { state } = await load(
        [{ n: 1, question: ASK, stored: { state: DOC_LIST, citations: cited } }],
        employee
      );
      expect(state.list?.turnsAgo).toBe(0);
      expect(state.cited).toEqual([DOC_A]);
      expect(state.metrics.dropped).toEqual({});
    });
  });

  it('a note option without its recorded snapshot is unavailable (numbering kept)', async () => {
    const { state } = await load(
      [{ n: 1, question: ASK, usesBsb: true, stored: { state: OPTIONS_STATE, bsbRefs: [] } }],
      admin
    );
    expect(state.list?.options).toEqual([null, null, { kind: 'knowledge', sourceId: DOC_A }]);
    expect(state.metrics.dropped).toEqual({ snapshot_missing: 2 });
  });

  describe('rule: origin resolution applies the same exclusions', () => {
    const relist = {
      ...listState('options', 'summarize', [{ kind: 'knowledge', sourceId: DOC_A }]),
      origin: turnId(1),
    };

    it('an origin in the window stamped admin gives no request after a demotion', async () => {
      const { state } = await load(
        [
          { n: 1, question: ASK, stored: { knowledgeAccess: 'admin', state: FIXED_TURN_STATE } },
          { n: 2, question: 'which one?', stored: { state: relist } },
        ],
        employee
      );
      expect(state.history).toEqual(['which one?']);
      expect(state.list).toBeNull();
      expect(state.metrics.dropped).toEqual({ access_level: 1 });
    });

    it('an origin outside the window stamped admin gives no request after a demotion', async () => {
      const turns: Array<TurnFixture> = [
        { n: 1, question: ASK, stored: { knowledgeAccess: 'admin', state: FIXED_TURN_STATE } },
      ];
      for (let n = 2; n <= 7; n += 1)
        turns.push({ n, question: `Question ${n}?`, stored: { state: FIXED_TURN_STATE } });
      turns.push({ n: 8, question: 'which one?', stored: { state: relist } });
      const { state, read } = await load(turns, employee);
      expect(state.list).toBeNull();
      expect(state.metrics.dropped).toEqual({ access_level: 1 });
      // The origin's stamp came from its own state read.
      expect(read.mock.calls.at(-1)?.[0]).toEqual({ p_user_id: USER, p_turn_ids: [turnId(1)] });
    });

    it('an origin outside the window whose state read fails gives no request', async () => {
      const turns: Array<TurnFixture> = [
        { n: 1, question: ASK, stored: { state: FIXED_TURN_STATE } },
      ];
      for (let n = 2; n <= 7; n += 1)
        turns.push({ n, question: `Question ${n}?`, stored: { state: FIXED_TURN_STATE } });
      turns.push({ n: 8, question: 'which one?', stored: { state: relist } });
      const { rls, admin: service } = clients(turns);
      let reads = 0;
      const failing = {
        ...service.client,
        from: service.client.from.bind(service.client),
        rpc: (name: string, args: Record<string, unknown>) => {
          reads += 1;
          return reads === 1
            ? service.client.rpc(name, args)
            : service.client.rpc('missing_function', args);
        },
      } as unknown as typeof service.client;
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const state = await loadConversationState({
        supabase: rls.client,
        admin: failing,
        userId: USER,
        scope: admin,
        threadId: THREAD,
      });
      errors.mockRestore();
      expect(reads).toBe(2);
      expect(state.list).toBeNull();
    });
  });

  it('a complete v2 turn the state read omits counts as admin-stamped (fail closed)', async () => {
    const { state } = await load([{ n: 1, question: 'What is in the register?' }], employee);
    expect(state.history).toEqual([]);
    expect(state.metrics.dropped).toEqual({ access_level: 1 });
    const asAdmin = await load([{ n: 1, question: 'What is in the register?' }], admin);
    expect(asAdmin.state.history).toEqual(['What is in the register?']);
  });

  it('starts fresh when the turn read fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { state, read } = await load([{ n: 1, question: ASK }], admin, { failTurns: true });
    expect(state).toEqual(emptyConversation());
    expect(read).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('ignores a stored state the schema rejects', async () => {
    const { state } = await load(
      [{ n: 1, question: ASK, stored: { state: { ...OPTIONS_STATE, title: 'Alex Rivera' } } }],
      admin
    );
    expect(state.list).toBeNull();
    expect(state.metrics.stateMissing).toBe(1);
  });
});

describe("PR3 prerequisite: a list's distance counts every turn of the thread", () => {
  const DOC_LIST = listState('options', 'summarize', [
    { kind: 'knowledge', sourceId: DOC_A },
    { kind: 'knowledge', sourceId: DOC_B },
  ]);

  it('a turn RLS hides between the list and the latest turn is counted', async () => {
    const employee = await scopeFor('employee');
    const { state } = await load(
      [
        { n: 1, question: ASK, stored: { state: DOC_LIST } },
        { n: 2, question: 'What did the huddle decide?', usesBsb: true, hidden: true },
        { n: 3, question: 'Anything else?', stored: { state: subjectState('answer', []) } },
      ],
      employee
    );
    // The visible rows alone would say 1; the id read says 2.
    expect(state.list).toMatchObject({ turnId: turnId(1), turnsAgo: 2, distanceVerified: true });
    expect(labelReferents(state).map((item) => item.label)).toEqual(['O1', 'O2']);
  });

  it('a list whose distance could not be verified is never offered to the planner', async () => {
    const admin = await scopeFor('admin');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { state } = await load(
      [
        { n: 1, question: ASK, stored: { state: DOC_LIST } },
        { n: 2, question: 'Anything else?', stored: { state: subjectState('answer', []) } },
      ],
      admin,
      { failLatest: true }
    );
    errors.mockRestore();
    expect(state.list).toMatchObject({ turnsAgo: 2, distanceVerified: false });
    expect(labelReferents(state).filter((item) => item.role === 'option')).toEqual([]);
  });

  it('a list four or more turns back is verified as out of the window', async () => {
    const admin = await scopeFor('admin');
    const turns: Array<TurnFixture> = [{ n: 1, question: ASK, stored: { state: DOC_LIST } }];
    for (let n = 2; n <= 5; n += 1) turns.push({ n, question: `Q${n}?`, hidden: n === 3 });
    const { state } = await load(turns, admin);
    expect(state.list).toBeNull();
  });
});

describe('replay candidates (C5: knowledge-only answers, for the planner)', () => {
  const cites = (id: string, kind: 'knowledge' | 'bsb' = 'knowledge') => [
    { n: 1, kind, sourceId: id, chunkIndex: 0 },
  ];
  const answerState = subjectState('answer', []);

  it('keeps at most two knowledge-only answers, newest first, with their position and level', async () => {
    const admin = await scopeFor('admin');
    const { state } = await load(
      [
        {
          n: 1,
          question: 'Q1?',
          stored: { state: answerState, citations: cites(DOC_A), answer: 'A1 [1]' },
        },
        {
          n: 2,
          question: 'Q2?',
          stored: {
            state: answerState,
            citations: cites(DOC_B),
            answer: 'A2 [1]',
            knowledgeAccess: 'admin',
          },
        },
        { n: 3, question: 'thanks', stored: { state: FIXED_TURN_STATE } },
        {
          n: 4,
          question: 'Q4?',
          stored: { state: answerState, citations: cites(DOC_A), answer: 'A4 [1]' },
        },
      ],
      admin
    );
    expect(state.history).toEqual(['Q1?', 'Q2?', 'thanks', 'Q4?']);
    expect(state.replay).toEqual([
      { turn: 1, text: 'A4 [1]', cited: [DOC_A], knowledgeAccess: 'all' },
      { turn: 3, text: 'A2 [1]', cited: [DOC_B], knowledgeAccess: 'admin' },
    ]);
  });

  it('never replays a meeting-note turn, a turn citing a note, a redacted turn or an uncited one', async () => {
    const admin = await scopeFor('admin');
    const { state } = await load(
      [
        // Defence in depth: the SQL never returns these answers; the loader skips them anyway.
        {
          n: 1,
          question: 'Q1?',
          usesBsb: true,
          stored: { state: answerState, citations: cites(DOC_A), answer: 'note answer' },
        },
        {
          n: 2,
          question: 'Q2?',
          stored: {
            state: answerState,
            citations: cites(NOTE_A, 'bsb'),
            answer: 'cites a note',
            bsbRefs: [],
          },
        },
        {
          n: 3,
          question: 'Q3?',
          stored: {
            state: answerState,
            citations: cites(DOC_A),
            answer: 'redacted',
            redacted: true,
          },
        },
        { n: 4, question: 'Q4?', stored: { state: answerState, citations: [], answer: 'uncited' } },
      ],
      admin
    );
    expect(state.replay).toEqual([]);
  });

  it('skips an answer stamped admin for a reader without admin-level access', async () => {
    const employee = await scopeFor('employee');
    const { state } = await load(
      [
        {
          n: 1,
          question: 'Q1?',
          stored: {
            state: answerState,
            citations: cites(DOC_A),
            answer: 'A1',
            knowledgeAccess: 'admin',
          },
        },
      ],
      employee
    );
    expect(state.replay).toEqual([]);
    expect(state.history).toEqual([]);
  });
});

describe('labelReferents (M5)', () => {
  it('labels options by displayed number, then up to 2 subjects and 4 cited', () => {
    const conversation = emptyConversation({
      list: {
        turnId: turnId(1),
        turnsAgo: 0,
        distanceVerified: true,
        shape: 'options',
        pending: 'summarize',
        options: [null, { kind: 'bsb', sourceId: NOTE_B }],
        request: ASK,
        originTurnId: turnId(1),
      },
      subject: [
        { kind: 'knowledge', sourceId: DOC_A },
        { kind: 'knowledge', sourceId: DOC_B },
        { kind: 'bsb', sourceId: NOTE_A },
      ],
      citedRefs: Array.from({ length: 5 }, (_, i) => ({
        kind: 'knowledge' as const,
        sourceId: `0e1a3c51-ffff-4fff-9fff-00000000000${i}`,
      })),
    });
    expect(labelReferents(conversation).map((item) => item.label)).toEqual([
      'O2',
      'S1',
      'S2',
      'R1',
      'R2',
      'R3',
      'R4',
    ]);
  });
});

describe('regateReferents (M4)', () => {
  let world: World;
  beforeEach(async () => {
    world = await buildWorld({ embed: fakeEmbed });
  });

  async function regate(
    role: 'admin' | 'employee',
    refs: Array<{ kind: 'knowledge' | 'bsb'; key: string }>
  ) {
    const labelled = refs.map((ref, index) => ({
      label: `O${index + 1}`,
      role: 'option' as const,
      ref: { kind: ref.kind, sourceId: idOf(ref.key) },
    }));
    return regateReferents(
      {
        supabase: world.rlsFor(role).client,
        scope: await scopeFor(role),
        gate: { admin: world.admin.client, readVersion: (fileId) => world.readVersion(fileId) },
      },
      labelled
    );
  }

  it('re-reads document titles through RLS and passes live notes, with their current titles', async () => {
    const { referents, dropped } = await regate('admin', [
      { kind: 'knowledge', key: 'K1' },
      { kind: 'bsb', key: 'B1' },
    ]);
    expect(referents.map((r) => [r.label, r.kind, r.title])).toEqual([
      ['O1', 'knowledge', 'Staff Leave Policy'],
      ['O2', 'bsb', 'Daycare Operations Meeting – March'],
    ]);
    expect(referents[1]?.live?.revision).toBe(3);
    expect(dropped).toEqual({});
  });

  it('drops what the reader can no longer use, by reason', async () => {
    const admin = await regate('admin', [
      { kind: 'bsb', key: 'B3' }, // revoked
      { kind: 'bsb', key: 'B4' }, // edited in Drive after approval
    ]);
    expect(admin.referents).toEqual([]);
    expect(admin.dropped).toEqual({ missing: 1, drive_changed: 1 });

    const employee = await regate('employee', [
      { kind: 'knowledge', key: 'K4' }, // admin-only document
      { kind: 'bsb', key: 'B1' },
    ]);
    expect(employee.referents).toEqual([]);
    expect(employee.dropped).toEqual({ knowledge_unavailable: 1, bsb_out_of_scope: 1 });
  });

  it('checks the documents replayed answers cited in the same query (criterion 10)', async () => {
    const role = 'employee' as const;
    const result = await regateReferents(
      {
        supabase: world.rlsFor(role).client,
        scope: await scopeFor(role),
        gate: { admin: world.admin.client, readVersion: (fileId) => world.readVersion(fileId) },
      },
      [],
      [idOf('K1'), idOf('K4')] // K4 is admin-only: an employee can't read it
    );
    expect([...result.readable.keys()]).toEqual([idOf('K1')]);
    expect(result.readable.get(idOf('K1'))).toEqual({ accessLevel: 'all' });
  });
});
