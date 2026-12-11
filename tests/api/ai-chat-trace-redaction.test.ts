import { AI_MODELS } from '@hr-portal/ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The route reads OPENAI_API_KEY into a module-level constant, so it must be set before import.
const mocks = vi.hoisted(() => {
  process.env.OPENAI_API_KEY = 'test-key';
  return {
    getAuthedSupabase: vi.fn(),
    getAdminClient: vi.fn(),
    embed: vi.fn(),
    chat: vi.fn(),
    enforceRateLimit: vi.fn(),
    insertAuditRow: vi.fn(),
  };
});

/** One call a route made on a LangWatch span. */
interface Recorded {
  span: string;
  method: string;
  args: Array<unknown>;
}

// Every call the route makes on every span lands here, so a test can inspect what would be exported.
const recorded = vi.hoisted(
  () => [] as Array<{ span: string; method: string; args: Array<unknown> }>
);

vi.mock('@/app/api/ai/_lib', async (importActual) => ({
  ...(await importActual<typeof import('@/app/api/ai/_lib')>()),
  getAuthedSupabase: mocks.getAuthedSupabase,
  getAdminClient: mocks.getAdminClient,
}));
vi.mock('openai', () => ({
  default: class {
    embeddings = { create: mocks.embed };
    chat = { completions: { create: mocks.chat } };
  },
}));
vi.mock('@/lib/api/rate-limit', () => ({
  RATE_LIMITS: { aiChat: { scope: 'ai_chat', capacity: 60, windowSeconds: 3600 } },
  enforceRateLimit: mocks.enforceRateLimit,
}));
vi.mock('@/lib/audit', () => ({ insertAuditRow: mocks.insertAuditRow }));
vi.mock('langwatch/observability', () => {
  class RecordingSpan {
    constructor(private readonly name: string) {}

    private record(method: string, args: Array<unknown>): this {
      recorded.push({ span: this.name, method, args });
      return this;
    }

    setType(...args: Array<unknown>) {
      return this.record('setType', args);
    }
    setRequestModel(...args: Array<unknown>) {
      return this.record('setRequestModel', args);
    }
    setInput(...args: Array<unknown>) {
      return this.record('setInput', args);
    }
    setOutput(...args: Array<unknown>) {
      return this.record('setOutput', args);
    }
    setRAGContexts(...args: Array<unknown>) {
      return this.record('setRAGContexts', args);
    }
    setAttribute(...args: Array<unknown>) {
      return this.record('setAttribute', args);
    }
    setMetrics(...args: Array<unknown>) {
      return this.record('setMetrics', args);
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
      withActiveSpan: async (name: string, run: (s: unknown) => Promise<unknown>) =>
        run(new RecordingSpan(name)),
    }),
  };
});

import { POST } from '@/app/api/ai/chat/route';
import type { NextRequest } from 'next/server';

const SENTINEL_QUESTION = 'SENTINEL_QUESTION_7f3a';
const SENTINEL_CHUNK = 'SENTINEL_CHUNK_2b9e';
const SENTINEL_TITLE = 'SENTINEL_TITLE_5d41';
const SENTINEL_ANSWER = 'SENTINEL_ANSWER_c08f';
const SENTINEL_HISTORY = 'SENTINEL_HISTORY_91ad';
const SOURCE_ID = '7b0c2f4e-3a51-4d8e-9c1a-5e6f7a8b9c0d';
const ALL_SENTINELS = [SENTINEL_QUESTION, SENTINEL_CHUNK, SENTINEL_TITLE, SENTINEL_ANSWER];

const QUESTION = `How many leave days apply under ${SENTINEL_QUESTION}?`;
const REQUEST_SPAN = 'ai-chat-request';
const RAG_SPAN = 'supabase-pgvector-retrieval';
const LLM_SPAN = 'openai-rag-generation';

type OpenAiMessage = { role: 'system' | 'user' | 'assistant'; content: string };

/** The messages sent to each streamed (answer-generating) model call. */
let generations: Array<Array<OpenAiMessage>> = [];

