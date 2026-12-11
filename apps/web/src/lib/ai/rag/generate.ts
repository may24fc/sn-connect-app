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
import { type ChatMessages, neutralizeTitle } from './prompt';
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
  const stream = options.stream ?? streamCompletion;
  const model = AI_MODELS.strong;
  let raw = '';
  let usage = { inputTokens: 0, outputTokens: 0 };
  let failed = false;

  for await (const event of stream({
    ...toCompletionInput(options.messages),
    model,
    maxTokens: options.maxTokens ?? ANSWER_MAX_TOKENS,
    ...(options.signal ? { signal: options.signal } : {}),
  })) {
    if (event.type === 'text_delta') {
      raw += event.text;
      for (const piece of splitText(event.text)) yield { type: 'delta', text: piece };
    } else if (event.type === 'done') {
      usage = event.usage;
    } else if (event.type === 'error') {
      failed = true;
      break;
    }
  }

  const aborted = options.signal?.aborted === true;
  const checked = validateCitations(
    raw,
    options.sources.map((source) => source.n)
  );
  const status: GenerateOutcome['status'] = aborted ? 'aborted' : failed ? 'error' : 'complete';
  if (status === 'complete') {
    yield { type: 'citations-final', valid: checked.valid, removed: checked.removed };
  } else {
    yield streamErrorEvent(aborted ? 'aborted' : 'unavailable');
  }
  return {
    status,
    text: checked.text,
    valid: checked.valid,
    removed: checked.removed,
    removedCount: checked.removedCount,
    markerCount: checked.markerCount,
    citations: buildCitationRecords(checked.valid, [...options.sources]),
    usage,
    model,
  };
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
 * D14: a helpful abstention instead of the blanket refusal. Titles are neutralized; the
 * question is not echoed (it can carry anything).
 */
export function abstentionAnswer(closestTitles: ReadonlyArray<string>): string {
  const closest = [...new Set(closestTitles.map(neutralizeTitle))].slice(0, 3);
  const parts = ["I couldn't find an answer to that in the sources you can access."];
  if (closest.length > 0) {
    parts.push(`The closest matches were: ${closest.map((title) => `"${title}"`).join(', ')}.`);
  }
  parts.push(
    'Try naming the document or meeting, using the words it would use, or ask what documents are available.'
  );
  return parts.join(' ');
}
