import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthedSupabase: vi.fn(),
  answerKnowledge: vi.fn(),
  answerBsb: vi.fn(),
  answerPerformance: vi.fn(),
  rehydrate: vi.fn(),
  getConversation: vi.fn(),
  enforceRateLimit: vi.fn(),
  softDeleteConversation: vi.fn(),
  gateBsbNotes: vi.fn(),
  admin: { from: vi.fn(), rpc: vi.fn() },
  callerRpc: vi.fn(),
}));

vi.mock('@/app/api/ai/_lib', () => ({
  getAuthedSupabase: mocks.getAuthedSupabase,
  getAdminClient: () => mocks.admin,
  isAiAdmin: (role: string) => role === 'admin' || role === 'super_admin',
  getAllowedKnowledgeAccessLevels: (role: string) =>
    role === 'admin' || role === 'super_admin' ? ['all', 'admin'] : ['all'],
}));
vi.mock('@/app/api/performance/_lib', () => ({
  isPerformanceAdmin: (role: string) => role === 'admin' || role === 'super_admin',
}));
vi.mock('@/app/api/ai/chat/route', () => ({ POST: mocks.answerKnowledge }));
vi.mock('@/app/api/bsb/chat/route', () => ({ POST: mocks.answerBsb }));
vi.mock('@/app/api/performance/insights/chat/route', () => ({ POST: mocks.answerPerformance }));
vi.mock('@/lib/ai/unified-bsb', () => ({ rehydrateBsbReference: mocks.rehydrate }));
vi.mock('@/lib/ai/rag/bsb-live', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/ai/rag/bsb-live')>()),
  gateBsbNotes: mocks.gateBsbNotes,
}));
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/api/rate-limit', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api/rate-limit')>()),
  enforceRateLimit: mocks.enforceRateLimit,
}));
vi.mock('@/lib/performance/insights/conversations', () => ({
  getConversation: mocks.getConversation,
  listConversations: vi.fn(async () => ({ conversations: [] })),
  listMessages: vi.fn(async () => []),
  softDeleteConversation: mocks.softDeleteConversation,
}));

import {
  DELETE as deleteThread,
  GET as loadThread,
} from '@/app/api/ai/unified-chat/conversations/[context]/[id]/route';
import { GET as listThreads } from '@/app/api/ai/unified-chat/conversations/route';
import { POST } from '@/app/api/ai/unified-chat/route';
import type { NextRequest } from 'next/server';

const OWNED_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const THREAD_ID = '33333333-3333-4333-8333-333333333333';
const SOURCE_ID = '44444444-4444-4444-8444-444444444444';

type Result = { data: unknown; error: unknown };

/** Chainable stand-in for a PostgREST query that resolves to one canned result. */
function query(result: Result, updateResult: Result = result) {
  const builder: Record<string, unknown> = {};
  let current = result;
  for (const method of [
    'select',
    'eq',
    'is',
    'lt',
    'in',
    'not',
    'or',
    'order',
    'limit',
    'update',
    'abortSignal',
  ]) {
    builder[method] = vi.fn(() => builder);
  }
  // An update resolves to the rows it changed (a compare-and-set reads them).
  builder.update = vi.fn(() => {
    current = updateResult;
    return builder;
  });
  builder.insert = vi.fn(() => builder);
  builder.maybeSingle = vi.fn(async () => current);
  builder.single = vi.fn(async () => current);
  // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
  builder.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(current).then(resolve, reject);
  return builder as Record<string, ReturnType<typeof vi.fn>>;
}

function thread(overrides: Record<string, unknown> = {}) {
  return {
    id: THREAD_ID,
    user_id: 'user-1',
    title: 'Thread',
    created_at: '2026-12-04T00:00:00Z',
    updated_at: null,
    knowledge_conversation_id: OWNED_ID,
    performance_conversation_id: null,
    legacy_knowledge_cutoff_at: null,
    legacy_performance_cutoff_at: null,
    period_key: null,
    months_back: null,
    ...overrides,
  };
}

function session(role = 'admin', results: Record<string, Result> = {}) {
  const tables: Record<string, Result> = {
    ai_conversations: { data: { id: OWNED_ID }, error: null },
    ai_messages: { data: [], error: null },
    unified_ai_threads: { data: thread(), error: null },
    unified_ai_turns: { data: null, error: null },
    performance_insight_conversations: {
      data: { id: OWNED_ID, period_key: '2026-11', months_back: 0 },
      error: null,
    },
    users: { data: { status: 'active' }, error: null },
    ...results,
  };
  const queries: Record<string, Array<ReturnType<typeof query>>> = {};
  const from = vi.fn((table: string) => {
    const built =
      table === 'unified_ai_threads'
        ? query(
            tables[table] as Result,
            tables['unified_ai_threads:update'] ?? { data: [{ id: THREAD_ID }], error: null }
          )
        : query(tables[table] ?? { data: null, error: null });
    queries[table] = [...(queries[table] ?? []), built];
    return built;
  });
  mocks.getAuthedSupabase.mockResolvedValue({
    user: { id: 'user-1', email: 'admin@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' },
    role,
    error: null,
    supabase: { from, rpc: mocks.callerRpc },
  });
  return { from, queries };
}

