// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Unlike ai-chat-trace-redaction.test.ts, this file does not mock langwatch/observability: the
// route runs on the real LangWatch tracer (and its withActiveSpan, which records error messages
// and exceptions on its own) over a real OpenTelemetry provider, so the scan sees exactly what an
// exporter would be handed: attributes, status messages and exception events.

// The route reads OPENAI_API_KEY into a module-level constant, and calls getLangWatchTracer at
// import time, so the key and the tracer provider must both be set up before it is imported.
const mocks = await vi.hoisted(async () => {
  process.env.OPENAI_API_KEY = 'test-key';
  const { trace } = await import('@opentelemetry/api');
  const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = await import(
    '@opentelemetry/sdk-trace-base'
  );
  const exporter = new InMemorySpanExporter();
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  );
  return {
    exporter,
    getAuthedSupabase: vi.fn(),
    getAdminClient: vi.fn(),
    embed: vi.fn(),
    chat: vi.fn(),
    enforceRateLimit: vi.fn(),
    insertAuditRow: vi.fn(),
  };
});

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

import { POST } from '@/app/api/ai/chat/route';
import type { NextRequest } from 'next/server';

const { exporter } = mocks;

const SENTINEL_QUESTION = 'SENTINEL_QUESTION_7f3a';
const SENTINEL_CHUNK = 'SENTINEL_CHUNK_2b9e';
const SENTINEL_TITLE = 'SENTINEL_TITLE_5d41';
const SENTINEL_ANSWER = 'SENTINEL_ANSWER_c08f';
const SENTINEL_ERROR = 'SENTINEL_ERROR_e417';
const SENTINEL_CLASSIFIER = 'SENTINEL_CLASSIFIER_3c6b';
const SENTINEL_META = 'SENTINEL_META_a2d9';
const SENTINEL_USAGE = 'SENTINEL_USAGE_b85e';
// Shaped like an identifier, which is how a dependency's error class name looks.
const SENTINEL_NAME = 'SentinelName7c2e';
const ALL_SENTINELS = [
  SENTINEL_QUESTION,
  SENTINEL_CHUNK,
  SENTINEL_TITLE,
  SENTINEL_ANSWER,
  SENTINEL_ERROR,
  SENTINEL_CLASSIFIER,
  SENTINEL_META,
  SENTINEL_USAGE,
  SENTINEL_NAME,
];

const SOURCE_ID = '7b0c2f4e-3a51-4d8e-9c1a-5e6f7a8b9c0d';
const QUESTION = `How many leave days apply under ${SENTINEL_QUESTION}?`;
const ERROR_MESSAGE = `provider rejected the request: ${SENTINEL_ERROR}`;

type OpenAiMessage = { role: 'system' | 'user' | 'assistant'; content: string };
type RpcRow = Record<string, unknown>;

function chunkRow(overrides: RpcRow = {}): RpcRow {
  return {
    id: 'chunk-1',
    chunk_text: `Fictional policy text ${SENTINEL_CHUNK}.`,
    similarity: 0.9,
    source_id: SOURCE_ID,
    source_title: SENTINEL_TITLE,
    chunk_index: 3,
    metadata: { source_id: SOURCE_ID },
    ...overrides,
  };
}

/** What the fake `match_knowledge_embeddings` RPC does for the current test. */
let rpc: () => Promise<{ data: Array<RpcRow> | null; error: unknown }>;
/** What the fake streamed (answer-generating) model call does for the current test. */
let generate: () => Promise<AsyncIterable<unknown>>;
/** The model's reply to the non-streamed complexity classifier call. */
let classifierReply: string;

async function* answerStream(usage: Record<string, unknown> = {}) {
  yield { choices: [{ delta: { content: SENTINEL_ANSWER } }] };
  yield {
    choices: [],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, ...usage },
  };
}

async function ask(body: object): Promise<{ status: number; text: string }> {
  const response = await POST(
    new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }) as NextRequest
  );
  return { status: response.status, text: await response.text() };
}

/** Everything an exporter would be handed, with the fields JSON.stringify would drop on an Error. */
function exported(): string {
  return JSON.stringify(
    exporter.getFinishedSpans().map((span) => ({
      name: span.name,
      attributes: span.attributes,
      status: span.status,
      events: span.events.map((event) => ({ name: event.name, attributes: event.attributes })),
    }))
  );
}

function expectNoSentinels(): void {
  const everything = exported();
  for (const sentinel of ALL_SENTINELS) {
    expect(everything, `${sentinel} reached an exported span`).not.toContain(sentinel);
  }
}

