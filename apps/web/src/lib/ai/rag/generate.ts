import { logSafeError } from '@/lib/observability/safe-error';
import {
  AI_MODELS,
  type ChatMessage,
  type ChatStreamEvent,
  type CompletionStreamOptions,
  completeJson,
  completeText,
  streamCompletion,
} from '@hr-portal/ai';
import { buildCitationRecords, validateCitations } from './citations';
import { INTENT_JSON_SCHEMA, type IntentModelCall, intentModelSchema } from './intent';
import { escapeInlineMarkdown } from './markdown-escape';
import { type ModelGate, guardedModelCall } from './model-gate';
import { PLANNER_MAX_TOKENS, type PlannerModelCall } from './planner';
import type { ChatMessages } from './prompt';
import { type StreamEvent, streamErrorEvent } from './stream-events';
import type { TextCall } from './summarize';
import type { CitationRecord, ContextSource } from './types';

/**
 * Generation (D11, D13). The strong tier writes answers and the reduce; the fast tier classifies
 * and runs map passes. Deltas stream raw; markers are validated once at the end and the client
 * gets `citations-final`.
 */

export const ANSWER_MAX_TOKENS = 4_096;
export const MAP_MAX_TOKENS = 1_200;
export const INTENT_MAX_TOKENS = 400;
/** Server-authored text is sent as deltas of at most this many characters. */
const DELTA_CHUNK = 4_000;

export type StreamFn = (options: CompletionStreamOptions) => AsyncGenerator<ChatStreamEvent>;

/** Splits our message list into `streamCompletion`'s separate system prompt and turns. */
export function toCompletionInput(messages: ChatMessages): {
  systemPrompt: string;
  messages: Array<ChatMessage>;
} {
  const system = messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n');
  return {
    systemPrompt: system,
    messages: messages
      .filter((message) => message.role === 'user')
      .map((message) => ({ role: 'user', content: message.content })),
  };
}

/**
 * B2 (re-check): no SDK retries on any RAG request. A retry would resend the prompt (note text
 * included) after the gate passed, without passing it again. This layer doesn't retry either, so
 * every request that leaves is one that just passed its gate.
 */
export const RAG_MAX_RETRIES = 0;

/** The intent call on the fast tier, as `classifyIntent` expects it. */
export const fastIntentCall: IntentModelCall = async (messages, { signal }) => {
  const input = toCompletionInput(messages);
  const { value } = await completeJson({
    ...input,
    schemaName: INTENT_JSON_SCHEMA.name,
    jsonSchema: INTENT_JSON_SCHEMA.schema as unknown as Record<string, unknown>,
    parse: (raw) => intentModelSchema.parse(raw),
    model: AI_MODELS.fast,
    maxTokens: INTENT_MAX_TOKENS,
    signal,
    maxRetries: RAG_MAX_RETRIES,
  });
  return value;
};

/**
 * The follow-up planner on the fast tier (plan §4.4). The schema is built per turn (its `refs`
 * enum is the labels offered this turn); `runPlanner` validates the reply with the Zod mirror, so
 * the parse here only passes it through.
 */
export const fastPlannerCall: PlannerModelCall = async (messages, { signal, schema }) => {
  const { value } = await completeJson<unknown>({
    ...toCompletionInput(messages),
    schemaName: schema.name,
    jsonSchema: schema.schema,
    parse: (raw) => raw,
    model: AI_MODELS.fast,
    maxTokens: PLANNER_MAX_TOKENS,
    signal,
    maxRetries: RAG_MAX_RETRIES,
  });
  return value;
};

/** A map pass on the fast tier (reasoning off by the model policy). */
export const fastMapCall: TextCall = async (messages, { signal }) => {
  const { text } = await completeText({
    ...toCompletionInput(messages),
    model: AI_MODELS.fast,
    maxTokens: MAP_MAX_TOKENS,
    signal,
    maxRetries: RAG_MAX_RETRIES,
  });
  return text;
};

export interface GenerateOptions {
  messages: ChatMessages;
  /** The sources sent this turn; their numbers are the only valid markers. */
  sources: ReadonlyArray<ContextSource>;
  signal?: AbortSignal;
  stream?: StreamFn;
  maxTokens?: number;
  /**
   * Server-written text that replaces a completed answer with no valid citation. Every answer
   * prompt asks for citations, so an uncited answer can't be checked against a source: it is
   * treated as an abstention (live eval finding).
   */
  uncitedReply?: string;
  /**
   * B2: the final gate, run inside the request step (`guardedModelCall`) after every yield and
   * await. False withholds the request: no source text reaches the provider.
   */
  beforeRequest?: ModelGate;
  /** Server-written text that replaces anything streamed when `beforeRequest` withholds. */
  withheldReply?: string;
}

