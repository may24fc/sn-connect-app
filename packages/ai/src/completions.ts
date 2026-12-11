import type OpenAI from 'openai';
import type { Stream } from 'openai/streaming';
import { AI_MODELS } from './models';

/**
 * Reasoning effort accepted by the GPT-6 models. `none` turns reasoning off, which keeps short output
 * caps usable for classification and extraction. The installed SDK's `ReasoningEffort` type predates
 * `none`, so request params are widened here rather than upgrading the SDK major.
 */
export type ReasoningEffortSetting = 'none' | 'low' | 'medium' | 'high';

type WithReasoningEffort<T> = Omit<T, 'reasoning_effort'> & {
  reasoning_effort?: ReasoningEffortSetting;
};

export type ChatCompletionRequest =
  WithReasoningEffort<OpenAI.Chat.ChatCompletionCreateParamsNonStreaming>;
export type ChatCompletionStreamRequest =
  WithReasoningEffort<OpenAI.Chat.ChatCompletionCreateParamsStreaming>;

/**
 * Sends a Chat Completions request whose params may carry `reasoning_effort: 'none'`.
 * This is the only place that bridges the widened param type to the SDK's narrower one; every
 * call site goes through it instead of casting on its own.
 */
export function createChatCompletion(
  client: OpenAI,
  params: ChatCompletionRequest,
  options?: OpenAI.RequestOptions
): Promise<OpenAI.Chat.ChatCompletion>;
export function createChatCompletion(
  client: OpenAI,
  params: ChatCompletionStreamRequest,
  options?: OpenAI.RequestOptions
): Promise<Stream<OpenAI.Chat.ChatCompletionChunk>>;
export function createChatCompletion(
  client: OpenAI,
  params: ChatCompletionRequest | ChatCompletionStreamRequest,
  options?: OpenAI.RequestOptions
): Promise<OpenAI.Chat.ChatCompletion | Stream<OpenAI.Chat.ChatCompletionChunk>> {
  return client.chat.completions.create(params as OpenAI.Chat.ChatCompletionCreateParams, options);
}

export interface ModelRequestOptions {
  /** Sampling temperature. Dropped when the model or its reasoning setting rejects it. */
  temperature?: number | undefined;
  /** Overrides the per-model default reasoning effort. */
  reasoningEffort?: ReasoningEffortSetting | undefined;
}

export interface ModelRequestParams {
  reasoning_effort?: ReasoningEffortSetting;
  temperature?: number;
}

/** Reasoning effort used when the caller does not choose one. Unknown ids are left to the API default. */
export function defaultReasoningEffort(model: string): ReasoningEffortSetting | undefined {
  if (model === AI_MODELS.fast) return 'none';
  if (model === AI_MODELS.strong) return 'low';
  return undefined;
}

/**
 * Builds the `reasoning_effort` and `temperature` params for a model so call sites cannot send a
 * combination it rejects: the strong model never gets a custom temperature, and the fast model only
 * keeps one while reasoning is `none`. Other ids keep the caller's temperature unchanged.
 *
 * Throws when asked for a setting the model rejects (the strong model cannot turn reasoning off),
 * rather than building a request that returns 400.
 */
export function modelRequestParams(
  model: string,
  options: ModelRequestOptions = {}
): ModelRequestParams {
  const effort = options.reasoningEffort ?? defaultReasoningEffort(model);
  if (model === AI_MODELS.strong && effort === 'none') {
    throw new Error(`${model} does not support reasoning_effort "none"; use "low" or higher`);
  }
  const allowsTemperature =
    model !== AI_MODELS.strong && (model !== AI_MODELS.fast || effort === 'none');
  return {
    ...(effort === undefined ? {} : { reasoning_effort: effort }),
    ...(options.temperature === undefined || !allowsTemperature
      ? {}
      : { temperature: options.temperature }),
  };
}
