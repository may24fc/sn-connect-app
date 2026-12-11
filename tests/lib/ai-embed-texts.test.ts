// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn();
vi.mock('openai', () => ({
  default: class {
    embeddings = { create };
  },
}));

const { embedTexts, EMBED_BATCH_SIZE, EMBED_REQUEST_TIMEOUT_MS } = await import('@hr-portal/ai');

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

  it('sends nothing for an empty input', async () => {
    const result = await embedTexts([], { apiKey: FAKE_KEY, dimensions: DIM });
    expect(result).toEqual({ embeddings: [], totalTokens: 0, requests: 0 });
    expect(create).not.toHaveBeenCalled();
  });
});
