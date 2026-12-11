// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const constructed = vi.fn();
vi.mock('openai', () => ({
  default: class {
    embeddings = { create: vi.fn() };
    constructor(options: unknown) {
      constructed(options);
    }
  },
}));

const { createOpenAIClient, OpenAIDebugLoggingError, generateEmbedding } = await import(
  '@hr-portal/ai'
);

/** Not a secret: the OpenAI SDK is mocked above, so no request leaves the test. */
const FAKE_KEY = 'fake'; // credential-check-allow: placeholder for a mocked SDK

/**
 * Review round 1, S5: the installed OpenAI SDK (v4) has no per-client log level; it logs whole
 * request and response bodies whenever DEBUG=true. Every client in packages/ai is built by
 * createOpenAIClient, which refuses while that switch is on.
 */
describe('createOpenAIClient', () => {
  const saved = process.env.DEBUG;
  beforeEach(() => {
    constructed.mockReset();
    Reflect.deleteProperty(process.env, 'DEBUG');
  });
  afterEach(() => {
    if (saved === undefined) Reflect.deleteProperty(process.env, 'DEBUG');
    else process.env.DEBUG = saved;
  });

  it('passes the caller options to the SDK constructor', () => {
    createOpenAIClient({ apiKey: FAKE_KEY, timeout: 1_000 });
    expect(constructed).toHaveBeenCalledWith({ apiKey: FAKE_KEY, timeout: 1_000 });
  });

  it('refuses to construct a client while DEBUG=true (the SDK would log bodies)', () => {
    process.env.DEBUG = 'true';
    expect(() => createOpenAIClient({ apiKey: FAKE_KEY })).toThrow(OpenAIDebugLoggingError);
    expect(constructed).not.toHaveBeenCalled();
  });

  it('allows other DEBUG values (the SDK only logs on the exact string "true")', () => {
    process.env.DEBUG = 'app:*';
    createOpenAIClient({ apiKey: FAKE_KEY });
    expect(constructed).toHaveBeenCalledTimes(1);
  });

  it('is what the package helpers use: an embedding call is refused under DEBUG=true', async () => {
    process.env.DEBUG = 'true';
    await expect(generateEmbedding('q', { apiKey: FAKE_KEY })).rejects.toThrow(
      OpenAIDebugLoggingError
    );
    expect(constructed).not.toHaveBeenCalled();
  });
});
