import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The unified chat route (streamed turns). The turn library, scope, limits
 * and insight library are mocked; this covers the route's own job: the gate order, the event
 * framing, persistence through the one atomic service-role RPC for the verified user (round-1 B1,
 * round-2 R2-1), abort and the request deadline,
 * sanitized errors, metadata-only spans and audit, the performance delegation (D10) and its
 * conversation link race (B3). Fixtures are fictional.
 */

const mocks = vi.hoisted(() => ({
  getAuthedSupabase: vi.fn(),
  admin: { rpc: vi.fn(), from: vi.fn() },
  runRagTurn: vi.fn(),
  resolveRetrievalScope: vi.fn(),
  consumeRateLimit: vi.fn(),
  logActivity: vi.fn(),
  checkInsightRateLimit: vi.fn(),
  prepareInsightTurn: vi.fn(),
  createInsightAnswerStream: vi.fn(),
  getConversation: vi.fn(),
  softDeleteConversation: vi.fn(),
}));

const recorded = vi.hoisted(
  () => [] as Array<{ span: string; method: string; args: Array<unknown> }>
);

vi.mock('@/app/api/ai/_lib', () => ({
  getAuthedSupabase: mocks.getAuthedSupabase,
  getAdminClient: () => mocks.admin,
  isAiAdmin: (role: string | null) => role === 'admin' || role === 'super_admin',
  getAllowedKnowledgeAccessLevels: (role: string | null) =>
    role === 'admin' || role === 'super_admin' ? ['all', 'admin'] : ['all'],
}));
vi.mock('@/app/api/performance/_lib', () => ({
  isPerformanceAdmin: (role: string | null) => role === 'admin' || role === 'super_admin',
}));
vi.mock('@/app/api/performance/insights/chat/route', () => ({ POST: vi.fn() }));
vi.mock('@/lib/ai/rag/turn', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/ai/rag/turn')>()),
  runRagTurn: mocks.runRagTurn,
}));
vi.mock('@/lib/ai/rag/scope', () => ({ resolveRetrievalScope: mocks.resolveRetrievalScope }));
vi.mock('@/lib/api/rate-limit', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api/rate-limit')>()),
  consumeRateLimit: mocks.consumeRateLimit,
}));
vi.mock('@/lib/audit', () => ({ logActivity: mocks.logActivity }));
vi.mock('@/lib/performance/insights/turn', () => ({
  checkInsightRateLimit: mocks.checkInsightRateLimit,
  prepareInsightTurn: mocks.prepareInsightTurn,
}));
vi.mock('@/lib/performance/insights/answer-stream', () => ({
  createInsightAnswerStream: mocks.createInsightAnswerStream,
}));
vi.mock('@/lib/performance/insights/conversations', () => ({
  getConversation: mocks.getConversation,
  softDeleteConversation: mocks.softDeleteConversation,
}));
vi.mock('langwatch/observability', () => {
  class RecordingSpan {
    constructor(private readonly name: string) {}
    private record(method: string, args: Array<unknown>) {
      recorded.push({ span: this.name, method, args });
      return this;
    }
    setType(...args: Array<unknown>) {
      return this.record('setType', args);
    }
    setAttribute(...args: Array<unknown>) {
      return this.record('setAttribute', args);
    }
    setAttributes(...args: Array<unknown>) {
      return this.record('setAttributes', args);
    }
    recordException(...args: Array<unknown>) {
      return this.record('recordException', args);
    }
    end(...args: Array<unknown>) {
      return this.record('end', args);
    }
  }
  return {
    getLangWatchTracer: () => ({
      startSpan: (name: string) => new RecordingSpan(name),
      withActiveSpan: async (name: string, run: (span: RecordingSpan) => unknown) =>
        run(new RecordingSpan(name)),
    }),
  };
});

import { POST } from '@/app/api/ai/unified-chat/route';
import { TURN_DEADLINE_MS } from '@/lib/ai/rag/deadline';
import { OUT_OF_SCOPE_REPLY } from '@/lib/ai/rag/generate';
import { type StreamEvent, streamErrorEvent } from '@/lib/ai/rag/stream-events';
import type { TurnOutcome } from '@/lib/ai/rag/turn';
import { INSIGHT_MODEL } from '@/lib/performance/insights/config';
import type { NextRequest } from 'next/server';

const USER_ID = '10000000-0000-4000-8000-000000000001';
const THREAD_ID = '20000000-0000-4000-8000-000000000002';
const KNOWLEDGE_ID = '30000000-0000-4000-8000-000000000003';
const NOTE_ID = '40000000-0000-4000-8000-000000000004';
const PRIOR_TURN = '50000000-0000-4000-8000-000000000005';
const INSIGHT_CONVERSATION = '60000000-0000-4000-8000-000000000006';
const INSIGHT_MESSAGE = '70000000-0000-4000-8000-000000000007';
const QUESTION = 'What does the fictional travel policy say about trains?';
const ANSWER = 'Trains are second class on the fictional policy [1].';
const LEAK_MARKER = 'upstream-secret-detail';
const WINNER_CONVERSATION = '90000000-0000-4000-8000-000000000009';
const ALLOWED = { allowed: true, retryAfterSeconds: 0 };
const ANSWER_STATE = { v: 1, shape: 'answer', pending: null, options: [], subject: [] } as const;
const DENIED = { allowed: false, retryAfterSeconds: 60 };

type Result = { data: unknown; error: unknown };
/** A fixed result, or one chosen from the calls the builder received (read at await time). */
type TableResult = Result | ((calls: Array<[string, Array<unknown>]>) => Result);
type Builder = Record<string, ReturnType<typeof vi.fn>> & {
  calls: Array<[string, Array<unknown>]>;
};

function query(source: TableResult): Builder {
  const builder = { calls: [] } as unknown as Builder;
  const result = () => (typeof source === 'function' ? source(builder.calls) : source);
  for (const method of [
    'select',
    'eq',
    'is',
    'order',
    'limit',
    'in',
    'update',
    'insert',
    'delete',
    'not',
    'or',
    'abortSignal',
  ]) {
    builder[method] = vi.fn((...args: Array<unknown>) => {
      builder.calls.push([method, args]);
      return builder;
    });
  }
  builder.maybeSingle = vi.fn(async () => result());
  builder.single = vi.fn(async () => result());
  // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
  (builder as Record<string, unknown>).then = (
    resolve: (value: Result) => unknown,
    reject: (reason: unknown) => unknown
  ) => Promise.resolve(result()).then(resolve, reject);
  return builder;
}

const threadRow = {
  id: THREAD_ID,
  performance_conversation_id: null,
  period_key: null,
  months_back: null,
};

const PERSISTED: Result = {
  data: [{ stored: true, purge_reason: null, replayed: false }],
  error: null,
};

/** The thread table: the conditional link update returns the row it changed (B3). */
function threads(link: Result = { data: [{ id: THREAD_ID }], error: null }): TableResult {
  return (calls) =>
    calls.some(([method]) => method === 'update') ? link : { data: threadRow, error: null };
}

