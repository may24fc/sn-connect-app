// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const generateEmbedding = vi.fn();
vi.mock('@hr-portal/ai', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  generateEmbedding,
}));

const { openAiEmbed } = await import('@/lib/ai/rag/turn');

beforeEach(() => {
  generateEmbedding.mockReset();
  generateEmbedding.mockResolvedValue({ text: 'q', embedding: [0.1], tokenCount: 1 });
});

/**
 * Multi-turn PR4 r1 S1: a query derived from meeting-note input is embedded in one attempt (no
 * app retry, no SDK retry), so a note-derived request is sent at most once.
 */
describe('openAiEmbed retries', () => {
  it('a note-derived request disables both retry layers', async () => {
    await openAiEmbed('q', undefined, { noRetry: true });
    expect(generateEmbedding).toHaveBeenCalledWith('q', { maxRetries: 0, sdkMaxRetries: 0 });
  });

  it('any other request keeps the defaults', async () => {
    await openAiEmbed('q');
    expect(generateEmbedding).toHaveBeenCalledWith('q', {});
  });
});
