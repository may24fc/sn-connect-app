/**
 * The only place OpenAI model ids are written down. Every runtime call site reads `AI_MODELS`.
 *
 * Ids last checked against OpenAI's deprecations page on 2026-12-11:
 * https://platform.openai.com/docs/deprecations
 *
 * Scripts (`.mjs`) and Supabase Edge Functions (Deno) cannot import this package. Each keeps a local
 * constant that points back here, and `tests/lib/ai-model-ids.test.ts` fails if one drifts from this file
 * or if a known-deprecated id appears anywhere in tracked source. To rotate a model, see "Models" in
 * `docs/apps/web/api/ai.md`.
 */
export const AI_MODELS = {
  /** Classification, extraction, suggestions and short answers. Sent with `reasoning_effort: "none"`. */
  fast: 'gpt-6-luna',
  /** Long answers, summaries and synthesis. Rejects a custom `temperature`; sent with `reasoning_effort: "low"`. */
  strong: 'gpt-6.2-sol',
  /** Embeddings. Always requested with `dimensions: 1536` to match the `vector(1536)` columns. */
  embedding: 'text-embedding-3-small',
  /** Speech-to-text. Replaces OpenAI's Whisper model; the JSON response carries the transcript in `text`. */
  transcription: 'gpt-transcribe',
} as const;

export type AiModelKey = keyof typeof AI_MODELS;
export type AiModelId = (typeof AI_MODELS)[AiModelKey];
