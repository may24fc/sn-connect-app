// @vitest-environment node
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { completeJson, completeText, streamCompletion } from '@hr-portal/ai';
import { fastIntentCall, fastMapCall, generateAnswer } from '@/lib/ai/rag/generate';

/**
 * B2 (re-check): the real OpenAI SDK against a local stand-in server that always answers with a
 * retryable error. With `maxRetries: 0` the SDK sends one request; without it, it resends the
 * same prompt on its own. No network, fictional key.
 */

let server: Server;
let requests = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests += 1;
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after-ms': '1' });
      res.end(JSON.stringify({ error: { message: 'unavailable', type: 'server_error' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${port}/v1`);
  vi.stubEnv('OPENAI_API_KEY', 'test-key-fictional');
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = 0;
});

const prompt = {
  systemPrompt: 'Answer from the sources.',
  messages: [{ role: 'user' as const, content: 'A fictional note text.' }],
  model: 'gpt-test',
};

async function drain(events: AsyncGenerator<{ type: string }>): Promise<Array<string>> {
  const types: Array<string> = [];
  for await (const event of events) types.push(event.type);
  return types;
}

describe('per-request SDK retries', () => {
  it('streamCompletion with maxRetries 0 sends one request after a retryable failure', async () => {
    expect(await drain(streamCompletion({ ...prompt, maxRetries: 0 }))).toEqual(['error']);
    expect(requests).toBe(1);
  });

  it('completeText with maxRetries 0 sends one request', async () => {
    await expect(completeText({ ...prompt, maxRetries: 0 })).rejects.toThrow();
    expect(requests).toBe(1);
  });

  it('completeJson with maxRetries 0 sends one request', async () => {
    await expect(
      completeJson({
        ...prompt,
        schemaName: 'test',
        jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
        parse: (value) => value,
        maxRetries: 0,
      })
    ).rejects.toMatchObject({ reason: 'provider', status: 503 });
    expect(requests).toBe(1);
  });

  it('keeps the client default for other callers (the SDK resends on its own)', async () => {
    expect(await drain(streamCompletion(prompt))).toEqual(['error']);
    expect(requests).toBeGreaterThan(1);
  });
});

describe('the RAG library sends every request once (no SDK retries)', () => {
  const signal = () => new AbortController().signal;
  const messages = [
    { role: 'system' as const, content: 'Summarize.' },
    { role: 'user' as const, content: 'A fictional note section.' },
  ];

  it('map call: one request after a retryable failure', async () => {
    await expect(fastMapCall(messages, { signal: signal() })).rejects.toThrow();
    expect(requests).toBe(1);
  });

  it('intent call: one request after a retryable failure', async () => {
    await expect(fastIntentCall(messages, { signal: signal() })).rejects.toThrow();
    expect(requests).toBe(1);
  });

  it('answer and reduce: one request, and the gate passed for it', async () => {
    const gate = vi.fn(async () => true);
    const run = generateAnswer({ messages, sources: [], beforeRequest: gate });
    const types: Array<string> = [];
    for (let next = await run.next(); !next.done; next = await run.next()) {
      types.push(next.value.type);
    }
    expect(types).toEqual(['error']);
    expect(gate).toHaveBeenCalledOnce();
    expect(requests).toBe(1);
  });
});
