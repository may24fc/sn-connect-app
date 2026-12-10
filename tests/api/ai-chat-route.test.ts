import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  // The route reads the key at module load.
  process.env.OPENAI_API_KEY = 'test-key';
  return {
    getAuthedSupabase: vi.fn(),
    getAdminClient: vi.fn(),
    embeddingsCreate: vi.fn(),
    completionsCreate: vi.fn(),
    enforceRateLimit: vi.fn(),
  };
});

vi.mock('@/app/api/ai/_lib', () => ({
  getAuthedSupabase: mocks.getAuthedSupabase,
  getAdminClient: mocks.getAdminClient,
  getAllowedKnowledgeAccessLevels: () => ['all', 'admin'],
}));
vi.mock('@/lib/api/rate-limit', () => ({
  RATE_LIMITS: { aiChat: {} },
  enforceRateLimit: mocks.enforceRateLimit,
}));
vi.mock('@/lib/audit', () => ({ insertAuditRow: vi.fn(async () => undefined) }));
vi.mock('openai', () => ({
  default: class {
    embeddings = { create: mocks.embeddingsCreate };
    chat = { completions: { create: mocks.completionsCreate } };
  },
}));
vi.mock('langwatch/observability', () => {
  const span = () =>
    new Proxy({} as Record<string, unknown>, { get: () => vi.fn() }) as Record<string, never>;
  return {
    getLangWatchTracer: () => ({
      startSpan: span,
      withActiveSpan: async (_name: string, fn: (s: unknown) => unknown) => fn(span()),
    }),
  };
});

import { POST } from '@/app/api/ai/chat/route';

const OWNED_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = 'user-1';

type Result = { data: unknown; error: unknown };
type Builder = Record<string, ReturnType<typeof vi.fn>>;

/** Chainable stand-in for a PostgREST query that resolves to one canned result. */
function query(result: Result): Builder {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'is', 'in', 'order', 'limit', 'update', 'insert']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.maybeSingle = vi.fn(async () => result);
  builder.single = vi.fn(async () => result);
  // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
  builder.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return builder as Builder;
}

/** A client whose every query is recorded per table. */
function client(results: Record<string, Result> = {}) {
  const queries: Record<string, Array<Builder>> = {};
  const from = vi.fn((table: string) => {
    const built = query(results[table] ?? { data: null, error: null });
    queries[table] = [...(queries[table] ?? []), built];
    return built;
  });
  const rpc = vi.fn(async () => ({ data: [], error: null }));
  return { from, rpc, queries };
}

function inserts(c: ReturnType<typeof client>, table: string): Array<unknown> {
  return (c.queries[table] ?? []).flatMap((q) => q.insert.mock.calls.map((call) => call[0]));
}

function updates(c: ReturnType<typeof client>, table: string): Array<unknown> {
  return (c.queries[table] ?? []).flatMap((q) => q.update.mock.calls.map((call) => call[0]));
}

let rls: ReturnType<typeof client>;
let admin: ReturnType<typeof client>;

function setup(conversation: Result) {
  rls = client({ ai_conversations: conversation });
  admin = client({
    knowledge_sources: { data: [], error: null },
  });
  admin.rpc.mockImplementation(async (name: string) =>
    name === 'match_knowledge_embeddings'
      ? {
          data: [
            {
              id: 'chunk-1',
              chunk_text: 'Leave is 15 days.',
              similarity: 0.9,
              chunk_index: 0,
              source_id: 'source-1',
              source_title: 'Leave Policy',
              metadata: {},
            },
          ],
          error: null,
        }
      : { data: [], error: null }
  );
  mocks.getAuthedSupabase.mockResolvedValue({
    supabase: { from: rls.from },
    user: { id: USER_ID },
    role: 'super_admin',
    error: null,
  });
  mocks.getAdminClient.mockReturnValue(admin);
}

function ask(body: object) {
  return POST(
    new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }) as NextRequest
  );
}