function spanNamed(name: string) {
  const span = exporter.getFinishedSpans().find((s) => s.name === name);
  if (!span) throw new Error(`span ${name} was not exported`);
  return span;
}

/** The retrieval span's exported output, as LangWatch serialises it: `{ type, value }`. */
function retrievalOutput(): unknown {
  return JSON.parse(
    String(spanNamed('supabase-pgvector-retrieval').attributes['langwatch.output'])
  );
}

function exceptionEvents(spanName: string) {
  return spanNamed(spanName).events.filter((event) => event.name === 'exception');
}

describe('POST /api/ai/chat trace redaction on the real tracer', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    exporter.reset();
    Reflect.deleteProperty(process.env, 'LANGWATCH_CAPTURE_CONTENT');
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    rpc = async () => ({ data: [chunkRow()], error: null });
    generate = async () => answerStream();
    classifierReply = '{"complexity":"low","requires_analysis":false}';

    mocks.getAdminClient.mockImplementation(() => ({ from: vi.fn(), rpc: vi.fn(() => rpc()) }));
    mocks.embed.mockResolvedValue({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
    mocks.chat.mockImplementation(
      async (args: { stream?: boolean; messages: Array<OpenAiMessage> }) =>
        args.stream ? generate() : { choices: [{ message: { content: classifierReply } }] }
    );
    mocks.enforceRateLimit.mockResolvedValue(null);
    mocks.insertAuditRow.mockResolvedValue(true);
    mocks.getAuthedSupabase.mockResolvedValue({
      supabase: { from: vi.fn() },
      user: { id: '4f1c8a52-9d3e-4b7a-8c60-1e2d3f4a5b6c' },
      role: 'admin',
      error: null,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Reflect.deleteProperty(process.env, 'LANGWATCH_CAPTURE_CONTENT');
    consoleError.mockRestore();
  });

  describe('sanity: the scan sees what the exporter sees', () => {
    it('exports the three spans, with content only when the switch is on', async () => {
      await ask({ message: QUESTION });
      expect(
        exporter
          .getFinishedSpans()
          .map((s) => s.name)
          .sort()
      ).toEqual(['ai-chat-request', 'openai-rag-generation', 'supabase-pgvector-retrieval']);
      expectNoSentinels();

      exporter.reset();
      vi.stubEnv('LANGWATCH_CAPTURE_CONTENT', 'true');
      await ask({ message: QUESTION });
      const everything = exported();
      for (const sentinel of [SENTINEL_QUESTION, SENTINEL_CHUNK, SENTINEL_TITLE, SENTINEL_ANSWER]) {
        expect(everything).toContain(sentinel);
      }
    });
  });

  describe('a failing call does not export its error message, stack or exception', () => {
    it('generation fails before streaming', async () => {
      generate = async () => {
        throw new Error(ERROR_MESSAGE);
      };

      const { status, text } = await ask({ message: QUESTION });

      expect(status).toBe(200);
      expect(text).toContain('Stream processing failed');
      expect(text).not.toContain(SENTINEL_ERROR);
      expect(spanNamed('openai-rag-generation').status.code).toBe(2);
      expect(exceptionEvents('openai-rag-generation')).toHaveLength(1);
      expect(exceptionEvents('ai-chat-request')).toHaveLength(1);
      expectNoSentinels();
    });

    it('generation fails halfway through the stream', async () => {
      generate = async () =>
        (async function* () {
          yield { choices: [{ delta: { content: SENTINEL_ANSWER } }] };
          throw new Error(ERROR_MESSAGE);
        })();

      const { text } = await ask({ message: QUESTION });

      expect(text).toContain('Stream processing failed');
      expect(exceptionEvents('openai-rag-generation')).toHaveLength(1);
      expectNoSentinels();
    });

    it('retrieval fails, and the route still logs the original error and returns 500', async () => {
      const failure = new Error(ERROR_MESSAGE);
      rpc = async () => {
        throw failure;
      };

      const { status, text } = await ask({ message: QUESTION });

      expect(status).toBe(500);
      expect(JSON.parse(text)).toEqual({ error: 'Internal server error' });
      expect(consoleError).toHaveBeenCalledWith('Unexpected error in POST /api/ai/chat:', failure);
      expect(spanNamed('supabase-pgvector-retrieval').status.code).toBe(2);
      expect(exceptionEvents('supabase-pgvector-retrieval')).toHaveLength(1);
      expectNoSentinels();
    });

    it('embedding fails, and the route still logs the original error and returns 500', async () => {
      const failure = new Error(ERROR_MESSAGE);
      mocks.embed.mockRejectedValue(failure);

      const { status, text } = await ask({ message: QUESTION });

      expect(status).toBe(500);
      expect(JSON.parse(text)).toEqual({ error: 'Failed to process query' });
      expect(consoleError).toHaveBeenCalledWith('Embedding generation failed:', failure);
      expect(exceptionEvents('ai-chat-request')).toHaveLength(1);
      expectNoSentinels();
    });

    it('keeps the error name, so the failure class is still visible', async () => {
      generate = async () => {
        throw Object.assign(new Error(ERROR_MESSAGE), { name: 'APIConnectionError' });
      };

      await ask({ message: QUESTION });

      const [event] = exceptionEvents('openai-rag-generation');
      expect(event?.attributes?.['exception.type']).toBe('APIConnectionError');
    });

    it('does not export an error name that is not on the allow-list', async () => {
      generate = async () => {
        throw Object.assign(new Error(ERROR_MESSAGE), { name: SENTINEL_NAME });
      };

      await ask({ message: QUESTION });

      for (const spanName of ['openai-rag-generation', 'ai-chat-request']) {
        const [event] = exceptionEvents(spanName);
        expect(event?.attributes?.['exception.type']).toBe('Error');
      }
      expectNoSentinels();
    });

    it('does not export a class name that is not on the allow-list', async () => {
      class SentinelName7c2eFromClass extends Error {}
      generate = async () => {
        throw new SentinelName7c2eFromClass(ERROR_MESSAGE);
      };

      await ask({ message: QUESTION });

      const [event] = exceptionEvents('openai-rag-generation');
      expect(event?.attributes?.['exception.type']).toBe('Error');
      expectNoSentinels();
    });

    it('names an OpenAI SDK error by its class, which the SDK leaves out of error.name', async () => {
      const { default: RealOpenAI } = await vi.importActual<typeof import('openai')>('openai');
      generate = async () => {
        throw new RealOpenAI.RateLimitError(429, undefined, ERROR_MESSAGE, undefined);
      };

      await ask({ message: QUESTION });

      const [event] = exceptionEvents('openai-rag-generation');
      expect(event?.attributes?.['exception.type']).toBe('RateLimitError');
      expectNoSentinels();
    });

    it('with the switch on, the error is recorded as before', async () => {
      vi.stubEnv('LANGWATCH_CAPTURE_CONTENT', 'true');
      generate = async () => {
        throw new Error(ERROR_MESSAGE);
      };

      await ask({ message: QUESTION });

      expect(exported()).toContain(SENTINEL_ERROR);
    });
  });

  describe('values that come from the model, the provider or unchecked JSON', () => {
    it('does not export a classifier reply whose requires_analysis is a string', async () => {
      classifierReply = `{"complexity":"low","requires_analysis":"${SENTINEL_CLASSIFIER}"}`;

      await ask({ message: QUESTION });

      expect(spanNamed('ai-chat-request').attributes['ai.chat.requires_analysis']).toBe(false);
      expectNoSentinels();
    });

    it('does not export an unknown classifier complexity', async () => {
      classifierReply = `{"complexity":"${SENTINEL_CLASSIFIER}","requires_analysis":true}`;

      await ask({ message: QUESTION });

      expect(spanNamed('ai-chat-request').attributes['ai.chat.complexity']).toBe('low');
      expectNoSentinels();
    });

    it('does not export token usage that is not a number', async () => {
      generate = async () => answerStream({ prompt_tokens: SENTINEL_USAGE });

      await ask({ message: QUESTION });

      expectNoSentinels();
    });

    it('traces the RPC source_id column, not the unchecked metadata JSON', async () => {
      rpc = async () => ({
        data: [chunkRow({ metadata: { source_id: SENTINEL_META } })],
        error: null,
      });

      await ask({ message: QUESTION });

      expect(retrievalOutput()).toEqual({
        type: 'json',
        value: {
          matchCount: 1,
          sources: [{ sourceId: SOURCE_ID, chunkIndex: 3, similarity: 0.9 }],
        },
      });
      expectNoSentinels();
    });

    it('traces no source id when the RPC column is not a UUID, and no non-numeric position or score', async () => {
      rpc = async () => ({
        data: [
          chunkRow({
            source_id: SENTINEL_META,
            metadata: {},
            chunk_index: SENTINEL_META,
            similarity: SENTINEL_META,
          }),
        ],
        error: null,
      });

      await ask({ message: QUESTION });

      expect(retrievalOutput()).toEqual({
        type: 'json',
        value: { matchCount: 1, sources: [{ sourceId: null, chunkIndex: null, similarity: null }] },
      });
      expectNoSentinels();
    });
  });
});
