import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PR4: the v2 unified chat handler behind UNIFIED_RAG_PIPELINE. The turn library, scope, limits
 * and insight library are mocked; this covers the route's own job: the gate order, the event
 * framing, persistence through the RPC, abort, sanitized errors, metadata-only spans and audit,
 * and the performance delegation (D10). Fixtures are fictional.
 */

const mocks = vi.hoisted(() => ({
  getAuthedSupabase: vi.fn(),
  admin: { rpc: vi.fn(), from: vi.fn() },
  runRagTurn: vi.fn(),
  resolveRetrievalScope: vi.fn(),
  enforceRateLimit: vi.fn(),
  logActivity: vi.fn(),
  checkInsightRateLimit: vi.fn(),
  prepareInsightTurn: vi.fn(),
  createInsightAnswerStream: vi.fn(),
  getConversation: vi.fn(),
  answerKnowledge: vi.fn(),
}));

const recorded = vi.hoisted(
  () => [] as Array<{ span: string; method: string; args: Array<unknown> }>
);

vi.mock('@/app/api/ai/_lib', () => ({
  getAuthedSupabase: mocks.getAuthedSupabase,
  getAdminClient: () => mocks.admin,
  isAiAdmin: (role: string | null) => role === 'admin' || role === 'super_admin',
}));
vi.mock('@/app/api/performance/_lib', () => ({
  isPerformanceAdmin: (role: string | null) => role === 'admin' || role === 'super_admin',
}));
vi.mock('@/app/api/ai/chat/route', () => ({ POST: mocks.answerKnowledge }));
vi.mock('@/app/api/bsb/chat/route', () => ({ POST: vi.fn() }));
vi.mock('@/app/api/performance/insights/chat/route', () => ({ POST: vi.fn() }));
vi.mock('@/lib/ai/rag/turn', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/ai/rag/turn')>()),
  runRagTurn: mocks.runRagTurn,
}));
vi.mock('@/lib/ai/rag/scope', () => ({ resolveRetrievalScope: mocks.resolveRetrievalScope }));
vi.mock('@/lib/api/rate-limit', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api/rate-limit')>()),
  enforceRateLimit: mocks.enforceRateLimit,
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
import { OUT_OF_SCOPE_REPLY } from '@/lib/ai/rag/generate';
import type { StreamEvent } from '@/lib/ai/rag/stream-events';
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

type Result = { data: unknown; error: unknown };
type Builder = Record<string, ReturnType<typeof vi.fn>> & {
  calls: Array<[string, Array<unknown>]>;
};

function query(result: Result): Builder {
  const builder = { calls: [] } as unknown as Builder;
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
  ]) {
    builder[method] = vi.fn((...args: Array<unknown>) => {
      builder.calls.push([method, args]);
      return builder;
    });
  }
  builder.maybeSingle = vi.fn(async () => result);
  builder.single = vi.fn(async () => result);
  // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
  (builder as Record<string, unknown>).then = (
    resolve: (value: Result) => unknown,
    reject: (reason: unknown) => unknown
  ) => Promise.resolve(result).then(resolve, reject);
  return builder;
}

const threadRow = {
  id: THREAD_ID,
  performance_conversation_id: null,
  period_key: null,
  months_back: null,
};

function session(role = 'admin', tables: Record<string, Result> = {}) {
  const results: Record<string, Result> = {
    unified_ai_threads: { data: threadRow, error: null },
    unified_ai_turns: { data: [], error: null },
    ...tables,
  };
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
    supabase: { from },
  });
  return { from, built };
}