function session(
  role = 'admin',
  tables: Record<string, TableResult> = {},
  rpc: Record<string, Result | Array<Result>> = {}
) {
  const results: Record<string, TableResult> = {
    unified_ai_threads: threads(),
    unified_ai_turns: { data: [], error: null },
    ...tables,
  };
  const rpcResults: Record<string, Result | Array<Result>> = {
    persist_unified_turn_v2: PERSISTED,
    persist_unified_turn: PERSISTED,
    ...rpc,
  };
  const rpcCalls: Array<[string, Record<string, unknown>]> = [];
  const callerRpcCalls: Array<string> = [];
  // R2-1: the atomic persist is a service-role call; the admin mock forwards it here.
  const persistRpc = async (name: string, args: Record<string, unknown>) => {
    rpcCalls.push([name, args]);
    const planned = rpcResults[name];
    if (Array.isArray(planned)) {
      const next = planned.shift();
      if (next instanceof Error) throw next;
      return next ?? PERSISTED;
    }
    return planned ?? { data: null, error: null };
  };
  const callerRpc = vi.fn(async (name: string) => {
    callerRpcCalls.push(name);
    return { data: null, error: null };
  });
  const built: Record<string, Array<Builder>> = {};
  const from = vi.fn((table: string) => {
    const builder = query(results[table] ?? { data: null, error: null });
    built[table] = [...(built[table] ?? []), builder];
    return builder;
  });
  mocks.getAuthedSupabase.mockResolvedValue({
    user: { id: USER_ID, email: 'admin@example.test', email_confirmed_at: '2026-01-01T00:00:00Z' },
    role,
    error: null,
    supabase: { from, rpc: callerRpc },
  });
  lastSession = { from, built, rpcCalls, callerRpcCalls, persistRpc };
  return lastSession;
}

function adminClient(rpc: Record<string, Result> = {}, tables: Record<string, Result> = {}) {
  const results: Record<string, Result> = {
    read_unified_turn_state_v2: { data: [], error: null },
    consume_bsb_chat_limit: { data: true, error: null },
    ...rpc,
  };
  const built: Record<string, Array<Builder>> = {};
  // Awaitable like the PostgREST builder, with `abortSignal` (the state read passes one).
  mocks.admin.rpc = vi.fn((name: string, args: Record<string, unknown> = {}) => {
    const promise = name.startsWith('persist_unified_turn')
      ? lastSession.persistRpc(name, args)
      : Promise.resolve(results[name] ?? { data: null, error: null });
    return Object.assign(promise, { abortSignal: () => promise });
  });
  const tableResults: Record<string, Result> = {
    knowledge_sources: { data: [{ id: KNOWLEDGE_ID, access_level: 'all' }], error: null },
    ...tables,
  };
  mocks.admin.from = vi.fn((table: string) => {
    const builder = query(tableResults[table] ?? { data: null, error: null });
    built[table] = [...(built[table] ?? []), builder];
    return builder;
  });
  return built;
}

function outcome(overrides: Partial<TurnOutcome> = {}): TurnOutcome {
  return {
    intent: 'lookup',
    intentSource: 'rules',
    status: 'complete',
    text: ANSWER,
    sources: [
      {
        n: 1,
        kind: 'knowledge',
        sourceId: KNOWLEDGE_ID,
        title: 'Fictional travel policy',
        date: null,
        version: '1',
        revision: null,
        chunkIndex: 0,
        text: 'Trains are second class.',
        startOffset: null,
        endOffset: null,
        sha256: null,
      },
    ],
    citations: [{ n: 1, kind: 'knowledge', sourceId: KNOWLEDGE_ID, chunkIndex: 0 }],
    valid: [1],
    removed: [],
    removedCount: 0,
    markerCount: 1,
    abstained: false,
    refused: null,
    bsbRefs: [],
    provenanceRefs: [],
    metrics: {
      candidates: 4,
      selected: 1,
      bsbDropped: {},
      bsbLimitDenied: false,
      broadened: false,
      scopeOverridden: false,
      mapMissed: 0,
      deadlineHit: false,
      planSource: 'none',
      planAction: null,
      planConfidence: null,
      planRefs: 0,
      planFallback: null,
      referentsOffered: 0,
      replayedAnswers: 0,
      clarified: false,
      scopedNoBroaden: false,
      pickMiss: null,
      referentsDropped: {},
      stateMissing: 0,
      stateReadFailed: false,
    },
    usage: { inputTokens: 120, outputTokens: 30 },
    model: 'fictional-model-1',
    knowledgeAccess: 'all',
    turnState: ANSWER_STATE,
    ...overrides,
  };
}

const answerEvents: Array<StreamEvent> = [
  { type: 'status', phase: 'searching', label: 'Searching…' },
  {
    type: 'sources',
    sources: [
      {
        n: 1,
        kind: 'knowledge',
        sourceId: KNOWLEDGE_ID,
        title: 'Fictional travel policy',
        locator: 'Document, section 1',
      },
    ],
  },
  { type: 'delta', text: ANSWER },
  { type: 'citations-final', valid: [1], removed: [] },
];

function turnYielding(events: Array<StreamEvent>, result: TurnOutcome) {
  mocks.runRagTurn.mockImplementation(async function* () {
    for (const event of events) yield event;
    return result;
  });
}

function ask(body: object, signal?: AbortSignal) {
  const request = new Request('http://localhost/api/ai/unified-chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  // The test environment's Request rejects a foreign AbortSignal; the route only reads it.
  if (signal) Object.defineProperty(request, 'signal', { value: signal });
  return POST(request as NextRequest);
}

async function events(response: Response): Promise<Array<Record<string, unknown>>> {
  const text = await response.text();
  return text
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Record<string, unknown>);
}

function rpcCall(name: string): Record<string, unknown> | undefined {
  const call = mocks.admin.rpc.mock.calls.find(([called]) => called === name);
  return call?.[1] as Record<string, unknown> | undefined;
}

/** The persist calls (one service-role RPC for the verified user, R2-1), v2 or the fallback. */
function persistCalls(): Array<Record<string, unknown>> {
  return lastSession.rpcCalls
    .filter(([name]) => name.startsWith('persist_unified_turn'))
    .map(([, args]) => args);
}

function persistNames(): Array<string> {
  return lastSession.rpcCalls
    .map(([name]) => name)
    .filter((name) => name.startsWith('persist_unified_turn'));
}

let lastSession: ReturnType<typeof session> = {
  from: vi.fn(),
  built: {},
  rpcCalls: [],
  callerRpcCalls: [],
  persistRpc: async () => PERSISTED,
};

function spanStrings(): string {
  return JSON.stringify(recorded.map((entry) => entry.args));
}

describe('the retired v1 path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    session();
    adminClient();
    mocks.consumeRateLimit.mockResolvedValue(ALLOWED);
    mocks.resolveRetrievalScope.mockResolvedValue({
      allowedAccessLevels: ['all'],
      includeBsb: false,
    });
    turnYielding(answerEvents, outcome());
  });
  afterEach(() => vi.unstubAllEnvs());

  it('streams the turn whatever UNIFIED_RAG_PIPELINE holds: the flag is gone, with no v1 fallback', async () => {
    for (const value of [undefined, 'v1', 'v2', 'V2', ' yes ']) {
      if (value === undefined) vi.stubEnv('UNIFIED_RAG_PIPELINE', undefined as unknown as string);
      else vi.stubEnv('UNIFIED_RAG_PIPELINE', value);
      const response = await ask({ message: QUESTION });
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      await response.text();
    }
    expect(mocks.runRagTurn).toHaveBeenCalledTimes(5);
  });
});

