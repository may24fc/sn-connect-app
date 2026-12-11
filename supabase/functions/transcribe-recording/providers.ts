// Production wiring of the two provider calls for `transcribe-recording`: which models are used and
// how each request is configured. `index.ts` imports these, so tests that inject `fetch` and the
// environment (tests/lib/edge-transcription.test.ts) exercise the same path as production.
//
// Free of Deno-only imports so Vitest can import it; the default environment reader finds `Deno`
// at call time.

import { requestSummary } from './summary.ts';
import { requestTranscription } from './transcription.ts';

// Must equal AI_MODELS.transcription in packages/ai/src/models.ts (Edge Functions run on Deno and cannot
// import the package; tests/lib/ai-model-ids.test.ts checks this).
export const TRANSCRIPTION_MODEL = 'gpt-transcribe';

// Claude Haiku 5.5 has no dated variant, so the id is used exactly as written.
// tests/lib/ai-model-ids.test.ts rejects retired and previous-generation Claude ids.
export const SUMMARY_MODEL = 'claude-haiku-5-5';

export interface ProviderOptions {
  /** Reads an environment variable. Defaults to `Deno.env.get`. */
  env?: (name: string) => string | undefined;
  /** Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

function defaultEnv(name: string): string | undefined {
  return (globalThis as { Deno?: { env: { get(key: string): string | undefined } } }).Deno?.env.get(
    name
  );
}

/** Throws `TranscriptionError` on any failure, so error text is never mistaken for a transcript. */
export function transcribeAudio(
  audioBytes: Uint8Array,
  filename: string,
  options: ProviderOptions = {}
): Promise<string> {
  return requestTranscription({
    apiKey: (options.env ?? defaultEnv)('OPENAI_API_KEY'),
    audioBytes,
    filename,
    model: TRANSCRIPTION_MODEL,
    timeoutMs: 300_000, // 5 minutes for large audio files
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
}

/** Throws `SummaryError` on any failure; the pipeline then stores no summary and no error text. */
export function generateSummary(
  transcript: string,
  options: ProviderOptions = {}
): Promise<string> {
  return requestSummary({
    apiKey: (options.env ?? defaultEnv)('ANTHROPIC_API_KEY'),
    transcript,
    model: SUMMARY_MODEL,
    timeoutMs: 60_000,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
}
