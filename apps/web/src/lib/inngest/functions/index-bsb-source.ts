import { type EmbedBatchFn, indexBsbSource } from '@/lib/ai/rag/bsb-index';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { embedTexts } from '@hr-portal/ai';
import { z } from 'zod';
import { inngest } from '../client';

/**
 * Batched embeddings: about 96 inputs per request, each bounded by a timeout. The indexer's gate
 * runs immediately before every request, retries included (B1).
 */
export const embedNoteChunks: EmbedBatchFn = async (texts, { signal, gate }) => {
  const { embeddings, totalTokens } = await embedTexts(texts, {
    ...(signal ? { signal } : {}),
    ...(gate ? { gate } : {}),
  });
  return { embeddings, totalTokens };
};

const eventData = z.object({
  sourceId: z.string().uuid(),
  reason: z.enum(['intake', 'approve', 'reconcile']),
});

/**
 * D3: indexes one meeting note when intake, approval or the reconcile cron asks. One run per note
 * at a time, so two runs never write the same revision's chunks together. The result is an
 * outcome label and counts; no note text or title is returned or logged.
 */
export const indexBsbSourceFunction = inngest.createFunction(
  {
    id: 'index-bsb-source',
    retries: 3,
    concurrency: [{ key: 'event.data.sourceId', limit: 1 }, { limit: 4 }],
    throttle: { limit: 30, period: '1m' },
  },
  { event: 'bsb/source.index.requested' },
  async ({ event, step }) => {
    const { sourceId } = eventData.parse(event.data);
    return step.run('index', () =>
      indexBsbSource({ admin: createSupabaseAdminClient(), embed: embedNoteChunks }, sourceId)
    );
  }
);