export interface GenerateOutcome {
  status: 'complete' | 'aborted' | 'error';
  /** The cleaned answer (invalid markers removed). */
  text: string;
  valid: Array<number>;
  removed: Array<number>;
  removedCount: number;
  markerCount: number;
  citations: Array<CitationRecord>;
  /** The answer had no valid citation and was replaced by `uncitedReply`. */
  uncited: boolean;
  /** `beforeRequest` withheld the request; the text is `withheldReply`. */
  withheld: boolean;
  usage: { inputTokens: number; outputTokens: number };
  model: string;
}

/**
 * Streams the answer on the strong tier. Yields `delta` events, then `citations-final` (or an
 * `error` event with a fixed message). Provider error text is never forwarded.
 */
export async function* generateAnswer(
  options: GenerateOptions
): AsyncGenerator<StreamEvent, GenerateOutcome> {
  const model = AI_MODELS.strong;
  const { raw, usage, failed, finished, withheld } = yield* readProviderStream(options, model);

  const aborted = options.signal?.aborted === true;
  if (withheld && !aborted) {
    // No request was made. The reply replaces anything already shown (a preface).
    const text = options.withheldReply ?? WITHHELD_REPLY;
    yield { type: 'citations-final', valid: [], removed: [], replaceText: text };
    return {
      status: 'complete',
      text,
      valid: [],
      removed: [],
      removedCount: 0,
      markerCount: 0,
      citations: [],
      uncited: false,
      withheld: true,
      usage,
      model,
    };
  }
  const checked = validateCitations(
    raw,
    options.sources.map((source) => source.n)
  );
  // A stream that ends without the provider's `done` was cut off: it is an error, not an answer.
  const status: GenerateOutcome['status'] = aborted
    ? 'aborted'
    : failed || !finished
      ? 'error'
      : 'complete';
  const removed = reportableRemoved(checked.removed);
  if (status !== 'complete') {
    yield streamErrorEvent(aborted ? 'aborted' : 'unavailable');
    // A failed or aborted turn has no final answer text (TurnOutcome contract): the partial
    // deltas the client already saw are discarded, never persisted.
    return {
      status,
      text: '',
      valid: [],
      removed,
      removedCount: checked.removedCount,
      markerCount: checked.markerCount,
      citations: [],
      uncited: false,
      withheld: false,
      usage,
      model,
    };
  }
  if (checked.valid.length === 0 && options.uncitedReply !== undefined) {
    // The client replaces the streamed text with this; only the server text is persisted.
    yield { type: 'citations-final', valid: [], removed, replaceText: options.uncitedReply };
    return {
      status,
      text: options.uncitedReply,
      valid: [],
      removed,
      removedCount: checked.removedCount,
      markerCount: checked.markerCount,
      citations: [],
      uncited: true,
      withheld: false,
      usage,
      model,
    };
  }
  yield { type: 'citations-final', valid: checked.valid, removed };
  return {
    status,
    text: checked.text,
    valid: checked.valid,
    removed,
    removedCount: checked.removedCount,
    markerCount: checked.markerCount,
    citations: buildCitationRecords(checked.valid, [...options.sources]),
    uncited: false,
    withheld: false,
    usage,
    model,
  };
}

/** The most removed numbers a `citations-final` frame reports (the schema's cap). */
export const MAX_REPORTED_REMOVED = 200;

/**
 * Removed numbers as the frame can carry them: safe integers only (a 400-digit marker parses to
 * Infinity), at most MAX_REPORTED_REMOVED. `removedCount` keeps the true total for metrics.
 */
function reportableRemoved(removed: ReadonlyArray<number>): Array<number> {
  return removed.filter(Number.isSafeInteger).slice(0, MAX_REPORTED_REMOVED);
}

/**
 * A failed or cut-off provider stream, carrying only the provider's HTTP status and code (or the
 * finish reason) so production logs say why an answer failed without any prompt or answer text.
 */
export class ProviderStreamError extends Error {
  readonly code: string | undefined;
  readonly status: number | undefined;
  constructor(code: string | undefined, status?: number) {
    super('Provider stream failed');
    this.name = 'ProviderStreamError';
    this.code = code;
    this.status = status;
  }
}

interface ProviderRead {
  raw: string;
  usage: { inputTokens: number; outputTokens: number };
  failed: boolean;
  /** The provider sent `done`. */
  finished: boolean;
  /** The final gate withheld the request (B2). */
  withheld: boolean;
}