function fakeAdminClient() {
  return {
    from: vi.fn(),
    rpc: vi.fn(async () => ({
      data: [
        {
          id: 'chunk-1',
          chunk_text: `Fictional policy text ${SENTINEL_CHUNK}.`,
          similarity: 0.9,
          source_id: SOURCE_ID,
          source_title: SENTINEL_TITLE,
          chunk_index: 3,
          metadata: { source_id: SOURCE_ID },
        },
      ],
      error: null,
    })),
  };
}

async function* streamOf(text: string) {
  yield { choices: [{ delta: { content: text } }] };
  yield { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
}

async function ask(body: object): Promise<string> {
  const response = await POST(
    new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }) as NextRequest
  );
  expect(response.status).toBe(200);
  return response.text();
}

/** Every value the route handed to any span, as one string, as an exporter would see it. */
function everythingRecorded(): string {
  return JSON.stringify(recorded);
}

function calls(span: string, method: string): Array<Recorded> {
  return recorded.filter((r) => r.span === span && r.method === method);
}

function attribute(span: string, key: string): unknown {
  return calls(span, 'setAttribute')
    .filter((r) => r.args[0] === key)
    .at(-1)?.args[1];
}

describe('POST /api/ai/chat trace redaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recorded.length = 0;
    generations = [];
    Reflect.deleteProperty(process.env, 'LANGWATCH_CAPTURE_CONTENT');
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    mocks.getAdminClient.mockImplementation(() => fakeAdminClient());
    mocks.embed.mockResolvedValue({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
    mocks.chat.mockImplementation(
      async (args: { stream?: boolean; messages: Array<OpenAiMessage> }) => {
        if (!args.stream) {
          return {
            choices: [{ message: { content: '{"complexity":"low","requires_analysis":false}' } }],
          };
        }
        generations.push(args.messages);
        return streamOf(SENTINEL_ANSWER);
      }
    );
    mocks.enforceRateLimit.mockResolvedValue(null);
    mocks.insertAuditRow.mockResolvedValue(true);
    mocks.getAuthedSupabase.mockResolvedValue({
      supabase: { from: vi.fn() },
      user: { id: 'user-a' },
      role: 'admin',
      error: null,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Reflect.deleteProperty(process.env, 'LANGWATCH_CAPTURE_CONTENT');
  });

  describe('switch unset (the default)', () => {
    it('records no question, chunk text, source title, prompt or answer on any span', async () => {
      await ask({ message: QUESTION });

      const everything = everythingRecorded();
      for (const sentinel of ALL_SENTINELS) {
        expect(everything).not.toContain(sentinel);
      }
      expect(calls(RAG_SPAN, 'setRAGContexts')).toEqual([]);
      expect(calls(REQUEST_SPAN, 'setInput')).toEqual([]);
      expect(calls(LLM_SPAN, 'setInput')).toEqual([]);
      expect(calls(LLM_SPAN, 'setOutput')).toEqual([]);
      expect(calls(REQUEST_SPAN, 'setOutput')).toEqual([]);
    });

    it('records metadata instead: lengths, counts, source ids and scores', async () => {
      await ask({ message: QUESTION });

      expect(attribute(REQUEST_SPAN, 'ai.chat.question_chars')).toBe(QUESTION.length);
      expect(attribute(RAG_SPAN, 'rag.query_chars')).toBe(QUESTION.length);
      expect(attribute(RAG_SPAN, 'rag.query_includes_history')).toBe(false);
      expect(calls(RAG_SPAN, 'setOutput').map((r) => r.args)).toEqual([
        [
          'json',
          { matchCount: 1, sources: [{ sourceId: SOURCE_ID, chunkIndex: 3, similarity: 0.9 }] },
        ],
      ]);

      const sent = generations[0] ?? [];
      expect(attribute(LLM_SPAN, 'ai.chat.prompt_message_count')).toBe(sent.length);
      expect(attribute(LLM_SPAN, 'ai.chat.prompt_chars')).toBe(
        sent.reduce((total, m) => total + m.content.length, 0)
      );
      expect(attribute(LLM_SPAN, 'ai.chat.answer_chars')).toBe(SENTINEL_ANSWER.length);
      expect(attribute(REQUEST_SPAN, 'ai.chat.answer_chars')).toBe(SENTINEL_ANSWER.length);
    });

    it('keeps the ids, role, access levels, outcome and model on the spans', async () => {
      await ask({ message: QUESTION });

      expect(attribute(REQUEST_SPAN, 'langwatch.user.id')).toBe('user-a');
      expect(attribute(REQUEST_SPAN, 'ai.chat.role')).toBe('admin');
      expect(attribute(REQUEST_SPAN, 'ai.chat.allowed_access_levels')).toBe('["all","admin"]');
      expect(attribute(REQUEST_SPAN, 'ai.chat.outcome')).toBe('generated');
      expect(attribute(REQUEST_SPAN, 'ai.chat.complexity')).toBe('low');
      expect(calls(LLM_SPAN, 'setRequestModel').map((r) => r.args)).toEqual([[AI_MODELS.fast]]);
    });

    it('flags history in the search query without recording any of it', async () => {
      await ask({
        messages: [
          { role: 'user', content: 'An earlier question' },
          { role: 'assistant', content: `An earlier answer ${SENTINEL_HISTORY}` },
          { role: 'user', content: QUESTION },
        ],
      });

      expect(attribute(RAG_SPAN, 'rag.query_includes_history')).toBe(true);
      expect(everythingRecorded()).not.toContain(SENTINEL_HISTORY);
      expect(everythingRecorded()).not.toContain(SENTINEL_QUESTION);
    });

    it('still sends the answer and the sources, with titles, to the client', async () => {
      const stream = await ask({ message: QUESTION });

      expect(stream).toContain(SENTINEL_ANSWER);
      expect(stream).toContain(SENTINEL_TITLE);
    });
  });

  describe("switch set to 'true'", () => {
    beforeEach(() => {
      vi.stubEnv('LANGWATCH_CAPTURE_CONTENT', 'true');
    });

    it('records the question, chunk text, source title, prompt and answer', async () => {
      await ask({ message: QUESTION });

      expect(JSON.stringify(calls(REQUEST_SPAN, 'setInput'))).toContain(SENTINEL_QUESTION);
      expect(JSON.stringify(calls(RAG_SPAN, 'setInput'))).toContain(SENTINEL_QUESTION);
      expect(JSON.stringify(calls(RAG_SPAN, 'setRAGContexts'))).toContain(SENTINEL_CHUNK);
      expect(JSON.stringify(calls(RAG_SPAN, 'setOutput'))).toContain(SENTINEL_TITLE);
      expect(JSON.stringify(calls(LLM_SPAN, 'setInput'))).toContain(SENTINEL_CHUNK);
      expect(JSON.stringify(calls(LLM_SPAN, 'setOutput'))).toContain(SENTINEL_ANSWER);
      expect(JSON.stringify(calls(REQUEST_SPAN, 'setOutput'))).toContain(SENTINEL_ANSWER);
    });

    it('records the metadata too', async () => {
      await ask({ message: QUESTION });

      expect(attribute(REQUEST_SPAN, 'ai.chat.question_chars')).toBe(QUESTION.length);
      expect(attribute(LLM_SPAN, 'ai.chat.answer_chars')).toBe(SENTINEL_ANSWER.length);
    });
  });

  describe('only the exact value "true" turns content on', () => {
    it.each(['1', 'TRUE', 'True', 'yes', 'false', ''])('%j stays off', async (value) => {
      vi.stubEnv('LANGWATCH_CAPTURE_CONTENT', value);

      await ask({ message: QUESTION });

      const everything = everythingRecorded();
      for (const sentinel of ALL_SENTINELS) {
        expect(everything).not.toContain(sentinel);
      }
    });
  });

  it('keeps the fixed refusal output, which is server text and not user content', async () => {
    const stream = await ask({ message: 'Tell me the salary of John Smith' });

    expect(stream).toContain('For privacy and security reasons');
    expect(JSON.stringify(calls(REQUEST_SPAN, 'setOutput'))).toContain(
      'For privacy and security reasons'
    );
    expect(calls(REQUEST_SPAN, 'setInput')).toEqual([]);
  });
});