function adminClient(rpc: Record<string, Result> = {}) {
  const results: Record<string, Result> = {
    persist_unified_turn_answer: { data: [{ stored: true, purge_reason: null }], error: null },
    read_unified_turn_answers: { data: [], error: null },
    consume_bsb_chat_limit: { data: true, error: null },
    ...rpc,
  };
  const built: Record<string, Array<Builder>> = {};
  mocks.admin.rpc = vi.fn(async (name: string) => results[name] ?? { data: null, error: null });
  mocks.admin.from = vi.fn((table: string) => {
    const builder = query({ data: null, error: null });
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
    metrics: {
      candidates: 4,
      selected: 1,
      bsbDropped: {},
      bsbLimitDenied: false,
      broadened: false,
      scopeOverridden: false,
      mapMissed: 0,
      deadlineHit: false,
    },
    usage: { inputTokens: 120, outputTokens: 30 },
    model: 'fictional-model-1',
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

function spanStrings(): string {
  return JSON.stringify(recorded.map((entry) => entry.args));
}

describe('UNIFIED_RAG_PIPELINE dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    session();
    adminClient();
    mocks.enforceRateLimit.mockResolvedValue(null);
    mocks.resolveRetrievalScope.mockResolvedValue({
      allowedAccessLevels: ['all'],
      includeBsb: false,
    });
    turnYielding(answerEvents, outcome());
    mocks.answerKnowledge.mockResolvedValue(new Response('', { status: 503 }));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to v1: unset or any other value never reaches the v2 handler', async () => {
    session('admin', {
      ai_conversations: { data: { id: KNOWLEDGE_ID }, error: null },
      ai_messages: { data: [], error: null },
    });
    for (const value of [undefined, 'V2', 'v3', ' yes ']) {
      if (value === undefined) vi.stubEnv('UNIFIED_RAG_PIPELINE', undefined as unknown as string);
      else vi.stubEnv('UNIFIED_RAG_PIPELINE', value);
      await ask({ message: QUESTION, context: 'knowledge' });
    }
    expect(mocks.runRagTurn).not.toHaveBeenCalled();
    expect(mocks.answerKnowledge).toHaveBeenCalled();
  });

  it('runs v2 when the flag is v2', async () => {
    vi.stubEnv('UNIFIED_RAG_PIPELINE', 'v2');
    const response = await ask({ message: QUESTION });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    await response.text();
    expect(mocks.runRagTurn).toHaveBeenCalledTimes(1);
    expect(mocks.answerKnowledge).not.toHaveBeenCalled();
  });
});

describe('v2 gates (criterion 9)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('UNIFIED_RAG_PIPELINE', 'v2');
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    session();
    adminClient();
    mocks.enforceRateLimit.mockResolvedValue(null);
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

  it('401 without a session', async () => {
    mocks.getAuthedSupabase.mockResolvedValue({ user: null, role: null, error: 'Unauthorized' });
    expect((await ask({ message: QUESTION })).status).toBe(401);
    expect(mocks.enforceRateLimit).not.toHaveBeenCalled();
  });

  it('403 for a role the chat release gate excludes', async () => {
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'true');
    expect((await ask({ message: QUESTION })).status).toBe(403);
    expect(mocks.enforceRateLimit).not.toHaveBeenCalled();
  });

  it('404 for a foreign thread before the key check and the rate limits', async () => {
    session('admin', { unified_ai_threads: { data: null, error: null } });
    vi.stubEnv('OPENAI_API_KEY', '');
    mocks.enforceRateLimit.mockResolvedValue(new Response(null, { status: 429 }));
    const response = await ask({ message: QUESTION, threadId: THREAD_ID });
    expect(response.status).toBe(404);
    expect(mocks.enforceRateLimit).not.toHaveBeenCalled();
    expect(mocks.runRagTurn).not.toHaveBeenCalled();
  });

  it('503 without an API key, before the rate limits', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    mocks.enforceRateLimit.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await ask({ message: QUESTION, threadId: THREAD_ID })).status).toBe(503);
    expect(mocks.enforceRateLimit).not.toHaveBeenCalled();
  });

  it('429 from the hourly or the daily limit, before a thread is created', async () => {
    const { built } = session();
    mocks.enforceRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await ask({ message: QUESTION })).status).toBe(429);
    mocks.enforceRateLimit
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await ask({ message: QUESTION })).status).toBe(429);
    const policies = mocks.enforceRateLimit.mock.calls.map(([policy]) => policy.scope);
    expect(policies).toEqual(['unified_chat', 'unified_chat', 'unified_chat_daily']);
    expect(mocks.enforceRateLimit.mock.calls.every(([, subject]) => subject === USER_ID)).toBe(
      true
    );
    expect(built.unified_ai_threads ?? []).toHaveLength(0);
    expect(mocks.runRagTurn).not.toHaveBeenCalled();
  });
});

