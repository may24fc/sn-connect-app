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
}));

vi.mock('@/app/api/ai/_lib', () => ({
  getAuthedSupabase: mocks.getAuthedSupabase,
  getAdminClient: () => ({ from: vi.fn() }),
  isAiAdmin: (role: string) => role === 'admin' || role === 'super_admin',
}));
vi.mock('@/app/api/performance/_lib', () => ({
  isPerformanceAdmin: (role: string) => role === 'admin' || role === 'super_admin',
}));
vi.mock('@/app/api/ai/chat/route', () => ({ POST: mocks.answerKnowledge }));
vi.mock('@/app/api/bsb/chat/route', () => ({ POST: mocks.answerBsb }));
vi.mock('@/app/api/performance/insights/chat/route', () => ({ POST: mocks.answerPerformance }));
vi.mock('@/lib/ai/unified-bsb', () => ({ rehydrateBsbReference: mocks.rehydrate }));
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
function query(result: Result) {
  const builder: Record<string, unknown> = {};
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
  builder.insert = vi.fn(() => builder);
  builder.maybeSingle = vi.fn(async () => result);
  builder.single = vi.fn(async () => result);
  // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
  builder.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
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
    const built = query(tables[table] ?? { data: null, error: null });
    queries[table] = [...(queries[table] ?? []), built];
    return built;
  });
  mocks.getAuthedSupabase.mockResolvedValue({
    user: { id: 'user-1', email: 'admin@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' },
    role,
    error: null,
    supabase: { from },
  });
  return { from, queries };
}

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
    expect((await read('?limit=500')).status).toBe(400);
    expect((await read('?limit=10')).status).toBe(200);
    expect(mocks.enforceRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'unified_chat_reload' }),
      'user-1'
    );
    mocks.enforceRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await read('')).status).toBe(429);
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

describe('DELETE /api/ai/unified-chat/conversations/unified/[id] (B3)', () => {
  const LINKED = '55555555-5555-4555-8555-555555555555';
  const ORPHAN = '66666666-6666-4666-8666-666666666666';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    mocks.softDeleteConversation.mockResolvedValue(undefined);
  });

  it('soft-deletes every Insights conversation the turns point at, not only the linked one', async () => {
    session('admin', {
      unified_ai_threads: {
        data: thread({ knowledge_conversation_id: null, performance_conversation_id: LINKED }),
        error: null,
      },
      unified_ai_turns: {
        data: [{ performance_message_id: 'message-1' }, { performance_message_id: 'message-2' }],
        error: null,
      },
      performance_insight_messages: {
        data: [{ conversation_id: LINKED }, { conversation_id: ORPHAN }],
        error: null,
      },
    });
    const response = await deleteThread(new Request(`http://localhost/x/${THREAD_ID}`), {
      params: Promise.resolve({ context: 'unified', id: THREAD_ID }),
    });
    expect(response.status).toBe(204);
    const deleted = mocks.softDeleteConversation.mock.calls.map(([, id]) => id).sort();
    expect(deleted).toEqual([LINKED, ORPHAN].sort());
  });

  it('keeps the thread when a conversation delete fails, so a retry can finish', async () => {
    const { queries } = session('admin', {
      unified_ai_threads: {
        data: thread({ knowledge_conversation_id: null, performance_conversation_id: LINKED }),
        error: null,
      },
      unified_ai_turns: { data: [], error: null },
    });
    mocks.softDeleteConversation.mockRejectedValue(new Error('fictional failure'));
    const response = await deleteThread(new Request(`http://localhost/x/${THREAD_ID}`), {
      params: Promise.resolve({ context: 'unified', id: THREAD_ID }),
    });
    expect(response.status).toBe(500);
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
