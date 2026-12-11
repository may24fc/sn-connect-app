// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn();
const constructed = vi.fn();
vi.mock('openai', () => ({
  default: class {
    embeddings = { create };
    constructor(options: unknown) {
      constructed(options);
    }
  },
}));

const { embedTexts, EmbedGateClosedError, EMBED_BATCH_SIZE, EMBED_REQUEST_TIMEOUT_MS } =
  await import('@hr-portal/ai');

/** Not a secret: the OpenAI SDK is mocked above, so no request leaves the test. */
const FAKE_KEY = 'fake'; // credential-check-allow: placeholder for a mocked SDK
const DIM = 4;

/** Answers each request with one vector per input, in reverse order (order must come from index). */
function answerAll(tokensPerInput = 3) {
  create.mockImplementation(async (body: { input: Array<string> }) => ({
    data: body.input
      .map((text, index) => ({ index, embedding: [Number(text.slice(1)), 0, 0, 0] }))
      .reverse(),
    usage: { prompt_tokens: body.input.length * tokensPerInput },
  }));
}

const inputs = (count: number) => Array.from({ length: count }, (_, i) => `t${i}`);

beforeEach(() => {
  create.mockReset();
  constructed.mockReset();
});

describe('embedTexts (PR2 batched embeddings)', () => {
  it('sends one request per 96 inputs and returns vectors in input order', async () => {
    answerAll();
    const texts = inputs(EMBED_BATCH_SIZE * 2 + 5);
    const result = await embedTexts(texts, { apiKey: FAKE_KEY, dimensions: DIM });

    expect(EMBED_BATCH_SIZE).toBe(96);
    expect(
      create.mock.calls.map((call) => (call[0] as { input: Array<string> }).input.length)
    ).toEqual([96, 96, 5]);
    expect(result.embeddings.map((vector) => vector[0])).toEqual(texts.map((_, i) => i));
    expect(result.totalTokens).toBe(texts.length * 3);
    expect(result.requests).toBe(3);
  });

  it('bounds every request with a timeout and turns SDK retries off', async () => {
    answerAll();
    const controller = new AbortController();
    await embedTexts(inputs(2), { apiKey: FAKE_KEY, dimensions: DIM, signal: controller.signal });
    expect(create).toHaveBeenCalledWith(expect.any(Object), {
      timeout: EMBED_REQUEST_TIMEOUT_MS,
      maxRetries: 0,
      signal: controller.signal,
    });
  });

  it('rejects the whole call when a vector is missing (never a partial set)', async () => {
    create.mockResolvedValue({ data: [{ index: 0, embedding: [1, 0, 0, 0] }], usage: {} });
    await expect(
      embedTexts(inputs(2), { apiKey: FAKE_KEY, dimensions: DIM, maxRetries: 0 })
    ).rejects.toThrow('missing a vector');
  });

  it('rejects a vector of the wrong size', async () => {
    create.mockResolvedValue({ data: [{ index: 0, embedding: [1, 0] }], usage: {} });
    await expect(
      embedTexts(inputs(1), { apiKey: FAKE_KEY, dimensions: DIM, maxRetries: 0 })
    ).rejects.toThrow('missing a vector');
  });

  it('retries a failed batch as a whole, then succeeds', async () => {
    create.mockRejectedValueOnce(new Error('rate limited'));
    answerAll();
    const result = await embedTexts(inputs(3), {
      apiKey: FAKE_KEY,
      dimensions: DIM,
      retryBaseDelayMs: 1,
    });
    expect(result.embeddings).toHaveLength(3);
    expect(result.requests).toBe(2);
  });

  it('returns at once for an empty input, before a client is constructed (N1)', async () => {
    const gate = vi.fn(async () => true);
    const result = await embedTexts([], { apiKey: FAKE_KEY, dimensions: DIM, gate });
    expect(result).toEqual({ embeddings: [], totalTokens: 0, requests: 0 });
    expect(constructed).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
  });

  it('sends exactly 96 inputs as one request (N1 boundary)', async () => {
    answerAll();
    const result = await embedTexts(inputs(96), { apiKey: FAKE_KEY, dimensions: DIM });
    expect(create).toHaveBeenCalledTimes(1);
    expect(result.embeddings).toHaveLength(96);
  });

  it('rejects the whole call when a later batch fails (all or nothing, N1)', async () => {
    answerAll();
    create.mockImplementationOnce(async (body: { input: Array<string> }) => ({
      data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })),
      usage: { prompt_tokens: 1 },
    }));
    create.mockImplementationOnce(async () => {
      throw new Error('upstream failure');
    });
    await expect(
      embedTexts(inputs(150), { apiKey: FAKE_KEY, dimensions: DIM, maxRetries: 0 })
    ).rejects.toThrow('upstream failure');
    expect(create).toHaveBeenCalledTimes(2);
  });
});