describe('gates (criterion 9)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    session();
    adminClient();
    mocks.consumeRateLimit.mockResolvedValue(ALLOWED);
    mocks.resolveRetrievalScope.mockResolvedValue({
      allowedAccessLevels: ['all'],
      includeBsb: false,
    });
    turnYielding(answerEvents, outcome());
  });
  afterEach(() => vi.unstubAllEnvs());

  it('400 for a bad body, an unknown field or a legacy conversation id, before auth', async () => {
    for (const body of [
      { message: '' },
      { message: QUESTION, extra: true },
      { message: QUESTION, conversationId: THREAD_ID },
      { message: 'x'.repeat(2001) },
    ]) {
      expect((await ask(body)).status).toBe(400);
    }
    expect(mocks.getAuthedSupabase).not.toHaveBeenCalled();
  });

  it('answers a pre-unified conversation id with the fixed read-only code, before auth', async () => {
    const response = await ask({ message: QUESTION, conversationId: THREAD_ID });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'This conversation is read-only. Continue in a new chat.',
      code: 'legacy_conversation_read_only',
    });
    expect(mocks.getAuthedSupabase).not.toHaveBeenCalled();
    // Other invalid bodies keep the generic error, without the code.
    const bad = await ask({ message: '' });
    expect(await bad.json()).toEqual({ error: 'Invalid chat request' });
  });

  it('accepts the legacy fields the PR5 client sends with a thread id, and ignores them', async () => {
    const frames = await events(
      await ask({
        message: QUESTION,
        threadId: THREAD_ID,
        conversationId: '90000000-0000-4000-8000-0000000000aa',
        context: 'knowledge',
        scopeHint: null,
        periodKey: '2026-11',
        monthsBack: 3,
      })
    );
    expect(frames[0]).toMatchObject({ type: 'meta', threadId: THREAD_ID });
    expect(frames.at(-1)).toMatchObject({ type: 'done', threadId: THREAD_ID, usesBsb: false });
    expect(mocks.runRagTurn).toHaveBeenCalledTimes(1);
  });

  it('401 without a session', async () => {
    mocks.getAuthedSupabase.mockResolvedValue({ user: null, role: null, error: 'Unauthorized' });
    expect((await ask({ message: QUESTION })).status).toBe(401);
    expect(mocks.consumeRateLimit).not.toHaveBeenCalled();
  });

  it('403 for a role the chat release gate excludes', async () => {
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'true');
    expect((await ask({ message: QUESTION })).status).toBe(403);
    expect(mocks.consumeRateLimit).not.toHaveBeenCalled();
  });

  it('404 for a foreign thread before the key check and the rate limits', async () => {
    session('admin', { unified_ai_threads: { data: null, error: null } });
    vi.stubEnv('OPENAI_API_KEY', '');
    mocks.consumeRateLimit.mockResolvedValue(DENIED);
    const response = await ask({ message: QUESTION, threadId: THREAD_ID });
    expect(response.status).toBe(404);
    expect(mocks.consumeRateLimit).not.toHaveBeenCalled();
    expect(mocks.runRagTurn).not.toHaveBeenCalled();
  });

  it('404 when the ownership lookup itself fails, before the limits, generation or any write', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { built, rpcCalls } = session('admin', {
      unified_ai_threads: { data: threadRow, error: { code: 'XX000', message: LEAK_MARKER } },
    });
    mocks.consumeRateLimit.mockResolvedValue(DENIED);
    const response = await ask({ message: QUESTION, threadId: THREAD_ID });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Conversation not found' });
    expect(mocks.consumeRateLimit).not.toHaveBeenCalled();
    expect(mocks.runRagTurn).not.toHaveBeenCalled();
    expect(mocks.admin.from).not.toHaveBeenCalled();
    expect(mocks.admin.rpc).not.toHaveBeenCalled();
    expect(rpcCalls).toEqual([]);
    // Only the lookup touched the database: no thread or turn was written.
    expect(Object.keys(built)).toEqual(['unified_ai_threads']);
    expect(
      built.unified_ai_threads?.every((builder) => builder.insert.mock.calls.length === 0)
    ).toBe(true);
    // The database error is logged by code only.
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(LEAK_MARKER);
    errorSpy.mockRestore();
  });

  it('503 without an API key, before the rate limits', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    mocks.consumeRateLimit.mockResolvedValue(DENIED);
    expect((await ask({ message: QUESTION, threadId: THREAD_ID })).status).toBe(503);
    expect(mocks.consumeRateLimit).not.toHaveBeenCalled();
  });

  it('429 from the hourly or the daily limit, before a thread is created', async () => {
    const { built } = session();
    mocks.consumeRateLimit.mockResolvedValueOnce(DENIED);
    expect((await ask({ message: QUESTION })).status).toBe(429);
    mocks.consumeRateLimit.mockResolvedValueOnce(ALLOWED).mockResolvedValueOnce(DENIED);
    expect((await ask({ message: QUESTION })).status).toBe(429);
    const policies = mocks.consumeRateLimit.mock.calls.map(([policy]) => policy.scope);
    expect(policies).toEqual(['unified_chat', 'unified_chat', 'unified_chat_daily']);
    expect(mocks.consumeRateLimit.mock.calls.every(([, subject]) => subject === USER_ID)).toBe(
      true
    );
    expect(built.unified_ai_threads ?? []).toHaveLength(0);
    expect(mocks.runRagTurn).not.toHaveBeenCalled();
  });
});