/** Shown when a source failed the final gate before the request. */
export const WITHHELD_REPLY =
  'A meeting note this answer needed is no longer available to you, so I stopped before answering. Ask again to search what is available now.';

/** Forwards the provider's text as deltas and reports how the stream ended. */
async function* readProviderStream(
  options: GenerateOptions,
  model: string
): AsyncGenerator<StreamEvent, ProviderRead> {
  const stream = options.stream ?? streamCompletion;
  const read: ProviderRead = {
    raw: '',
    usage: { inputTokens: 0, outputTokens: 0 },
    failed: false,
    finished: false,
    withheld: false,
  };
  const input = {
    ...toCompletionInput(options.messages),
    model,
    maxTokens: options.maxTokens ?? ANSWER_MAX_TOKENS,
    ...(options.signal ? { signal: options.signal } : {}),
    maxRetries: RAG_MAX_RETRIES,
  };
  // B2: the gate and the request are one step. `next()` runs the stream's body up to the
  // provider call, so the request starts on the gate's verdict with nothing awaited in between.
  const started = await guardedModelCall(options.beforeRequest, () => {
    const events = stream(input);
    return { events, first: events.next() };
  });
  if (!started.ok) {
    read.withheld = true;
    return read;
  }
  for await (const event of resumeStream(started.value.events, started.value.first)) {
    if (event.type === 'text_delta') {
      read.raw += event.text;
      for (const piece of splitText(event.text)) yield { type: 'delta', text: piece };
    } else if (event.type === 'done') {
      read.usage = event.usage;
      // Only a normal stop is a complete answer: `length` (truncated) or `content_filter` is
      // an error. The production adapter always reports the reason (#5, round 2).
      read.finished = event.finishReason === undefined || event.finishReason === 'stop';
      if (!read.finished) {
        logSafeError(
          'unified_rag',
          `generate ${model}`,
          new ProviderStreamError(event.finishReason)
        );
      }
    } else if (event.type === 'error') {
      read.failed = true;
      if (options.signal?.aborted !== true) {
        logSafeError(
          'unified_rag',
          `generate ${model}`,
          new ProviderStreamError(event.code, event.status)
        );
      }
      break;
    }
  }
  return read;
}

/** The stream after its first `next()`; closing it (break, consumer stop) closes the provider. */
async function* resumeStream<T>(
  events: AsyncGenerator<T>,
  first: Promise<IteratorResult<T>>
): AsyncGenerator<T> {
  try {
    const head = await first;
    if (head.done) return;
    yield head.value;
    yield* events;
  } finally {
    await events.return(undefined);
  }
}

/** Splits server-authored text into delta-sized pieces. */
export function splitText(text: string): Array<string> {
  if (text.length <= DELTA_CHUNK) return text ? [text] : [];
  const pieces: Array<string> = [];
  for (let i = 0; i < text.length; i += DELTA_CHUNK) pieces.push(text.slice(i, i + DELTA_CHUNK));
  return pieces;
}

/** Server-authored text (catalog, refusals, abstentions) as delta events. */
export function* fixedAnswer(text: string): Generator<StreamEvent> {
  for (const piece of splitText(text)) yield { type: 'delta', text: piece };
  yield { type: 'citations-final', valid: [], removed: [] };
}

export const CHITCHAT_REPLY =
  'Hi! Ask me about company documents, policies or approved meeting notes, ask what I can see, or ask me to summarize a document by its title.';

export const OUT_OF_SCOPE_REPLY =
  "That's outside what I can help with. I answer questions from company documents and approved meeting notes. Try asking about a policy, a procedure or a meeting.";

/**
 * D14: a helpful abstention instead of the blanket refusal. Titles are escaped to literal text
 * (S2: no links, autolinks or formatting from a title); the question is not echoed.
 */
export function abstentionAnswer(closestTitles: ReadonlyArray<string>): string {
  const closest = [
    ...new Set(
      closestTitles.map((title) => {
        // Straight quotes become apostrophes so a title can't close the quotes around it.
        const flat = title.replace(/\s+/g, ' ').replace(/"/g, "'").trim();
        return escapeInlineMarkdown(flat.length > 120 ? `${flat.slice(0, 119)}…` : flat);
      })
    ),
  ]
    .filter(Boolean)
    .slice(0, 3);
  const parts = ["I couldn't find an answer to that in the sources you can access."];
  if (closest.length > 0) {
    parts.push(`The closest matches were: ${closest.map((title) => `"${title}"`).join(', ')}.`);
  }
  parts.push(
    'Try naming the document or meeting, using the words it would use, or ask what documents are available.'
  );
  return parts.join(' ');
}