describe('embedTexts endpoint (R2-S4)', () => {
  const saved = process.env.OPENAI_BASE_URL;
  afterEach(() => {
    if (saved === undefined) Reflect.deleteProperty(process.env, 'OPENAI_BASE_URL');
    else process.env.OPENAI_BASE_URL = saved;
  });

  it('passes an explicit baseURL to the client, so an inherited OPENAI_BASE_URL cannot win', async () => {
    process.env.OPENAI_BASE_URL = 'https://inherited-proxy.example.test/v1';
    answerAll();
    await embedTexts(inputs(1), {
      apiKey: FAKE_KEY,
      dimensions: DIM,
      baseURL: 'https://api.openai.com/v1',
    });
    expect(constructed).toHaveBeenCalledWith(
      expect.objectContaining({ baseURL: 'https://api.openai.com/v1' })
    );
  });

  it('sets no baseURL when none is given (other callers keep the SDK default)', async () => {
    answerAll();
    await embedTexts(inputs(1), { apiKey: FAKE_KEY, dimensions: DIM });
    expect(constructed.mock.calls[0]?.[0]).not.toHaveProperty('baseURL');
  });
});

describe('embedTexts gate (B1: re-check before every outbound request)', () => {
  it('runs the gate before each batch, and the request right after it', async () => {
    const order: Array<string> = [];
    const gate = vi.fn(async () => {
      order.push('gate');
      return true;
    });
    create.mockImplementation(async (body: { input: Array<string> }) => {
      order.push('request');
      return {
        data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })),
        usage: {},
      };
    });
    await embedTexts(inputs(200), { apiKey: FAKE_KEY, dimensions: DIM, gate });
    expect(order).toEqual(['gate', 'request', 'gate', 'request', 'gate', 'request']);
  });

  it('sends nothing when the gate is closed before the first request', async () => {
    const gate = vi.fn(async () => false);
    await expect(
      embedTexts(inputs(3), { apiKey: FAKE_KEY, dimensions: DIM, gate })
    ).rejects.toBeInstanceOf(EmbedGateClosedError);
    expect(create).not.toHaveBeenCalled();
    expect(gate).toHaveBeenCalledTimes(1);
  });

  it('stops before the next batch when the gate closes between batches, and never retries it', async () => {
    answerAll();
    const gate = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    await expect(
      embedTexts(inputs(150), { apiKey: FAKE_KEY, dimensions: DIM, gate, retryBaseDelayMs: 1 })
    ).rejects.toBeInstanceOf(EmbedGateClosedError);
    expect(create).toHaveBeenCalledTimes(1);
    expect(gate).toHaveBeenCalledTimes(2);
  });

  it('re-checks the gate before a retry, and a gate closed then stops the retry', async () => {
    create.mockRejectedValueOnce(new Error('rate limited'));
    answerAll();
    const gate = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    await expect(
      embedTexts(inputs(3), { apiKey: FAKE_KEY, dimensions: DIM, gate, retryBaseDelayMs: 1 })
    ).rejects.toBeInstanceOf(EmbedGateClosedError);
    expect(create).toHaveBeenCalledTimes(1);
    expect(gate).toHaveBeenCalledTimes(2);
  });

  it('treats a gate that throws as closed', async () => {
    const gate = vi.fn(async () => {
      throw new Error('db down');
    });
    await expect(
      embedTexts(inputs(1), { apiKey: FAKE_KEY, dimensions: DIM, gate })
    ).rejects.toBeInstanceOf(EmbedGateClosedError);
    expect(create).not.toHaveBeenCalled();
  });
});