describe('turn stream', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.clearAllMocks();
    recorded.length = 0;
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    vi.stubEnv('LANGWATCH_CAPTURE_CONTENT', '');
    mocks.consumeRateLimit.mockResolvedValue(ALLOWED);
    mocks.resolveRetrievalScope.mockResolvedValue({
      allowedAccessLevels: ['all'],
      includeBsb: false,
    });
    turnYielding(answerEvents, outcome());
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('frames meta first and done last, and persists turn and answer in one service-role RPC for the verified user', async () => {
    const { built } = session();
    adminClient();
    const response = await ask({ message: QUESTION });
    expect(response.headers.get('server-timing')).toContain('unified_gates');
    const frames = await events(response);
    expect(frames.map((frame) => frame.type)).toEqual([
      'meta',
      'status',
      'sources',
      'delta',
      'citations-final',
      'done',
    ]);
    const meta = frames[0] as { threadId: string; turnId: string };
    expect(meta.threadId).toBe(THREAD_ID);
    expect(frames.at(-1)).toEqual({
      type: 'done',
      threadId: THREAD_ID,
      turnId: meta.turnId,
      usesBsb: false,
    });

    // B1/R2-1: no direct turn insert; one service-role call for the verified user, none from the
    // caller's session.
    expect(
      (built.unified_ai_turns ?? []).flatMap((builder) => builder.calls).map(([method]) => method)
    ).not.toContain('insert');
    expect(mocks.admin.rpc.mock.calls.map(([name]) => name)).not.toContain(
      'persist_unified_turn_answer'
    );
    expect(lastSession.callerRpcCalls).not.toContain('persist_unified_turn');
    expect(persistCalls()).toEqual([
      {
        p_user_id: USER_ID,
        p_turn_id: meta.turnId,
        p_thread_id: THREAD_ID,
        p_question: QUESTION,
        p_context_used: 'knowledge',
        p_performance_message_id: null,
        p_intent: 'lookup',
        p_status: 'complete',
        p_answer: ANSWER,
        p_citations: [{ n: 1, kind: 'knowledge', sourceId: KNOWLEDGE_ID, chunkIndex: 0 }],
        p_model: 'fictional-model-1',
        p_prompt_tokens: 120,
        p_completion_tokens: 30,
        p_bsb_refs: [],
        p_knowledge_access: 'all',
        p_turn_state: ANSWER_STATE,
      },
    ]);
    expect(persistNames()).toEqual(['persist_unified_turn_v2']);
    // A new thread was created through the caller's client.
    const threadInsert = built.unified_ai_threads
      ?.flatMap((builder) => builder.calls)
      .find(([method]) => method === 'insert');
    expect(threadInsert?.[1][0]).toMatchObject({ user_id: USER_ID });
  });

  it('records BSB refs and the combined context when notes were used', async () => {
    session();
    adminClient();
    mocks.resolveRetrievalScope.mockResolvedValue({
      allowedAccessLevels: ['all', 'admin'],
      includeBsb: true,
    });
    const refs = [{ sourceId: NOTE_ID, version: '2026-11-24T02:01:16.986Z', revision: 3 }];
    turnYielding(answerEvents, outcome({ bsbRefs: refs }));
    const frames = await events(await ask({ message: QUESTION }));
    expect(frames.at(-1)).toMatchObject({ type: 'done', usesBsb: true });
    expect(persistCalls()[0]?.p_context_used).toBe('combined');
    expect(persistCalls()[0]?.p_bsb_refs).toEqual(refs);
  });

  it.each([
    [true, 'combined'],
    [false, 'bsb'],
  ] as const)(
    'PR4 r1 S3: a notes-only answer whose planner read document input (%s) is stored as %s',
    async (documentInput, expected) => {
      session();
      adminClient();
      mocks.resolveRetrievalScope.mockResolvedValue({
        allowedAccessLevels: ['all', 'admin'],
        includeBsb: true,
      });
      const refs = [{ sourceId: NOTE_ID, version: '2026-11-24T02:01:16.986Z', revision: 3 }];
      turnYielding(answerEvents, outcome({ bsbRefs: refs, sources: [], documentInput }));
      await (await ask({ message: QUESTION })).text();
      expect(persistCalls()[0]?.p_context_used).toBe(expected);
    }
  );

  it('replays earlier questions and carries the last v2 turn sources, never its answer', async () => {
    session('admin', {
      unified_ai_turns: {
        data: [
          {
            id: PRIOR_TURN,
            question: 'Second fictional question?',
            status: 'complete',
            answer_version: 2,
            uses_bsb: false,
          },
          {
            id: '80000000-0000-4000-8000-000000000008',
            question: 'First fictional question?',
            status: 'complete',
            answer_version: 1,
            uses_bsb: false,
          },
        ],
        error: null,
      },
    });
    const adminBuilt = adminClient(
      {
        read_unified_turn_state_v2: {
          data: [
            {
              turn_id: PRIOR_TURN,
              redacted: false,
              citations: [{ n: 1, kind: 'knowledge', sourceId: KNOWLEDGE_ID, chunkIndex: 2 }],
              bsb_refs: [],
              knowledge_access: 'all',
              turn_state: ANSWER_STATE,
              answer: 'Earlier fictional answer [1]',
            },
          ],
          error: null,
        },
      },
      // The thread's actual latest turn (service role, id only): the prior turn itself.
      { unified_ai_turns: { data: [{ id: PRIOR_TURN }], error: null } }
    );
    await (await ask({ message: QUESTION, threadId: THREAD_ID })).text();
    const input = mocks.runRagTurn.mock.calls[0]?.[1] as {
      history: Array<string>;
      conversation: { cited: Array<string>; metrics: { stateMissing: number } };
    };
    expect(input.history).toEqual(['First fictional question?', 'Second fictional question?']);
    expect(input.conversation.cited).toEqual([KNOWLEDGE_ID]);
    // The v1 turn has no state.
    expect(input.conversation.metrics.stateMissing).toBe(1);
    // C5: a knowledge-only answer is carried only as a replay candidate for the planner; the
    // questions, history and carry never hold answer text.
    const { replay, ...rest } = input.conversation;
    expect(replay).toEqual([
      {
        turn: 1,
        text: 'Earlier fictional answer [1]',
        cited: ['30000000-0000-4000-8000-000000000003'],
        notes: [],
        usesDocuments: true,
        knowledgeAccess: 'all',
      },
    ]);
    expect(JSON.stringify({ ...input, conversation: rest })).not.toContain(
      'Earlier fictional answer'
    );
    // One state read, for the verified user, of the v2 turn only.
    expect(rpcCall('read_unified_turn_state_v2')).toEqual({
      p_user_id: USER_ID,
      p_turn_ids: [PRIOR_TURN],
    });
    expect(rpcCall('read_unified_turn_answers_v2')).toBeUndefined();
    // Rule 1: the latest-turn read is id only, on this user's thread.
    const latest = (adminBuilt.unified_ai_turns ?? []).flatMap((builder) => builder.calls);
    expect(latest).toContainEqual(['select', ['id']]);
    expect(latest).toContainEqual(['eq', ['thread_id', THREAD_ID]]);
    expect(latest).toContainEqual(['eq', ['user_id', USER_ID]]);
  });

  it("carries nothing when the thread's latest turn is hidden from the caller (rule 1)", async () => {
    session('employee', {
      unified_ai_turns: {
        data: [
          {
            id: PRIOR_TURN,
            question: 'Second fictional question?',
            status: 'complete',
            answer_version: 2,
            uses_bsb: false,
          },
        ],
        error: null,
      },
    });
    adminClient(
      {
        read_unified_turn_state_v2: {
          data: [
            {
              turn_id: PRIOR_TURN,
              redacted: false,
              citations: [{ n: 1, kind: 'knowledge', sourceId: KNOWLEDGE_ID, chunkIndex: 2 }],
              bsb_refs: [],
              knowledge_access: 'all',
              turn_state: ANSWER_STATE,
              answer: null,
            },
          ],
          error: null,
        },
      },
      // A meeting-note turn written after it, hidden by RLS from the demoted caller.
      { unified_ai_turns: { data: [{ id: '80000000-0000-4000-8000-0000000000ff' }], error: null } }
    );
    await (await ask({ message: QUESTION, threadId: THREAD_ID })).text();
    const input = mocks.runRagTurn.mock.calls[0]?.[1] as {
      history: Array<string>;
      conversation: { cited: Array<string>; metrics: { dropped: Record<string, number> } };
    };
    expect(input.history).toEqual(['Second fictional question?']);
    expect(input.conversation.cited).toEqual([]);
    expect(input.conversation.metrics.dropped).toMatchObject({ latest_hidden: 1 });
  });

  it('does not read a BSB turn when the caller fails the BSB gate', async () => {
    session('admin', {
      unified_ai_turns: {
        data: [
          {
            id: PRIOR_TURN,
            question: 'Earlier?',
            status: 'complete',
            answer_version: 2,
            uses_bsb: true,
          },
        ],
        error: null,
      },
    });
    adminClient();
    await (await ask({ message: QUESTION, threadId: THREAD_ID })).text();
    // Skipped entirely: no state read, no question, no carry.
    expect(rpcCall('read_unified_turn_state_v2')).toBeUndefined();
    const input = mocks.runRagTurn.mock.calls[0]?.[1] as {
      history: Array<string>;
      conversation: { cited: Array<string> };
    };
    expect(input.conversation.cited).toEqual([]);
    expect(input.history).toEqual([]);
  });

  it('degrades to questions only when the state read fails, and still answers', async () => {
    session('admin', {
      unified_ai_turns: {
        data: [
          {
            id: PRIOR_TURN,
            question: 'Earlier fictional question?',
            status: 'complete',
            answer_version: 2,
            uses_bsb: false,
          },
        ],
        error: null,
      },
    });
    adminClient({
      read_unified_turn_state_v2: { data: null, error: { code: 'XX000', message: LEAK_MARKER } },
    });
    const frames = await events(await ask({ message: QUESTION, threadId: THREAD_ID }));
    expect(frames.at(-1)?.type).toBe('done');
    const input = mocks.runRagTurn.mock.calls[0]?.[1] as {
      history: Array<string>;
      conversation: { cited: Array<string>; list: unknown; metrics: { stateReadFailed: boolean } };
    };
    expect(input.history).toEqual(['Earlier fictional question?']);
    expect(input.conversation.cited).toEqual([]);
    expect(input.conversation.list).toBeNull();
    expect(input.conversation.metrics.stateReadFailed).toBe(true);
    expect(JSON.stringify(errorSpy.mock.calls)).toContain('XX000');
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(LEAK_MARKER);
  });

  it('§13: reads state through v1 when v2 is not deployed yet (PGRST202), knowledge-only', async () => {
    session('admin', {
      unified_ai_turns: {
        data: [
          {
            id: PRIOR_TURN,
            question: 'Earlier fictional question?',
            status: 'complete',
            answer_version: 2,
            uses_bsb: false,
          },
        ],
        error: null,
      },
    });
    adminClient(
      {
        read_unified_turn_state_v2: { data: null, error: { code: 'PGRST202', message: 'nf' } },
        read_unified_turn_state: {
          data: [
            {
              turn_id: PRIOR_TURN,
              redacted: false,
              citations: [{ n: 1, kind: 'knowledge', sourceId: KNOWLEDGE_ID, chunkIndex: 2 }],
              bsb_refs: [],
              knowledge_access: 'all',
              turn_state: ANSWER_STATE,
              answer: 'Earlier fictional answer [1]',
            },
          ],
          error: null,
        },
      },
      { unified_ai_turns: { data: [{ id: PRIOR_TURN }], error: null } }
    );
    await (await ask({ message: QUESTION, threadId: THREAD_ID })).text();
    const input = mocks.runRagTurn.mock.calls[0]?.[1] as {
      conversation: {
        cited: Array<string>;
        replay: Array<unknown>;
        metrics: { stateReadFailed: boolean };
      };
    };
    expect(rpcCall('read_unified_turn_state_v2')).toBeDefined();
    expect(rpcCall('read_unified_turn_state')).toEqual({
      p_user_id: USER_ID,
      p_turn_ids: [PRIOR_TURN],
    });
    expect(input.conversation.metrics.stateReadFailed).toBe(false);
    expect(input.conversation.cited).toEqual([KNOWLEDGE_ID]);
    expect(input.conversation.replay).toHaveLength(1);
  });

  it('§13: another state-read error does not fall back to v1 (questions only)', async () => {
    session('admin', {
      unified_ai_turns: {
        data: [
          {
            id: PRIOR_TURN,
            question: 'Earlier fictional question?',
            status: 'complete',
            answer_version: 2,
            uses_bsb: false,
          },
        ],
        error: null,
      },
    });
    adminClient({
      read_unified_turn_state_v2: { data: null, error: { code: 'XX000', message: 'boom' } },
      read_unified_turn_state: { data: [], error: null },
    });
    await (await ask({ message: QUESTION, threadId: THREAD_ID })).text();
    expect(rpcCall('read_unified_turn_state')).toBeUndefined();
  });

  it('falls back to the old persist without state when v2 is not deployed (C4, PGRST202)', async () => {
    session(
      'admin',
      {},
      { persist_unified_turn_v2: { data: null, error: { code: 'PGRST202', message: 'nope' } } }
    );
    adminClient();
    const frames = await events(await ask({ message: QUESTION }));
    expect(frames.at(-1)?.type).toBe('done');
    expect(persistNames()).toEqual(['persist_unified_turn_v2', 'persist_unified_turn']);
    const [v2, old] = persistCalls();
    expect(v2?.p_turn_state).toEqual(ANSWER_STATE);
    expect(old).not.toHaveProperty('p_turn_state');
    const { p_turn_state: _state, ...rest } = v2 ?? {};
    expect(old).toEqual(rest);
    expect(recorded).toContainEqual({
      span: 'unified-rag-turn',
      method: 'setAttribute',
      args: ['rag.state_stored', false],
    });
  });

  it('never falls back once a v2 attempt may have committed (lost response, then PGRST202)', async () => {
    session(
      'admin',
      {},
      {
        persist_unified_turn_v2: [
          { data: null, error: new TypeError('fetch failed') },
          { data: null, error: { code: 'PGRST202', message: 'nope' } },
        ],
      }
    );
    adminClient();
    const frames = await events(await ask({ message: QUESTION }));
    expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'internal' });
    expect(persistNames()).toEqual(['persist_unified_turn_v2', 'persist_unified_turn_v2']);
  });

  it('reports state_stored only when the database kept the answer (purged → false)', async () => {
    session(
      'admin',
      {},
      {
        persist_unified_turn_v2: {
          data: [{ stored: false, purge_reason: 'note_ineligible', replayed: false }],
          error: null,
        },
      }
    );
    adminClient();
    await (await ask({ message: QUESTION })).text();
    expect(persistCalls()[0]?.p_turn_state).toEqual(ANSWER_STATE);
    expect(recorded).toContainEqual({
      span: 'unified-rag-turn',
      method: 'setAttribute',
      args: ['rag.state_stored', false],
    });
    const audit = mocks.logActivity.mock.calls[0]?.[1] as { metadata: Record<string, unknown> };
    expect(audit.metadata.state_stored).toBe(false);
    expect(audit.metadata.stored).toBe(false);
  });

  it('reports state_stored when the answer and its state were kept', async () => {
    session();
    adminClient();
    await (await ask({ message: QUESTION })).text();
    const audit = mocks.logActivity.mock.calls[0]?.[1] as { metadata: Record<string, unknown> };
    expect(audit.metadata.state_stored).toBe(true);
  });

  it('does not fall back on any other persist error', async () => {
    session(
      'admin',
      {},
      { persist_unified_turn_v2: { data: null, error: { code: '22023', message: LEAK_MARKER } } }
    );
    adminClient();
    const frames = await events(await ask({ message: QUESTION }));
    expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'internal' });
    expect(persistNames()).toEqual(['persist_unified_turn_v2']);
  });

  it('stores no state with a turn that did not complete', async () => {
    session();
    adminClient();
    turnYielding(
      [{ type: 'delta', text: 'Partial' }],
      outcome({ status: 'error', text: '', citations: [], valid: [] })
    );
    await (await ask({ message: QUESTION })).text();
    expect(persistCalls()[0]?.p_status).toBe('error');
    expect(persistCalls()[0]?.p_turn_state).toBeNull();
  });

  it('spends the BSB chat limit through the RPC and fails closed on an error', async () => {
    session();
    adminClient({
      consume_bsb_chat_limit: { data: null, error: { code: 'XX000', message: LEAK_MARKER } },
    });
    await (await ask({ message: QUESTION })).text();
    const deps = mocks.runRagTurn.mock.calls[0]?.[0] as { consumeBsbLimit: () => Promise<boolean> };
    await expect(deps.consumeBsbLimit()).resolves.toBe(false);
    expect(rpcCall('consume_bsb_chat_limit')).toEqual({ p_user_id: USER_ID });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(LEAK_MARKER);
  });

  it('keeps meeting notes out of the turn for a super admin when the BSB kill switch is on', async () => {
    // The real scope resolver: the switch is read inside it, the one place BSB access is decided.
    const actual = await vi.importActual<typeof import('@/lib/ai/rag/scope')>('@/lib/ai/rag/scope');
    mocks.resolveRetrievalScope.mockImplementation(actual.resolveRetrievalScope);
    vi.stubEnv('AI_BSB_GENERATION_DISABLED', 'true');
    session('super_admin');
    adminClient();
    await (await ask({ message: QUESTION })).text();
    const deps = mocks.runRagTurn.mock.calls[0]?.[0] as {
      scope: { includeBsb: boolean; allowedAccessLevels: ReadonlyArray<string> };
    };
    expect(deps.scope.includeBsb).toBe(false);
    expect(deps.scope.allowedAccessLevels).toEqual(['all', 'admin']);
  });

  it('persists an aborted turn as aborted, passes the request signal, and sends no done', async () => {
    session();
    adminClient();
    const controller = new AbortController();
    mocks.runRagTurn.mockImplementation(async function* (_deps, input: { signal: AbortSignal }) {
      yield { type: 'delta', text: 'Partial' } as StreamEvent;
      controller.abort();
      expect(input.signal.aborted).toBe(true);
      return outcome({ status: 'aborted', text: 'Partial', citations: [], valid: [] });
    });
    const response = await ask({ message: QUESTION }, controller.signal);
    await response.text().catch(() => '');
    await vi.waitFor(() => expect(persistCalls()).toHaveLength(1));
    expect(persistCalls()[0]?.p_status).toBe('aborted');
  });

  it('sanitizes a thrown error: fixed frame, no upstream text in logs, spans or audit', async () => {
    session();
    adminClient();
    mocks.runRagTurn.mockImplementation(async function* () {
      yield { type: 'status', phase: 'searching', label: 'Searching…' } as StreamEvent;
      throw new Error(`${LEAK_MARKER} ${QUESTION}`);
    });
    const frames = await events(await ask({ message: QUESTION }));
    expect(frames.at(-1)).toEqual({
      type: 'error',
      code: 'internal',
      message: 'Something went wrong while answering. Please try again.',
    });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(LEAK_MARKER);
    expect(spanStrings()).not.toContain(LEAK_MARKER);
    expect(JSON.stringify(mocks.logActivity.mock.calls)).not.toContain(LEAK_MARKER);
  });

  it('logs only the code on a persistence error, never retries it, deletes nothing', async () => {
    const { built } = session(
      'admin',
      {},
      {
        persist_unified_turn_v2: {
          data: null,
          error: {
            code: '22023',
            message: LEAK_MARKER,
            details: `Failing row contains (${ANSWER})`,
            hint: LEAK_MARKER,
          },
        },
      }
    );
    const adminBuilt = adminClient();
    const frames = await events(await ask({ message: QUESTION }));
    expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'internal' });
    expect(frames.some((frame) => frame.type === 'done')).toBe(false);
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain('22023');
    expect(logged).not.toContain(LEAK_MARKER);
    expect(logged).not.toContain(ANSWER);
    // B1: the transaction rolled back both rows; there is nothing to clean up and no retry.
    expect(persistCalls()).toHaveLength(1);
    expect(adminBuilt.unified_ai_turns).toBeUndefined();
    const callerTurnWrites = (built.unified_ai_turns ?? [])
      .flatMap((builder) => builder.calls)
      .filter(([method]) => method === 'delete' || method === 'insert');
    expect(callerTurnWrites).toEqual([]);
  });

  it('retries a lost response with the same turn id and accepts the replayed result (B1)', async () => {
    session(
      'admin',
      {},
      {
        persist_unified_turn_v2: [
          { data: null, error: new TypeError('fetch failed') },
          { data: [{ stored: true, purge_reason: null, replayed: true }], error: null },
        ],
      }
    );
    adminClient();
    const frames = await events(await ask({ message: QUESTION }));
    expect(frames.at(-1)?.type).toBe('done');
    const calls = persistCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(recorded).toContainEqual({
      span: 'unified-rag-turn',
      method: 'setAttribute',
      args: ['rag.persist_replayed', true],
    });
  });

  it('stamps the knowledge access level the turn retrieved, with no lookup after generation (R2-5)', async () => {
    session();
    const adminBuilt = adminClient(
      {},
      // A reclassification after retrieval must not change the stamp.
      { knowledge_sources: { data: [{ id: KNOWLEDGE_ID, access_level: 'all' }], error: null } }
    );
    mocks.resolveRetrievalScope.mockResolvedValue({
      allowedAccessLevels: ['all', 'admin'],
      includeBsb: false,
    });
    turnYielding(answerEvents, outcome({ knowledgeAccess: 'admin' }));
    await (await ask({ message: QUESTION })).text();
    expect(persistCalls()[0]?.p_knowledge_access).toBe('admin');
    expect(adminBuilt.knowledge_sources).toBeUndefined();

    session();
    adminClient();
    turnYielding(answerEvents, outcome({ knowledgeAccess: 'all' }));
    await (await ask({ message: QUESTION })).text();
    expect(persistCalls()[0]?.p_knowledge_access).toBe('all');
  });

  it('never sends meeting-note refs for a caller outside the BSB gate (R2-1)', async () => {
    session();
    adminClient();
    mocks.resolveRetrievalScope.mockResolvedValue({
      allowedAccessLevels: ['all', 'admin'],
      includeBsb: false,
    });
    turnYielding(
      answerEvents,
      outcome({
        bsbRefs: [{ sourceId: NOTE_ID, version: '2026-01-01T00:00:00.000Z', revision: 1 }],
      })
    );
    const frames = await events(await ask({ message: QUESTION }));
    expect(persistCalls()).toEqual([]);
    expect(frames.some((frame) => frame.type === 'done')).toBe(false);
    expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'internal' });
  });

  it('stores a finished answer as aborted when the client left before the write (S)', async () => {
    session();
    adminClient();
    const controller = new AbortController();
    mocks.runRagTurn.mockImplementation(async function* () {
      for (const event of answerEvents) yield event;
      // The client leaves after the last frame, before the turn returns.
      controller.abort();
      return outcome();
    });
    const response = await ask({ message: QUESTION }, controller.signal);
    await response.text().catch(() => '');
    await vi.waitFor(() => expect(persistCalls()).toHaveLength(1));
    expect(persistCalls()[0]?.p_status).toBe('aborted');
  });

  it('stops at the request deadline, persists as aborted and ends with a timeout frame (S2)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      session();
      adminClient();
      mocks.runRagTurn.mockImplementation(async function* (_deps, input: { signal: AbortSignal }) {
        yield { type: 'delta', text: 'Partial' } as StreamEvent;
        await new Promise<void>((resolve) =>
          input.signal.addEventListener('abort', () => resolve(), { once: true })
        );
        yield streamErrorEvent('aborted');
        return outcome({ status: 'aborted', text: '', citations: [], valid: [] });
      });
      const response = await ask({ message: QUESTION });
      const body = events(response);
      await vi.advanceTimersByTimeAsync(TURN_DEADLINE_MS);
      const frames = await body;
      expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'timeout' });
      expect(frames.filter((frame) => frame.type === 'error')).toHaveLength(1);
      expect(persistCalls()[0]?.p_status).toBe('aborted');
      const audit = mocks.logActivity.mock.calls[0]?.[1] as { metadata: Record<string, unknown> };
      expect(audit.metadata.timed_out).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts limiter failures on the span and still answers (S5)', async () => {
    session();
    adminClient();
    mocks.consumeRateLimit.mockResolvedValue({ ...ALLOWED, failedOpen: true });
    const frames = await events(await ask({ message: QUESTION }));
    expect(frames.at(-1)?.type).toBe('done');
    expect(recorded).toContainEqual({
      span: 'unified-rag-turn',
      method: 'setAttribute',
      args: ['rag.rate_limit_failed_open', 2],
    });
  });

  it('keeps spans and the audit row to metadata (criterion 12)', async () => {
    session();
    adminClient();
    await (await ask({ message: QUESTION })).text();
    const spans = spanStrings();
    for (const text of [QUESTION, ANSWER, 'Fictional travel policy', 'Trains are second class.']) {
      expect(spans).not.toContain(text);
    }
    expect(recorded.some((entry) => entry.args[0] === 'rag.intent')).toBe(true);
    const audit = mocks.logActivity.mock.calls[0]?.[1] as { action: string; metadata: unknown };
    expect(audit.action).toBe('unified_ai_query');
    const metadata = JSON.stringify(audit.metadata);
    for (const text of [QUESTION, ANSWER, 'Fictional travel policy']) {
      expect(metadata).not.toContain(text);
    }
    expect(audit.metadata).toMatchObject({ intent: 'lookup', status: 'complete', persisted: true });
  });

  it('passes the follow-up planner and the phase timings to the turn; audits the plan as enums', async () => {
    const { fastPlannerCall } = await import('@/lib/ai/rag/generate');
    session();
    adminClient();
    turnYielding(
      [],
      outcome({
        metrics: {
          ...outcome().metrics,
          planSource: 'model',
          planAction: 'answer',
          planConfidence: 'high',
          planRefs: 1,
          replayedAnswers: 1,
          replayedNoteAnswers: 1,
          provenanceNotes: 2,
          provenanceConflict: true,
          referentsDropped: {
            replay_note_gate: 1,
            replay_unreadable: 2,
            missing: 4,
            planner_gate: 2,
          },
        },
      })
    );
    await (await ask({ message: QUESTION })).text();
    const deps = mocks.runRagTurn.mock.calls[0]?.[0] as {
      plannerCall: unknown;
      timing: (operation: 'referents' | 'plan', startedAt: number) => void;
    };
    expect(deps.plannerCall).toBe(fastPlannerCall);
    // PR4 r1 B1: the final pre-planner check judges the caller the route authenticated.
    expect((deps as { callerId?: unknown }).callerId).toBe(USER_ID);
    expect(() => deps.timing('plan', performance.now())).not.toThrow();
    const audit = mocks.logActivity.mock.calls[0]?.[1] as { metadata: Record<string, unknown> };
    expect(audit.metadata).toMatchObject({
      plan_source: 'model',
      plan_action: 'answer',
      replayed_answers: 1,
      // §13: counts only.
      replayed_note_answers: 1,
      replay_gate_failures: 3,
      planner_gate_drops: 2,
      provenance_notes: 2,
      provenance_conflict: true,
    });
  });
});

