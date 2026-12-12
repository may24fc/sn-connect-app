import { type StreamEvent, streamEventSchema } from '@/lib/ai/rag/stream-events';
import { readSseStream } from '@/lib/sse/read-sse-stream';
import { z } from 'zod';
import type { Citation } from './chatTypes';

/**
 * What the chat reads from `POST /api/ai/unified-chat`. The server speaks one of two protocols
 * until the v1 path is deleted (PR6, D19), and the client reads both from the same stream reader:
 *
 * - v2: the strict event union from `lib/ai/rag/stream-events.ts` (`meta`, `status`, `sources`,
 *   `delta`, `citations-final`, `done`, `error`);
 * - v1: the legacy frames (`unified_context`, `unified_conversation`, `conversation`, `content`,
 *   `sources` with excerpts, `done` with a conversation id, `error` with a message).
 *
 * A frame is tried as v2 first. The v2 schemas are strict, so a v1 frame that shares a `type` with a
 * v2 one (`sources`, `done`, `error`) never matches it; it falls through to the v1 schema.
 */

export const legacyCitationSchema = z
  .object({
    id: z.number(),
    sourceName: z.string().default('Source'),
    exactQuote: z.string().default(''),
    context: z.string().optional(),
  })
  .transform(
    (citation): Citation => ({
      id: citation.id,
      sourceName: citation.sourceName,
      exactQuote: citation.exactQuote,
      ...(citation.context === undefined ? {} : { context: citation.context }),
    })
  );

const legacyFrameSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  message: z.string().optional(),
  context: z.string().optional(),
  id: z.string().optional(),
  conversationId: z.string().optional(),
  sources: z.array(legacyCitationSchema).optional(),
  ephemeralContexts: z.array(z.string()).optional(),
});
export type LegacyFrame = z.infer<typeof legacyFrameSchema>;

export type ChatFrame = { protocol: 2; event: StreamEvent } | { protocol: 1; frame: LegacyFrame };

export const chatFrameSchema: z.ZodType<ChatFrame, z.ZodTypeDef, unknown> = z.union([
  streamEventSchema.transform((event): ChatFrame => ({ protocol: 2, event })),
  legacyFrameSchema.transform((frame): ChatFrame => ({ protocol: 1, frame })),
]);

/** Reads the answer stream, yielding frames of either protocol; frames that are neither are skipped. */
export function readChatFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatFrame> {
  return readSseStream(body, chatFrameSchema);
}
