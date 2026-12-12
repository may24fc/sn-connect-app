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
 * v2 one (`sources`, `done`, `error`) never matches it; it falls through to the v1 schema. A frame
 * valid in both (an empty `sources` list) is `protocol: null`: the caller picks one protocol per
 * response from the first frame that belongs to only one of them.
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

/**
 * The v1 frames, each checked against its real shape. A frame whose type is unknown, or whose
 * required field has the wrong type, is not a v1 frame at all and is skipped.
 */
const optionalContext = {
  context: z.string().optional(),
  ephemeralContexts: z.array(z.string()).optional(),
};
const legacyFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('unified_context'),
    context: z.string(),
    ephemeralContexts: optionalContext.ephemeralContexts,
  }),
  z.object({
    type: z.literal('unified_conversation'),
    id: z.string(),
    context: z.string(),
    ephemeralContexts: optionalContext.ephemeralContexts,
  }),
  z.object({
    type: z.literal('conversation'),
    conversationId: z.string().optional(),
    ...optionalContext,
  }),
  z.object({
    type: z.literal('content'),
    text: z.string(),
    ephemeralContexts: optionalContext.ephemeralContexts,
  }),
  z.object({
    type: z.literal('sources'),
    sources: z.array(legacyCitationSchema),
    ephemeralContexts: optionalContext.ephemeralContexts,
  }),
  z.object({ type: z.literal('done'), conversationId: z.string().optional(), ...optionalContext }),
  z.object({
    type: z.literal('error'),
    message: z.string().optional(),
    ephemeralContexts: optionalContext.ephemeralContexts,
  }),
]);
export type LegacyFrame = z.infer<typeof legacyFrameSchema>;

/**
 * - `protocol: 2`: a v2 event. `usesBsb` is the server's flag, sent on `meta` and `done`, that the
 *   turn drew on meeting notes (it can be true when no note is cited, as in a catalog reply);
 * - `protocol: 1`: a v1 frame;
 * - `protocol: null`: a frame that is valid in both protocols and says nothing yet (a `sources`
 *   frame with an empty list). It must not decide which protocol a response speaks.
 */
export type ChatFrame =
  | { protocol: 2; event: StreamEvent; usesBsb?: boolean }
  | { protocol: 1; frame: LegacyFrame }
  | { protocol: null };

/** Splits the `usesBsb` flag off a `meta` or `done` frame, so the strict event schema still applies. */
function splitUsesBsb(raw: unknown): { value: unknown; usesBsb?: boolean } {
  if (typeof raw !== 'object' || raw === null || !('usesBsb' in raw)) return { value: raw };
  const { usesBsb, ...rest } = raw as Record<string, unknown>;
  const type = rest.type;
  if ((type === 'meta' || type === 'done') && typeof usesBsb === 'boolean') {
    return { value: rest, usesBsb };
  }
  return { value: raw };
}

export function parseChatFrame(raw: unknown): ChatFrame | null {
  const { value, usesBsb } = splitUsesBsb(raw);
  const event = streamEventSchema.safeParse(value);
  if (event.success) {
    if (event.data.type === 'sources' && event.data.sources.length === 0) return { protocol: null };
    return { protocol: 2, event: event.data, ...(usesBsb === undefined ? {} : { usesBsb }) };
  }
  const legacy = legacyFrameSchema.safeParse(raw);
  return legacy.success ? { protocol: 1, frame: legacy.data } : null;
}

export const chatFrameSchema: z.ZodType<ChatFrame, z.ZodTypeDef, unknown> = z
  .unknown()
  .transform((raw, ctx): ChatFrame => {
    const frame = parseChatFrame(raw);
    if (frame === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'not a chat frame' });
      return z.NEVER;
    }
    return frame;
  });

/** Reads the answer stream, yielding frames of either protocol; frames that are neither are skipped. */
export function readChatFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatFrame> {
  return readSseStream(body, chatFrameSchema);
}