describe('performance turns (D10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    mocks.consumeRateLimit.mockResolvedValue(ALLOWED);
    mocks.resolveRetrievalScope.mockResolvedValue({
      allowedAccessLevels: ['all'],
      includeBsb: false,
    });
    turnYielding(
      [],
      outcome({
        intent: 'performance',
        status: 'delegated',
        text: '',
        sources: [],
        citations: [],
        valid: [],
      })
    );
    mocks.checkInsightRateLimit.mockResolvedValue({ allowed: true });
    mocks.getConversation.mockResolvedValue(null);
    mocks.softDeleteConversation.mockResolvedValue(undefined);
    // Like the library: a turn without a conversation acquires one through the caller's hook.
    mocks.prepareInsightTurn.mockImplementation(
      async (input: {
        existing: unknown;
        acquireConversation?: (
          create: () => Promise<unknown>
        ) => Promise<{ conversation: { id: string } }>;
      }) => {
        const created = { id: INSIGHT_CONVERSATION, periodKey: '2026-11', monthsBack: 3 };
        const conversation =
          input.existing ??
          (input.acquireConversation
            ? (await input.acquireConversation(async () => created)).conversation
            : created);
        return { ok: true, conversation, contextMs: 1, persistMs: 1, params: { fictional: true } };
      }
    );
    mocks.createInsightAnswerStream.mockImplementation(
      (params: { onSettled: (result: unknown) => Promise<void> }) =>
        new ReadableStream<Uint8Array>({
          async start(controller) {
            const encode = (payload: unknown) =>
              new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
            controller.enqueue(
              encode({ type: 'conversation', conversationId: INSIGHT_CONVERSATION })
            );
            controller.enqueue(encode({ type: 'content', text: 'Team A reflected on ' }));
            controller.enqueue(encode({ type: 'content', text: 'onboarding.' }));
            controller.enqueue(encode({ type: 'done', messageId: INSIGHT_MESSAGE }));
            await params.onSettled({
              messageId: INSIGHT_MESSAGE,
              outcome: 'complete',
              persistFailed: false,
              usage: { inputTokens: 50, outputTokens: 10 },
            });
            controller.close();
          },
        })
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  it('streams the insight answer and stores only a pointer in the unified turn', async () => {
    const { built } = session();
    adminClient();
    const frames = await events(await ask({ message: 'How did the fictional team reflect?' }));
    const deltas = frames.filter((frame) => frame.type === 'delta').map((frame) => frame.text);
    expect(deltas.join('')).toBe('Team A reflected on onboarding.');
    expect(frames.map((frame) => frame.type)).toContain('citations-final');
    expect(frames.at(-1)?.type).toBe('done');
    expect(persistCalls()[0]).toMatchObject({
      p_context_used: 'performance',
      p_performance_message_id: INSIGHT_MESSAGE,
      p_knowledge_access: 'all',
      p_intent: 'performance',
      p_answer: '',
      p_citations: [],
      p_model: INSIGHT_MODEL,
      p_bsb_refs: [],
    });
    // B3: the new insight conversation is linked only where the pointer is still empty.
    const link = built.unified_ai_threads?.find((builder) =>
      builder.calls.some(([method]) => method === 'update')
    );
    expect(link?.calls.find(([method]) => method === 'update')?.[1][0]).toMatchObject({
      performance_conversation_id: INSIGHT_CONVERSATION,
    });
    expect(link?.calls).toContainEqual(['is', ['performance_conversation_id', null]]);
    expect(mocks.softDeleteConversation).not.toHaveBeenCalled();
  });

  it('stores the level a planner stamped on a delegated turn (review r1 B1)', async () => {
    session();
    adminClient();
    turnYielding(
      [],
      outcome({
        intent: 'performance',
        status: 'delegated',
        text: '',
        sources: [],
        citations: [],
        valid: [],
        knowledgeAccess: 'admin',
      })
    );
    await events(await ask({ message: 'How is the fictional team feeling?' }));
    expect(persistCalls()[0]).toMatchObject({
      p_context_used: 'performance',
      p_knowledge_access: 'admin',
    });
  });

  it('adopts the winner when a concurrent first reflection turn linked first (B3)', async () => {
    session('admin', {
      unified_ai_threads: (calls) =>
        calls.some(([method]) => method === 'update')
          ? { data: [], error: null }
          : calls.some(
                ([method, args]) =>
                  method === 'select' && String(args[0]).startsWith('performance_conversation_id')
              )
            ? {
                data: {
                  performance_conversation_id: WINNER_CONVERSATION,
                  closing_at: null,
                  deleted_at: null,
                },
                error: null,
              }
            : { data: threadRow, error: null },
    });
    adminClient();
    const winner = { id: WINNER_CONVERSATION, periodKey: '2026-11', monthsBack: 3 };
    mocks.getConversation.mockImplementation(async (_client: unknown, id: string) =>
      id === WINNER_CONVERSATION ? winner : null
    );
    const frames = await events(await ask({ message: 'How did the fictional team reflect?' }));
    expect(frames.at(-1)?.type).toBe('done');
    expect(mocks.softDeleteConversation).toHaveBeenCalledWith(
      expect.anything(),
      INSIGHT_CONVERSATION
    );
    const prepared = (await mocks.prepareInsightTurn.mock.results[0]?.value) as {
      conversation: { id: string };
    };
    expect(prepared.conversation.id).toBe(WINNER_CONVERSATION);
  });

  it('soft-deletes its own conversation and stores nothing when the thread is being deleted (R2-4)', async () => {
    const { built } = session('admin', {
      unified_ai_threads: (calls) =>
        calls.some(([method]) => method === 'update')
          ? { data: [], error: null }
          : calls.some(
                ([method, args]) =>
                  method === 'select' && String(args[0]).startsWith('performance_conversation_id')
              )
            ? {
                data: {
                  performance_conversation_id: null,
                  closing_at: '2026-12-12T00:00:00.000Z',
                  deleted_at: null,
                },
                error: null,
              }
            : { data: threadRow, error: null },
    });
    adminClient();
    const frames = await events(await ask({ message: 'How did the fictional team reflect?' }));
    expect(frames.at(-1)).toMatchObject({ type: 'error' });
    expect(frames.some((frame) => frame.type === 'done')).toBe(false);
    expect(mocks.softDeleteConversation).toHaveBeenCalledWith(
      expect.anything(),
      INSIGHT_CONVERSATION
    );
    expect(mocks.createInsightAnswerStream).not.toHaveBeenCalled();
    expect(persistCalls()).toEqual([]);
    // The link refuses a closing or deleted thread.
    const linkCalls = (built.unified_ai_threads ?? [])
      .map((builder) => builder.calls)
      .find((calls) => calls.some(([method]) => method === 'update'));
    expect(linkCalls).toEqual(
      expect.arrayContaining([
        ['is', ['closing_at', null]],
        ['is', ['deleted_at', null]],
      ])
    );
  });

  it('checks for an abort before any reflection work (S3)', async () => {
    session();
    adminClient();
    const controller = new AbortController();
    controller.abort();
    const response = await ask(
      { message: 'How did the fictional team reflect?' },
      controller.signal
    );
    await response.text().catch(() => '');
    await vi.waitFor(() => expect(persistCalls()).toHaveLength(1));
    expect(mocks.checkInsightRateLimit).not.toHaveBeenCalled();
    expect(mocks.prepareInsightTurn).not.toHaveBeenCalled();
    expect(mocks.createInsightAnswerStream).not.toHaveBeenCalled();
    expect(persistCalls()[0]?.p_status).toBe('aborted');
  });

  it('sanitizes a reflection-path error even with trace content capture on (B6)', async () => {
    vi.stubEnv('LANGWATCH_CAPTURE_CONTENT', 'true');
    recorded.length = 0;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      session();
      adminClient();
      mocks.prepareInsightTurn.mockRejectedValue(
        Object.assign(new Error(`${LEAK_MARKER} Team A`), { code: '42501' })
      );
      const frames = await events(await ask({ message: 'How did the fictional team reflect?' }));
      expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'internal' });
      const logged = JSON.stringify(errorSpy.mock.calls);
      expect(logged).toContain('42501');
      expect(logged).not.toContain(LEAK_MARKER);
      const exceptions = recorded.filter((entry) => entry.method === 'recordException');
      expect(exceptions).toHaveLength(1);
      const thrown = exceptions[0]?.args[0] as Error;
      expect(`${thrown.name} ${thrown.message} ${thrown.stack}`).not.toContain(LEAK_MARKER);
      expect(thrown.message).toBe('Error (42501)');
      expect(spanStrings()).not.toContain(LEAK_MARKER);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('answers a non-admin with the fixed out-of-scope reply and never reads reflections', async () => {
    session('employee');
    adminClient();
    const frames = await events(await ask({ message: 'How did the fictional team reflect?' }));
    const text = frames
      .filter((frame) => frame.type === 'delta')
      .map((frame) => frame.text)
      .join('');
    expect(text).toBe(OUT_OF_SCOPE_REPLY);
    expect(mocks.checkInsightRateLimit).not.toHaveBeenCalled();
    expect(mocks.prepareInsightTurn).not.toHaveBeenCalled();
  });

  it('applies the insight rate limit as a rate_limited frame', async () => {
    session();
    adminClient();
    mocks.checkInsightRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 3600 });
    const frames = await events(await ask({ message: 'How did the fictional team reflect?' }));
    expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'rate_limited' });
    expect(mocks.prepareInsightTurn).not.toHaveBeenCalled();
    expect(persistCalls()[0]?.p_status).toBe('error');
  });
});