describe('v2 turn stream', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.clearAllMocks();
    recorded.length = 0;
    vi.stubEnv('UNIFIED_RAG_PIPELINE', 'v2');
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    vi.stubEnv('LANGWATCH_CAPTURE_CONTENT', '');
    mocks.enforceRateLimit.mockResolvedValue(null);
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

  it('frames meta first and done last, and persists through the RLS insert and the RPC', async () => {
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
    expect(frames.at(-1)).toEqual({ type: 'done', threadId: THREAD_ID, turnId: meta.turnId });

    const insert = built.unified_ai_turns
      ?.flatMap((builder) => builder.calls)
      .find(([method]) => method === 'insert')?.[1][0] as Record<string, unknown>;
    expect(insert).toEqual({
      id: meta.turnId,
      thread_id: THREAD_ID,
      user_id: USER_ID,
      question: QUESTION,
      context_used: 'knowledge',
      performance_message_id: null,
    });
    expect(rpcCall('persist_unified_turn_answer')).toEqual({
      p_turn_id: meta.turnId,
      p_intent: 'lookup',
      p_status: 'complete',
      p_answer: ANSWER,
      p_citations: [{ n: 1, kind: 'knowledge', sourceId: KNOWLEDGE_ID, chunkIndex: 0 }],
      p_model: 'fictional-model-1',
      p_prompt_tokens: 120,
      p_completion_tokens: 30,
      p_bsb_refs: [],
    });
    // A new thread was created through the caller's client.
    const threadInsert = built.unified_ai_threads
      ?.flatMap((builder) => builder.calls)
      .find(([method]) => method === 'insert');
    expect(threadInsert?.[1][0]).toMatchObject({ user_id: USER_ID });
  });

  it('records BSB refs and the combined context when notes were used', async () => {
    const { built } = session();
    adminClient();
    mocks.resolveRetrievalScope.mockResolvedValue({
      allowedAccessLevels: ['all', 'admin'],
      includeBsb: true,
    });
    const refs = [{ sourceId: NOTE_ID, version: '2026-11-24T02:01:16.986Z', revision: 3 }];
    turnYielding(answerEvents, outcome({ bsbRefs: refs }));
    await (await ask({ message: QUESTION })).text();
    const insert = built.unified_ai_turns
      ?.flatMap((builder) => builder.calls)
      .find(([method]) => method === 'insert')?.[1][0] as Record<string, unknown>;
    expect(insert.context_used).toBe('combined');
    expect(rpcCall('persist_unified_turn_answer')?.p_bsb_refs).toEqual(refs);
  });

  it('replays earlier questions and carries the last v2 turn sources, never its answer', async () => {
    session('admin', {
      unified_ai_turns: {
        data: [
          {
            id: PRIOR_TURN,
            question: 'Second fictional question?',
            answer_version: 2,
            uses_bsb: false,
          },
          {
            id: '80000000-0000-4000-8000-000000000008',
            question: 'First fictional question?',
            answer_version: 1,
            uses_bsb: false,
          },
        ],
        error: null,
      },
    });
    adminClient({
      read_unified_turn_answers: {
        data: [
          {
            turn_id: PRIOR_TURN,
            answer: 'Earlier fictional answer [1]',
            citations: [{ n: 1, kind: 'knowledge', sourceId: KNOWLEDGE_ID, chunkIndex: 2 }],
            model: 'fictional-model-1',
            created_at: '2026-12-12T00:00:00Z',
            redacted: false,
            redaction_reason: null,
            bsb_refs: [],
          },
        ],
        error: null,
      },
    });
    await (await ask({ message: QUESTION, threadId: THREAD_ID })).text();
    const input = mocks.runRagTurn.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(input.history).toEqual(['First fictional question?', 'Second fictional question?']);
    expect(input.carrySourceIds).toEqual([KNOWLEDGE_ID]);
    expect(JSON.stringify(input)).not.toContain('Earlier fictional answer');
    expect(rpcCall('read_unified_turn_answers')).toEqual({ p_turn_ids: [PRIOR_TURN] });
  });

  it('does not read a BSB answer for carry-over when the caller fails the BSB gate', async () => {
    session('admin', {
      unified_ai_turns: {
        data: [{ id: PRIOR_TURN, question: 'Earlier?', answer_version: 2, uses_bsb: true }],
        error: null,
      },
    });
    adminClient();
    await (await ask({ message: QUESTION, threadId: THREAD_ID })).text();
    expect(rpcCall('read_unified_turn_answers')).toBeUndefined();
    expect(
      (mocks.runRagTurn.mock.calls[0]?.[1] as { carrySourceIds: unknown }).carrySourceIds
    ).toEqual([]);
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
    await vi.waitFor(() => expect(rpcCall('persist_unified_turn_answer')).toBeDefined());
    expect(rpcCall('persist_unified_turn_answer')?.p_status).toBe('aborted');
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

  it('logs only the code on a persistence error, removes the turn and sends an error frame', async () => {
    const { built } = session();
    const adminBuilt = adminClient({
      persist_unified_turn_answer: {
        data: null,
        error: {
          code: '22023',
          message: LEAK_MARKER,
          details: `Failing row contains (${ANSWER})`,
          hint: LEAK_MARKER,
        },
      },
    });
    const frames = await events(await ask({ message: QUESTION }));
    expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'internal' });
    expect(frames.some((frame) => frame.type === 'done')).toBe(false);
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain('22023');
    expect(logged).not.toContain(LEAK_MARKER);
    expect(logged).not.toContain(ANSWER);
    const deleted = adminBuilt.unified_ai_turns?.flatMap((builder) => builder.calls) ?? [];
    expect(deleted.some(([method]) => method === 'delete')).toBe(true);
    expect(deleted).toContainEqual(['eq', ['user_id', USER_ID]]);
    expect(built.unified_ai_turns).toBeDefined();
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
});

describe('v2 performance turns (D10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('UNIFIED_RAG_PIPELINE', 'v2');
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    mocks.enforceRateLimit.mockResolvedValue(null);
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
    mocks.prepareInsightTurn.mockResolvedValue({
      ok: true,
      conversation: { id: INSIGHT_CONVERSATION, periodKey: '2026-11', monthsBack: 3 },
      contextMs: 1,
      persistMs: 1,
      params: { fictional: true },
    });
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
    const insert = built.unified_ai_turns
      ?.flatMap((builder) => builder.calls)
      .find(([method]) => method === 'insert')?.[1][0] as Record<string, unknown>;
    expect(insert).toMatchObject({
      context_used: 'performance',
      performance_message_id: INSIGHT_MESSAGE,
    });
    expect(rpcCall('persist_unified_turn_answer')).toMatchObject({
      p_intent: 'performance',
      p_answer: '',
      p_citations: [],
      p_model: INSIGHT_MODEL,
      p_bsb_refs: [],
    });
    // The new insight conversation is linked to the thread.
    const link = built.unified_ai_threads
      ?.flatMap((builder) => builder.calls)
      .find(
        ([method, args]) =>
          method === 'update' && 'performance_conversation_id' in (args[0] as object)
      );
    expect(link?.[1][0]).toMatchObject({ performance_conversation_id: INSIGHT_CONVERSATION });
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
    expect(rpcCall('persist_unified_turn_answer')?.p_status).toBe('error');
  });
});