type Snapshot = { id: string; revision: number; version: string };

/** The service-role client: the v2 read RPC and the final per-answer verdict (R2-3). */
function adminRpc(
  options: {
    rows?: Array<unknown>;
    eligible?: (snapshots: Array<Snapshot>) => boolean;
    verdictError?: unknown;
  } = {}
) {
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
    if (name === 'read_unified_turn_answers_v2') return { data: options.rows ?? [], error: null };
    return { data: null, error: null };
  };
  mocks.admin.rpc = vi.fn((name: string, args: Record<string, unknown>) => {
    const pending = Promise.resolve().then(() => answer(name, args));
    return Object.assign(pending, { abortSignal: vi.fn(() => pending) });
  });
  mocks.admin.from = vi.fn(() => query({ data: [], error: null }));
}

const LEGACY_SNAPSHOT = { sourceId: SOURCE_ID, revision: 3, version: '2026-11-20T00:00:00.000Z' };

function sse(events: unknown[]) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function ask(body: object) {
  return POST(
    new Request('http://localhost/api/ai/unified-chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }) as NextRequest
  );
}

describe('/api/ai/unified-chat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    session();
    mocks.answerKnowledge.mockResolvedValue(
      sse([
        { type: 'sources', sources: [{ id: 1, sourceName: 'Policy' }] },
        { type: 'content', text: 'Policy answer [1]' },
        { type: 'done', conversationId: OWNED_ID },
      ])
    );
    mocks.answerBsb.mockResolvedValue(
      sse([
        { type: 'content', text: 'The approved note states: â€œExact quoteâ€ [1]' },
        {
          type: 'sources',
          sources: [
            {
              id: 1,
              sourceId: SOURCE_ID,
              factId: 'f1',
              sourceName: 'Meeting',
              exactQuote: 'Exact quote',
            },
          ],
        },
        { type: 'done' },
      ])
    );
    mocks.answerPerformance.mockResolvedValue(
      sse([
        { type: 'conversation', conversationId: OWNED_ID },
        { type: 'content', text: 'Reflection trend' },
      ])
    );
  });

  it('rejects an unauthenticated request before consulting any engine', async () => {
    mocks.getAuthedSupabase.mockResolvedValue({ user: null, error: 'Unauthorized' });
    expect((await ask({ message: 'hello', context: 'auto' })).status).toBe(401);
    expect(mocks.answerKnowledge).not.toHaveBeenCalled();
    expect(mocks.answerBsb).not.toHaveBeenCalled();
  });

  it('checks knowledge conversation ownership before forwarding the ID', async () => {
    session('super_admin', { ai_conversations: { data: null, error: null } });
    const response = await ask({
      message: 'hello',
      context: 'knowledge',
      conversationId: OTHER_ID,
    });
    expect(response.status).toBe(404);
    expect(mocks.answerKnowledge).not.toHaveBeenCalled();
  });

  it('combines knowledge and a verbatim BSB quote but stores only the note reference', async () => {
    const { queries } = session();
    const response = await ask({
      message: 'What did the meeting decide?',
      context: 'auto',
      conversationId: OWNED_ID,
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('Policy answer [1]');
    expect(body).toContain('â€œExact quoteâ€ [2]');
    expect(body).toContain(`"id":"${THREAD_ID}","context":"unified"`);
    const sent = await mocks.answerKnowledge.mock.calls[0][0].json();
    expect(JSON.stringify(sent)).not.toContain('Exact quote');
    const saved = queries.unified_ai_turns[0].insert.mock.calls[0][0] as Record<string, unknown>;
    expect(saved).toMatchObject({
      bsb_source_id: SOURCE_ID,
      bsb_fact_id: 'f1',
      bsb_citation_number: 2,
      context_used: 'combined',
    });
    expect(JSON.stringify(saved)).not.toContain('Exact quote');
  });

  it('keeps reflection output inside the protected performance handler', async () => {
    const response = await ask({
      message: 'Analyze 5% reflections',
      context: 'auto',
      periodKey: '2026-11',
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('5% reflections:\\nReflection trend');
    expect(mocks.answerPerformance).toHaveBeenCalledOnce();
    for (const engine of [mocks.answerKnowledge, mocks.answerBsb]) {
      for (const [request] of engine.mock.calls) {
        expect(await (request as Request).text()).not.toContain('Reflection trend');
      }
    }
  });

  it('links a v1 reflection conversation only while the thread is open (R2-4)', async () => {
    const { queries } = session();
    const response = await ask({
      message: 'Analyze trends',
      context: 'performance',
      periodKey: '2026-11',
    });
    expect(response.status).toBe(200);
    const link = (queries.unified_ai_threads ?? []).find(
      (builder) => builder.update.mock.calls.length
    );
    expect(link?.is.mock.calls).toEqual(
      expect.arrayContaining([
        ['performance_conversation_id', null],
        ['closing_at', null],
        ['deleted_at', null],
      ])
    );
    expect(mocks.softDeleteConversation).not.toHaveBeenCalled();
  });

  it('soft-deletes its new Insights conversation when a delete closed the thread first (R2-4)', async () => {
    // The thread was loaded open; DELETE closed it while the reflection answer was generated,
    // so the conditional link changes no row.
    const { queries } = session('admin', {
      'unified_ai_threads:update': { data: [], error: null },
    });
    mocks.softDeleteConversation.mockResolvedValue(undefined);
    const response = await ask({
      message: 'Analyze trends',
      context: 'performance',
      periodKey: '2026-11',
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Unable to link conversation' });
    expect(mocks.answerPerformance).toHaveBeenCalledOnce();
    expect(mocks.softDeleteConversation).toHaveBeenCalledWith(expect.anything(), OWNED_ID);
    expect(queries.unified_ai_turns).toBeUndefined();
  });

  it('asks only the performance handler when that source is chosen', async () => {
    const response = await ask({
      message: 'Analyze trends',
      context: 'performance',
      periodKey: '2026-11',
    });
    expect(response.status).toBe(200);
    expect(mocks.answerPerformance).toHaveBeenCalledOnce();
    expect(mocks.answerKnowledge).not.toHaveBeenCalled();
    expect(mocks.answerBsb).not.toHaveBeenCalled();
  });

  it('never consults BSB for a non-admin auto question', async () => {
    session('employee');
    const response = await ask({
      message: 'What did the meeting decide?',
      context: 'auto',
      conversationId: OWNED_ID,
    });
    expect(response.status).toBe(200);
    expect(mocks.answerKnowledge).toHaveBeenCalledOnce();
    expect(mocks.answerBsb).not.toHaveBeenCalled();
  });

  it('does not reveal a denied BSB source in an auto response', async () => {
    mocks.answerBsb.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Unavailable' }), { status: 404 })
    );
    const response = await ask({
      message: 'What did the meeting decide?',
      context: 'auto',
      conversationId: OWNED_ID,
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('Policy answer [1]');
    expect(body).not.toContain('Unavailable');
    expect(body).not.toContain('Meeting');
  });

  it('defaults to super-admin-only and denies an admin before any engine is called', async () => {
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', undefined);
    session('admin');
    const response = await ask({ message: 'hello', context: 'auto' });
    expect(response.status).toBe(403);
    expect(mocks.answerKnowledge).not.toHaveBeenCalled();
    expect(mocks.answerBsb).not.toHaveBeenCalled();
    expect(mocks.answerPerformance).not.toHaveBeenCalled();
  });
});

describe('GET /api/ai/unified-chat/conversations/unified/[id]', () => {
  const noteTurn = {
    id: 'turn-1',
    question: 'What did the meeting decide?',
    context_used: 'combined',
    created_at: '2026-12-04T01:00:00Z',
    knowledge_answer: 'Policy answer [1]',
    knowledge_sources: [{ id: 1, sourceName: 'Policy', context: 'knowledge' }],
    performance_answer: null,
    bsb_source_id: SOURCE_ID,
    bsb_fact_id: 'f1',
    bsb_citation_number: 2,
  };

  async function load(role = 'super_admin') {
    session(role, { unified_ai_turns: { data: [noteTurn], error: null } });
    const response = await loadThread(new Request(`http://localhost/x/${THREAD_ID}`), {
      params: Promise.resolve({ context: 'unified', id: THREAD_ID }),
    });
    return {
      response,
      body: (await response.json()) as { data: { messages: Array<Record<string, unknown>> } },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    mocks.enforceRateLimit.mockResolvedValue(null);
    adminRpc();
  });

  it('re-shows an approved note only after a live access recheck', async () => {
    mocks.rehydrate.mockResolvedValue({
      text: 'The approved note states: â€œExact quoteâ€',
      source: {
        id: `bsb-${SOURCE_ID}`,
        sourceId: SOURCE_ID,
        sourceName: 'Meeting',
        exactQuote: 'Exact quote',
        context: 'bsb',
      },
      snapshot: LEGACY_SNAPSHOT,
    });
    const { response, body } = await load();
    expect(response.status).toBe(200);
    expect(mocks.rehydrate).toHaveBeenCalledWith(expect.anything(), SOURCE_ID, 'f1');
    const answer = body.data.messages[1];
    expect(answer.content).toContain('Policy answer [1]');
    expect(answer.content).toContain('â€œExact quoteâ€ [2]');
    expect(answer.citations).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 2, context: 'bsb' })])
    );
    expect(answer.redacted).toBeUndefined();
  });

  it('withholds a note whose access or version no longer verifies', async () => {
    mocks.rehydrate.mockResolvedValue(null);
    const { body } = await load();
    const answer = body.data.messages[1];
    expect(JSON.stringify(body)).not.toContain('Exact quote');
    expect(answer.content).toBe('Policy answer [1]');
    expect(answer.redacted).toBe(true);
  });

  it('never rechecks Google for a role that cannot see approved notes', async () => {
    const { body } = await load('employee');
    expect(mocks.rehydrate).not.toHaveBeenCalled();
    expect(body.data.messages[1].redacted).toBe(true);
  });

  it('withholds legacy note excerpts while the BSB kill switch is on (B5)', async () => {
    vi.stubEnv('AI_BSB_GENERATION_DISABLED', 'true');
    mocks.rehydrate.mockResolvedValue({
      text: 'The approved note states: fictional quote',
      source: { id: `bsb-${SOURCE_ID}`, sourceId: SOURCE_ID, sourceName: 'Meeting' },
      snapshot: LEGACY_SNAPSHOT,
    });
    const { body } = await load();
    expect(mocks.rehydrate).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain('fictional quote');
    expect(body.data.messages[1]).toMatchObject({ content: 'Policy answer [1]', redacted: true });
  });

  it('spends the reload budget and rejects a malformed page cursor (S1)', async () => {
    session('super_admin', { unified_ai_turns: { data: [], error: null } });
    const read = (query: string) =>
      loadThread(new Request(`http://localhost/x/${THREAD_ID}${query}`), {
        params: Promise.resolve({ context: 'unified', id: THREAD_ID }),
      });
    expect((await read('?before=not-a-cursor')).status).toBe(400);
    expect((await read('?limit=501')).status).toBe(400);
    expect((await read('?limit=500')).status).toBe(200);
    expect((await read('?limit=10')).status).toBe(200);
    expect(mocks.enforceRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'unified_chat_reload' }),
      'user-1'
    );
    mocks.enforceRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await read('')).status).toBe(429);
  });

  it("answers 404 for a thread that is not the caller's before spending the budget (R2-6)", async () => {
    session('super_admin', { unified_ai_threads: { data: null, error: null } });
    mocks.enforceRateLimit.mockResolvedValue(new Response(null, { status: 429 }));
    const response = await loadThread(new Request(`http://localhost/x/${OTHER_ID}`), {
      params: Promise.resolve({ context: 'unified', id: OTHER_ID }),
    });
    expect(response.status).toBe(404);
    expect(mocks.enforceRateLimit).not.toHaveBeenCalled();
  });

  it('pages turns newest first and returns a cursor for the older page (S1)', async () => {
    const turns = Array.from({ length: 3 }, (_, index) => ({
      ...noteTurn,
      id: `77777777-7777-4777-8777-00000000000${index}`,
      question: `Fictional question ${index}?`,
      bsb_source_id: null,
      bsb_fact_id: null,
      created_at: `2026-12-04T0${3 - index}:00:00Z`,
    }));
    const { queries } = session('super_admin', { unified_ai_turns: { data: turns, error: null } });
    const response = await loadThread(new Request(`http://localhost/x/${THREAD_ID}?limit=2`), {
      params: Promise.resolve({ context: 'unified', id: THREAD_ID }),
    });
    const body = (await response.json()) as {
      data: { messages: Array<{ content: string }>; nextCursor: string | null };
    };
    // Two of the three (newest), shown oldest first.
    expect(
      body.data.messages.map((message) => message.content).filter((c) => c.startsWith('F'))
    ).toEqual(['Fictional question 1?', 'Fictional question 0?']);
    expect(body.data.nextCursor).toEqual(expect.any(String));
    const turnQuery = queries.unified_ai_turns?.[0];
    expect(turnQuery?.limit).toHaveBeenCalledWith(3);
    // Legacy messages belong to the oldest page only.
    expect(queries.ai_messages).toBeUndefined();

    const older = await loadThread(
      new Request(`http://localhost/x/${THREAD_ID}?limit=2&before=${body.data.nextCursor}`),
      { params: Promise.resolve({ context: 'unified', id: THREAD_ID }) }
    );
    expect(older.status).toBe(200);
    const orFilter = queries.unified_ai_turns?.at(-1)?.or?.mock.calls[0]?.[0] as string;
    expect(orFilter).toContain('id.lt.77777777-7777-4777-8777-000000000001');
  });
});