const question = { messages: [{ role: 'user', content: 'How many leave days do I get?' }] };

describe('/api/ai/chat conversation ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enforceRateLimit.mockResolvedValue(null);
    mocks.embeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1, 0.2] }] });
    mocks.completionsCreate.mockImplementation(async (params: { stream?: boolean }) => {
      if (!params.stream) {
        return {
          choices: [{ message: { content: '{"complexity":"low","requires_analysis":false}' } }],
        };
      }
      return (async function* () {
        yield { choices: [{ delta: { content: 'You get 15 days [1].' } }] };
      })();
    });
  });

  it("returns 404 for another user's conversation before any model call or write", async () => {
    setup({ data: null, error: null });

    const response = await ask({ ...question, conversationId: OTHER_ID });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'Conversation not found' });
    const lookup = rls.queries.ai_conversations?.[0];
    expect(lookup?.eq).toHaveBeenCalledWith('id', OTHER_ID);
    expect(lookup?.eq).toHaveBeenCalledWith('user_id', USER_ID);
    expect(lookup?.is).toHaveBeenCalledWith('deleted_at', null);
    expect(mocks.embeddingsCreate).not.toHaveBeenCalled();
    expect(mocks.completionsCreate).not.toHaveBeenCalled();
    expect(inserts(rls, 'ai_messages')).toEqual([]);
    expect(inserts(admin, 'ai_messages')).toEqual([]);
    expect(updates(admin, 'ai_conversations')).toEqual([]);
    expect(inserts(admin, 'query_cache')).toEqual([]);
  });

  it('returns 404 for a soft-deleted conversation (the deleted_at filter hides it)', async () => {
    setup({ data: null, error: null });

    const response = await ask({ ...question, conversationId: OWNED_ID });

    expect(response.status).toBe(404);
    expect(rls.queries.ai_conversations?.[0]?.is).toHaveBeenCalledWith('deleted_at', null);
    expect(mocks.embeddingsCreate).not.toHaveBeenCalled();
    expect(inserts(rls, 'ai_messages')).toEqual([]);
    expect(inserts(admin, 'ai_messages')).toEqual([]);
  });

  it('returns 404 when the ownership lookup errors, without writing', async () => {
    setup({ data: null, error: { message: 'boom' } });

    const response = await ask({ ...question, conversationId: OWNED_ID });

    expect(response.status).toBe(404);
    expect(mocks.embeddingsCreate).not.toHaveBeenCalled();
    expect(inserts(rls, 'ai_messages')).toEqual([]);
    expect(inserts(admin, 'ai_messages')).toEqual([]);
  });

  it('answers and persists both messages through the RLS-scoped client for an owned conversation', async () => {
    setup({ data: { id: OWNED_ID }, error: null });

    const response = await ask({ ...question, conversationId: OWNED_ID });

    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('You get 15 days [1].');
    expect(body).toContain(`"conversationId":"${OWNED_ID}"`);
    expect(inserts(rls, 'ai_messages')).toEqual([
      expect.objectContaining({ conversation_id: OWNED_ID, role: 'user', created_by: USER_ID }),
      expect.objectContaining({
        conversation_id: OWNED_ID,
        role: 'assistant',
        created_by: USER_ID,
      }),
    ]);
    expect(updates(rls, 'ai_conversations')).toEqual([{ title: 'How many leave days do I get?' }]);
    expect(inserts(admin, 'ai_messages')).toEqual([]);
    expect(updates(admin, 'ai_conversations')).toEqual([]);
  });

  it('answers without a conversationId and persists nothing', async () => {
    setup({ data: null, error: null });

    const response = await ask(question);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('You get 15 days [1].');
    expect(rls.queries.ai_conversations).toBeUndefined();
    expect(inserts(rls, 'ai_messages')).toEqual([]);
    expect(inserts(admin, 'ai_messages')).toEqual([]);
  });
});
