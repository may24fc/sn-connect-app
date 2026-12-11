// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn();
vi.mock('openai', () => ({
  default: class {
    embeddings = { create };
  },
}));

const { generateEmbedding } = await import('@hr-portal/ai');

/** Not a secret: the OpenAI SDK is mocked above, so no request leaves the test. */
const FAKE_KEY = 'fake'; // credential-check-allow: placeholder for a mocked SDK

beforeEach(() => {
  create.mockReset();
});

describe('generateEmbedding cancellation (PR3 review B3)', () => {
  it('passes the signal to the SDK request', async () => {
    create.mockResolvedValue({ data: [{ embedding: [0.1, 0.2] }] });
    const controller = new AbortController();
    await generateEmbedding('q', { apiKey: FAKE_KEY, signal: controller.signal });
    expect(create).toHaveBeenCalledWith(expect.any(Object), { signal: controller.signal });
  });

  it('cancels the retry wait and does not retry after an abort', async () => {
    const controller = new AbortController();
    create.mockImplementation(async () => {
      setTimeout(() => controller.abort(), 10);
      throw new Error('rate limited');
    });
    const started = Date.now();
    await expect(
      generateEmbedding('q', {
        apiKey: FAKE_KEY,
        signal: controller.signal,
        retryBaseDelayMs: 5_000,
      })
    ).rejects.toThrow('aborted');
    expect(create).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('never starts a request when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      generateEmbedding('q', { apiKey: FAKE_KEY, signal: controller.signal })
    ).rejects.toThrow('aborted');
    expect(create).not.toHaveBeenCalled();
  });
});