describe('reload: one final verdict for v2 and legacy answers on the same page (R2-3)', () => {
  const V2_TURN = '88888888-8888-4888-8888-888888888888';
  const LEGACY_TURN = '99999999-9999-4999-8999-999999999999';
  const NOTE_V2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const V2_REF = { sourceId: NOTE_V2, version: '2026-11-24T02:01:16.986Z', revision: 2 };
  const V2_ANSWER = 'Fictional v2 answer from a note [1].';

  const page = [
    {
      id: LEGACY_TURN,
      question: 'What did the fictional meeting decide?',
      context_used: 'combined',
      created_at: '2026-12-04T01:00:00Z',
      knowledge_answer: 'Policy answer [1]',
      knowledge_sources: [{ id: 1, sourceName: 'Policy', context: 'knowledge' }],
      performance_answer: null,
      bsb_source_id: SOURCE_ID,
      bsb_fact_id: 'f1',
      bsb_citation_number: 2,
      answer_version: 1,
      intent: null,
      status: 'complete',
      uses_bsb: false,
      performance_message_id: null,
      performance_purged_at: null,
    },
    {
      id: V2_TURN,
      question: 'What did the fictional note say?',
      context_used: 'bsb',
      created_at: '2026-12-04T02:00:00Z',
      knowledge_answer: null,
      knowledge_sources: [],
      performance_answer: null,
      bsb_source_id: null,
      bsb_fact_id: null,
      bsb_citation_number: null,
      answer_version: 2,
      intent: 'lookup',
      status: 'complete',
      uses_bsb: true,
      performance_message_id: null,
      performance_purged_at: null,
    },
  ];
  const storedV2 = {
    turn_id: V2_TURN,
    answer: V2_ANSWER,
    citations: [
      {
        n: 1,
        kind: 'bsb',
        sourceId: NOTE_V2,
        chunkIndex: 1,
        revision: V2_REF.revision,
        version: V2_REF.version,
        start: 0,
        end: 10,
        sha256: 'a'.repeat(64),
      },
    ],
    model: 'fictional-model-1',
    created_at: '2026-12-04T02:00:00Z',
    redacted: false,
    redaction_reason: null,
    bsb_refs: [V2_REF],
    knowledge_access: 'all',
  };

  function holdable() {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { held, release: () => release() };
  }

  function liveV2(hold?: Promise<void>) {
    mocks.gateBsbNotes.mockImplementation(
      async (_deps: unknown, notes: Array<{ sourceId: string }>) => {
        if (hold) await hold;
        const note = notes[0] as { sourceId: string };
        return {
          live: new Map([[note.sourceId, { sourceId: note.sourceId, title: 'Fictional note' }]]),
          dropped: new Map(),
        };
      }
    );
  }

  async function reload() {
    session('super_admin', { unified_ai_turns: { data: [...page].reverse(), error: null } });
    const response = await loadThread(new Request(`http://localhost/x/${THREAD_ID}`), {
      params: Promise.resolve({ context: 'unified', id: THREAD_ID }),
    });
    const body = (await response.json()) as { data: { messages: Array<Record<string, unknown>> } };
    const answerOf = (turnId: string) =>
      body.data.messages.find((message) => message.id === `${turnId}:answer`);
    return { response, legacy: answerOf(LEGACY_TURN), v2: answerOf(V2_TURN), body };
  }

  const verdictCalls = () =>
    mocks.admin.rpc.mock.calls.filter(([name]) => name === 'bsb_snapshot_set_verdicts');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    mocks.enforceRateLimit.mockResolvedValue(null);
  });

  it('redacts the v2 answer whose note is revoked while the legacy check is held', async () => {
    const legacyHold = holdable();
    let revoked = false;
    mocks.rehydrate.mockImplementation(async () => {
      await legacyHold.held;
      return {
        text: 'The approved note states: fictional legacy quote',
        source: { id: `bsb-${SOURCE_ID}`, sourceId: SOURCE_ID, sourceName: 'Meeting' },
        snapshot: LEGACY_SNAPSHOT,
      };
    });
    liveV2();
    adminRpc({
      rows: [storedV2],
      eligible: (snapshots) => !(revoked && snapshots.some((s) => s.id === NOTE_V2)),
    });
    const pending = reload();
    // The v2 note passed its live check; it is revoked while the legacy check is still held.
    await vi.waitFor(() => expect(mocks.gateBsbNotes).toHaveBeenCalled());
    await vi.waitFor(() => expect(mocks.rehydrate).toHaveBeenCalled());
    revoked = true;
    legacyHold.release();
    const { response, legacy, v2, body } = await pending;
    expect(response.status).toBe(200);
    expect(v2).toMatchObject({ redacted: true, sources: [] });
    expect(JSON.stringify(body)).not.toContain(V2_ANSWER);
    expect(legacy?.redacted).toBeUndefined();
    expect(String(legacy?.content)).toContain('fictional legacy quote');
    // One statement, after both, with one set per answer.
    expect(verdictCalls()).toHaveLength(1);
    const sets = verdictCalls()[0]?.[1].p_sets as Array<{ key: string }>;
    expect(sets.map((set) => set.key).sort()).toEqual(
      [`legacy:${SOURCE_ID}:f1`, `v2:${V2_TURN}`].sort()
    );
  });

  it('redacts the legacy excerpt whose note is revoked while a v2 check is held', async () => {
    const v2Hold = holdable();
    let revoked = false;
    mocks.rehydrate.mockResolvedValue({
      text: 'The approved note states: fictional legacy quote',
      source: { id: `bsb-${SOURCE_ID}`, sourceId: SOURCE_ID, sourceName: 'Meeting' },
      snapshot: LEGACY_SNAPSHOT,
    });
    liveV2(v2Hold.held);
    adminRpc({
      rows: [storedV2],
      eligible: (snapshots) => !(revoked && snapshots.some((s) => s.id === SOURCE_ID)),
    });
    const pending = reload();
    await vi.waitFor(() => expect(mocks.rehydrate).toHaveBeenCalled());
    await vi.waitFor(() => expect(mocks.gateBsbNotes).toHaveBeenCalled());
    revoked = true;
    v2Hold.release();
    const { legacy, v2, body } = await pending;
    expect(legacy).toMatchObject({ content: 'Policy answer [1]', redacted: true });
    expect(JSON.stringify(body)).not.toContain('fictional legacy quote');
    expect(v2?.redacted).toBeUndefined();
    expect(v2?.content).toBe(V2_ANSWER);
    expect(verdictCalls()).toHaveLength(1);
  });

  it('reloads 500 turns in one request with one final verdict, deduped and capped checks', async () => {
    const NOTES = Array.from({ length: 50 }, (_, n) => ({
      sourceId: `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, '0')}`,
      version: '2026-11-24T02:01:16.986Z',
      revision: 1,
    }));
    const turnId = (n: number) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`;
    const legacySource = (n: number) => `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`;
    const at = (n: number) => new Date(Date.UTC(2026, 11, 1) + (1000 - n) * 60_000).toISOString();
    // 501 rows newest first: the 501st (a v2 turn) proves there is an older page.
    const rows = Array.from({ length: 501 }, (_, n) => {
      const legacy = n >= 10 && n < 15;
      return {
        ...page[legacy ? 0 : 1],
        id: turnId(n),
        created_at: at(n),
        ...(legacy ? { bsb_source_id: legacySource(n), bsb_fact_id: 'f1' } : { uses_bsb: true }),
      };
    });
    const stored = rows
      .filter((row) => row.answer_version === 2)
      .map((row, index) => {
        const ref = NOTES[index % NOTES.length] as (typeof NOTES)[number];
        return {
          ...storedV2,
          turn_id: row.id,
          citations: [{ ...storedV2.citations[0], sourceId: ref.sourceId }],
          bsb_refs: [ref],
        };
      });
    let inFlight = 0;
    let peak = 0;
    const tracked = async <T>(work: () => T): Promise<T> => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return work();
    };
    mocks.gateBsbNotes.mockImplementation((_deps: unknown, notes: Array<{ sourceId: string }>) =>
      tracked(() => {
        const note = notes[0] as { sourceId: string };
        return {
          live: new Map([[note.sourceId, { sourceId: note.sourceId, title: 'Fictional note' }]]),
          dropped: new Map(),
        };
      })
    );
    mocks.rehydrate.mockImplementation((_admin: unknown, sourceId: string) =>
      tracked(() => ({
        text: 'The approved note states: fictional legacy quote',
        source: { id: `bsb-${sourceId}`, sourceId, sourceName: 'Meeting' },
        snapshot: { ...LEGACY_SNAPSHOT, sourceId },
      }))
    );
    adminRpc({ rows: stored });
    session('super_admin', { unified_ai_turns: { data: rows, error: null } });
    const response = await loadThread(new Request(`http://localhost/x/${THREAD_ID}?limit=500`), {
      params: Promise.resolve({ context: 'unified', id: THREAD_ID }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: { messages: Array<Record<string, unknown>>; nextCursor: string | null };
    };
    const answers = body.data.messages.filter((message) => message.role === 'assistant');
    expect(answers).toHaveLength(500);
    expect(answers.filter((answer) => answer.redacted)).toEqual([]);
    expect(body.data.nextCursor).toEqual(expect.any(String));
    // One final verdict over every answer with note content: 495 v2 answers and 5 excerpts.
    expect(verdictCalls()).toHaveLength(1);
    const sets = verdictCalls()[0]?.[1].p_sets as Array<{ key: string }>;
    expect(sets).toHaveLength(500);
    expect(sets.filter((set) => set.key.startsWith('legacy:'))).toHaveLength(5);
    // Live checks: one per distinct snapshot, at most 6 at once across v2 and legacy together.
    expect(mocks.gateBsbNotes).toHaveBeenCalledTimes(50);
    expect(mocks.rehydrate).toHaveBeenCalledTimes(5);
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(1);
  });

  it('redacts every answer with meeting-note content when the final verdict fails', async () => {
    mocks.rehydrate.mockResolvedValue({
      text: 'The approved note states: fictional legacy quote',
      source: { id: `bsb-${SOURCE_ID}`, sourceId: SOURCE_ID, sourceName: 'Meeting' },
      snapshot: LEGACY_SNAPSHOT,
    });
    liveV2();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    adminRpc({ rows: [storedV2], verdictError: { code: '57014', message: 'fictional detail' } });
    const { legacy, v2, body } = await reload();
    errorSpy.mockRestore();
    expect(v2).toMatchObject({ redacted: true });
    expect(legacy).toMatchObject({ content: 'Policy answer [1]', redacted: true });
    expect(JSON.stringify(body)).not.toContain('fictional legacy quote');
    expect(JSON.stringify(body)).not.toContain(V2_ANSWER);
  });
});

