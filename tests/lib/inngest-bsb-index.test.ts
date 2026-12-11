// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PR2 (D3): the intake hook asks for indexing after a created or refreshed note, in its own step;
 * the index function validates its event before touching the service role.
 */

type Step = {
  run: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  sendEvent: ReturnType<typeof vi.fn>;
};
type Handler = (ctx: { event: { data: unknown }; step: Step }) => Promise<unknown>;

vi.mock('@/lib/inngest/client', () => ({
  inngest: { createFunction: (_config: unknown, _trigger: unknown, handler: Handler) => handler },
}));
vi.mock('@/lib/bsb/intake', () => ({
  syncIntakeDoc: vi.fn(),
  clearIntakeFailure: vi.fn(async () => undefined),
  recordIntakeFailure: vi.fn(async () => undefined),
}));
vi.mock('@/lib/ai/rag/bsb-index', () => ({ indexBsbSource: vi.fn() }));
vi.mock('@hr-portal/ai', () => ({ embedTexts: vi.fn() }));

const SOURCE_ID = '00000000-0000-4000-8000-0000000000b2';
const maybeSingle = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: vi.fn(() => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle }) }) }),
  })),
}));

const { processBsbIntake } = await import('@/lib/inngest/functions/process-bsb-intake');
const { indexBsbSourceFunction } = await import('@/lib/inngest/functions/index-bsb-source');
const { syncIntakeDoc, recordIntakeFailure } = await import('@/lib/bsb/intake');
const { indexBsbSource } = await import('@/lib/ai/rag/bsb-index');
const { createSupabaseAdminClient } = await import('@/lib/supabase/server');

const intake = processBsbIntake as unknown as Handler;
const indexer = indexBsbSourceFunction as unknown as Handler;

function step(): Step {
  return { run: (_id, fn) => fn(), sendEvent: vi.fn(async () => ({ ids: [] })) };
}

const discovered = {
  data: { fileId: 'doc-file-0000000000001', folderPath: ['folder-0000000000000001'] },
};

beforeEach(() => {
  vi.clearAllMocks();
  maybeSingle.mockResolvedValue({ data: { id: SOURCE_ID }, error: null });
});

describe('process-bsb-intake index hook', () => {
  it.each(['created', 'refreshed'] as const)(
    'requests indexing after a %s note',
    async (result) => {
      vi.mocked(syncIntakeDoc).mockResolvedValue(result);
      const s = step();
      expect(await intake({ event: discovered, step: s })).toBe(result);
      expect(s.sendEvent).toHaveBeenCalledWith('request-index', {
        name: 'bsb/source.index.requested',
        data: { sourceId: SOURCE_ID, reason: 'intake' },
      });
    }
  );

  it.each(['unchanged', 'revoked', 'outside_folder'] as const)(
    'sends nothing for %s',
    async (result) => {
      vi.mocked(syncIntakeDoc).mockResolvedValue(result);
      const s = step();
      expect(await intake({ event: discovered, step: s })).toBe(result);
      expect(s.sendEvent).not.toHaveBeenCalled();
    }
  );

  it('records the failure and rethrows when the sync fails (no index event)', async () => {
    vi.mocked(syncIntakeDoc).mockRejectedValue(new Error('drive unavailable'));
    const s = step();
    await expect(intake({ event: discovered, step: s })).rejects.toThrow('drive unavailable');
    expect(recordIntakeFailure).toHaveBeenCalledTimes(1);
    expect(s.sendEvent).not.toHaveBeenCalled();
  });
});

describe('index-bsb-source function', () => {
  it('indexes a valid request', async () => {
    vi.mocked(indexBsbSource).mockResolvedValue({
      sourceId: SOURCE_ID,
      outcome: 'indexed',
      revision: 1,
      chunks: 2,
      embeddingTokens: 40,
    });
    const result = await indexer({
      event: { data: { sourceId: SOURCE_ID, reason: 'approve' } },
      step: step(),
    });
    expect(result).toMatchObject({ outcome: 'indexed', chunks: 2 });
    expect(vi.mocked(indexBsbSource).mock.calls[0]?.[1]).toBe(SOURCE_ID);
  });

  it('passes the indexer gate through to embedTexts (B1)', async () => {
    const { embedNoteChunks } = await import('@/lib/inngest/functions/index-bsb-source');
    const { embedTexts } = await import('@hr-portal/ai');
    vi.mocked(embedTexts).mockResolvedValue({ embeddings: [[1]], totalTokens: 3, requests: 1 });
    const gate = vi.fn(async () => true);
    const signal = new AbortController().signal;
    await embedNoteChunks(['chunk'], { gate, signal });
    expect(embedTexts).toHaveBeenCalledWith(['chunk'], { gate, signal });
  });

  it.each([
    { sourceId: 'not-a-uuid', reason: 'approve' },
    { sourceId: SOURCE_ID, reason: 'manual' },
    {},
  ])('rejects a malformed event before using the service role: %o', async (data) => {
    await expect(indexer({ event: { data }, step: step() })).rejects.toThrow();
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
    expect(indexBsbSource).not.toHaveBeenCalled();
  });
});
