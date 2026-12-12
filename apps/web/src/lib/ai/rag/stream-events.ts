import { z } from 'zod';

/**
 * The unified chat v2 stream protocol: one discriminated union shared by the server encoder and
 * the client reader. Every frame is one SSE `data:` line holding a JSON event.
 *
 * Error messages are fixed strings chosen by the server (see STREAM_ERROR_MESSAGES); they never
 * carry upstream text, prompts or source content.
 */

export const RAG_INTENTS = [
  'lookup',
  'summarize',
  'catalog',
  'compare',
  'performance',
  'chitchat',
  'out_of_scope',
] as const;
export const ragIntentSchema = z.enum(RAG_INTENTS);
export type RagIntent = z.infer<typeof ragIntentSchema>;

export const SOURCE_KINDS = ['knowledge', 'bsb', 'performance'] as const;
export const sourceKindSchema = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof sourceKindSchema>;

const uuid = z.string().uuid();

export const streamSourceSchema = z
  .object({
    n: z.number().int().min(1).max(200),
    kind: sourceKindSchema,
    sourceId: uuid,
    title: z.string().max(300),
    // S4: no excerpt field. Source text reaches the client only inside a model answer, never as
    // a raw preview, so a question worded to miss the PII rules can't surface a private field.
    /** Where the cited text sits in the source, for the reader; never a URL. */
    locator: z.string().max(120),
  })
  .strict();
export type StreamSource = z.infer<typeof streamSourceSchema>;

export const STREAM_ERROR_CODES = [
  'rate_limited',
  'unavailable',
  'timeout',
  'aborted',
  'internal',
] as const;

export const STREAM_ERROR_MESSAGES: Record<(typeof STREAM_ERROR_CODES)[number], string> = {
  rate_limited: 'Too many requests. Please wait a moment and try again.',
  unavailable: 'The assistant is unavailable right now. Please try again later.',
  timeout: 'The answer took too long. Please try again.',
  aborted: 'The answer was stopped.',
  internal: 'Something went wrong while answering. Please try again.',
};

export const STATUS_PHASES = ['searching', 'checking', 'reading', 'writing'] as const;

export const streamEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('meta'),
      threadId: uuid,
      turnId: uuid,
      intent: ragIntentSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('status'),
      phase: z.enum(STATUS_PHASES),
      label: z.string().max(120),
    })
    .strict(),
  z
    .object({
      type: z.literal('sources'),
      sources: z.array(streamSourceSchema).max(50),
    })
    .strict(),
  z.object({ type: z.literal('delta'), text: z.string().max(10_000) }).strict(),
  z
    .object({
      type: z.literal('citations-final'),
      valid: z.array(z.number().int().min(1)).max(200),
      removed: z.array(z.number().int()).max(200),
      /**
       * Set when the answer had no valid citation: the client discards the streamed text and
       * shows this server-written abstention instead (it is what the server persists).
       */
      replaceText: z.string().max(2_000).optional(),
    })
    .strict(),
  /**
   * Sent only after the turn and its answer were committed (B1), with the `meta` turn id. On a
   * persistence failure the stream ends with an `error` frame instead. `usesBsb` is true when
   * meeting-note content reached the answer, cited or not (catalog titles and summary options
   * included).
   */
  z
    .object({ type: z.literal('done'), threadId: uuid, turnId: uuid, usesBsb: z.boolean() })
    .strict(),
  z
    .object({
      type: z.literal('error'),
      code: z.enum(STREAM_ERROR_CODES),
      message: z.string().max(200),
    })
    .strict(),
]);
export type StreamEvent = z.infer<typeof streamEventSchema>;

/** Encodes one event as an SSE frame. Validates first, so the server can't emit a bad frame. */
export function encodeStreamEvent(event: StreamEvent): string {
  const parsed = streamEventSchema.parse(event);
  return `data: ${JSON.stringify(parsed)}\n\n`;
}

/** The error frame for a code, always with the fixed message. */
export function streamErrorEvent(code: (typeof STREAM_ERROR_CODES)[number]): StreamEvent {
  return { type: 'error', code, message: STREAM_ERROR_MESSAGES[code] };
}

/**
 * Parses one SSE `data:` payload. Returns null for anything that isn't a valid v2 event, so the
 * client can keep reading v1 `content` frames until PR6.
 */
export function parseStreamEvent(payload: string): StreamEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    return null;
  }
  const result = streamEventSchema.safeParse(json);
  return result.success ? result.data : null;
}