describe('DELETE /api/ai/unified-chat/conversations/unified/[id] (B3, R2-4)', () => {
  const LINKED = '55555555-5555-4555-8555-555555555555';
  const ORPHAN = '66666666-6666-4666-8666-666666666666';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    mocks.softDeleteConversation.mockResolvedValue(undefined);
    adminRpc();
  });

  const remove = () =>
    deleteThread(new Request(`http://localhost/x/${THREAD_ID}`), {
      params: Promise.resolve({ context: 'unified', id: THREAD_ID }),
    });

  it('closes the thread first, then soft-deletes every conversation the close returned', async () => {
    const order: Array<string> = [];
    mocks.callerRpc.mockImplementation(async (name: string) => {
      order.push(name);
      return { data: [LINKED, ORPHAN], error: null };
    });
    mocks.softDeleteConversation.mockImplementation(async (_client: unknown, id: string) => {
      order.push(`soft:${id}`);
    });
    const { queries } = session('admin', {
      unified_ai_threads: {
        data: thread({ knowledge_conversation_id: null, performance_conversation_id: LINKED }),
        error: null,
      },
    });
    const response = await remove();
    expect(response.status).toBe(204);
    expect(mocks.callerRpc).toHaveBeenCalledWith('close_unified_thread', {
      p_thread_id: THREAD_ID,
    });
    expect(order[0]).toBe('close_unified_thread');
    const deleted = mocks.softDeleteConversation.mock.calls.map(([, id]) => id).sort();
    expect(deleted).toEqual([LINKED, ORPHAN].sort());
    // The thread's turns are not re-read: the close returned the ids in its own transaction.
    expect(queries.unified_ai_turns).toBeUndefined();
    expect(queries.performance_insight_messages).toBeUndefined();
  });

  it('keeps the thread when a conversation delete fails, so a retry can finish', async () => {
    mocks.callerRpc.mockResolvedValue({ data: [LINKED], error: null });
    const { queries } = session('admin', {
      unified_ai_threads: {
        data: thread({ knowledge_conversation_id: null, performance_conversation_id: LINKED }),
        error: null,
      },
    });
    mocks.softDeleteConversation.mockRejectedValue(new Error('fictional failure'));
    const response = await remove();
    expect(response.status).toBe(500);
    expect(mocks.callerRpc).toHaveBeenCalledWith('close_unified_thread', expect.anything());
    const threadUpdates = (queries.unified_ai_threads ?? []).filter(
      (builder) => builder.update?.mock.calls.length
    );
    expect(threadUpdates).toHaveLength(0);
  });

  it('fails without deleting anything when the close fails', async () => {
    mocks.callerRpc.mockResolvedValue({ data: null, error: { code: '57014' } });
    const { queries } = session('admin', {
      unified_ai_threads: {
        data: thread({ knowledge_conversation_id: null, performance_conversation_id: LINKED }),
        error: null,
      },
    });
    expect((await remove()).status).toBe(500);
    expect(mocks.softDeleteConversation).not.toHaveBeenCalled();
    const threadUpdates = (queries.unified_ai_threads ?? []).filter(
      (builder) => builder.update?.mock.calls.length
    );
    expect(threadUpdates).toHaveLength(0);
  });
});

describe('ownerId on the conversation reads', () => {
  // The client compares this with the user its cache is keyed by, so the id must be the one the
  // server authenticated for the request (never anything from the URL or body).
  const read = (context: string, id: string) =>
    loadThread(new Request(`http://localhost/x/${id}`), {
      params: Promise.resolve({ context, id }),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
  });

  it('the conversation list returns the authenticated user id', async () => {
    session('super_admin', {
      ai_conversations: { data: [], error: null },
      unified_ai_threads: { data: [], error: null },
    });
    const response = await listThreads();
    const body = (await response.json()) as { data: unknown[]; ownerId?: string };
    expect(response.status).toBe(200);
    expect(body.data).toEqual([]);
    expect(body.ownerId).toBe('user-1');
  });

  it("returns each thread's stored reflection period, or null while unset", async () => {
    session('super_admin', {
      ai_conversations: { data: [], error: null },
      unified_ai_threads: {
        data: [
          thread({ id: OWNED_ID, deleted_at: null, period_key: '2026-10', months_back: 6 }),
          thread({ id: OTHER_ID, deleted_at: null, period_key: '2026-09', months_back: null }),
          thread({ deleted_at: null }),
        ],
        error: null,
      },
    });
    const list = (await (await listThreads()).json()) as {
      data: Array<{ id: string; reflectionPeriod?: unknown }>;
    };
    const periods = Object.fromEntries(list.data.map((row) => [row.id, row.reflectionPeriod]));
    expect(periods).toEqual({
      [OWNED_ID]: { periodKey: '2026-10', monthsBack: 6 },
      // A stored period without months reads with the default a turn uses.
      [OTHER_ID]: { periodKey: '2026-09', monthsBack: 3 },
      [THREAD_ID]: null,
    });

    session('super_admin', { unified_ai_turns: { data: [], error: null } });
    const unset = (await (await read('unified', THREAD_ID)).json()) as {
      data: { conversation: Record<string, unknown> };
    };
    expect(unset.data.conversation).toMatchObject({ reflectionPeriod: null });
    session('super_admin', {
      unified_ai_turns: { data: [], error: null },
      unified_ai_threads: { data: thread({ period_key: '2026-10', months_back: 1 }), error: null },
    });
    const stored = (await (await read('unified', THREAD_ID)).json()) as {
      data: { conversation: Record<string, unknown> };
    };
    expect(stored.data.conversation).toMatchObject({
      reflectionPeriod: { periodKey: '2026-10', monthsBack: 1 },
    });
  });

  it('a unified thread returns the authenticated user id', async () => {
    session('super_admin', { unified_ai_turns: { data: [], error: null } });
    const response = await read('unified', THREAD_ID);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { ownerId?: string }).ownerId).toBe('user-1');
  });

  it('a knowledge conversation returns the authenticated user id', async () => {
    session('super_admin', {
      ai_conversations: {
        data: { id: OWNED_ID, title: 'Q', created_at: 'x', updated_at: null },
        error: null,
      },
      ai_messages: { data: [], error: null },
    });
    const response = await read('knowledge', OWNED_ID);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { ownerId?: string }).ownerId).toBe('user-1');
  });

  it('a performance conversation returns the authenticated user id', async () => {
    session('super_admin');
    mocks.getConversation.mockResolvedValue({ id: OWNED_ID, title: 'Trends' });
    const response = await read('performance', OWNED_ID);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { ownerId?: string }).ownerId).toBe('user-1');
  });

  it('sends no owner when the request is rejected', async () => {
    mocks.getAuthedSupabase.mockResolvedValue({
      user: null,
      role: null,
      error: 'Unauthorized',
      supabase: { from: vi.fn() },
    });
    for (const response of [await listThreads(), await read('unified', THREAD_ID)]) {
      expect(response.status).toBe(401);
      expect(await response.json()).not.toHaveProperty('ownerId');
    }
  });
});
