// Transcription request, response validation and failure handling for `transcribe-recording`.
//
// Kept free of Deno-only imports so Vitest can import it (tests/lib/edge-transcription.test.ts).
//
// Provider bodies, parser messages and transport error messages can contain transcript text or other
// content, so nothing here ever reads, logs or stores them. A failure carries only a fixed code and,
// for HTTP failures, the status.

export type TranscriptionFailureCode =
  | 'not_configured'
  | 'request_failed'
  | 'http_error'
  | 'invalid_json'
  | 'invalid_response';

export class TranscriptionError extends Error {
  readonly code: TranscriptionFailureCode;
  readonly status: number | undefined;

  constructor(code: TranscriptionFailureCode, status?: number) {
    super(status === undefined ? `transcription_${code}` : `transcription_${code}_${status}`);
    this.name = 'TranscriptionError';
    this.code = code;
    this.status = status;
  }
}

/** Fields safe to log or audit for a failure: error type, plus the fixed code and status when known. */
export function failureFields(error: unknown): {
  error_type: string;
  error_code?: TranscriptionFailureCode;
  http_status?: number;
} {
  if (error instanceof TranscriptionError) {
    return {
      error_type: error.name,
      error_code: error.code,
      ...(error.status === undefined ? {} : { http_status: error.status }),
    };
  }
  return { error_type: error instanceof Error ? error.name : 'unknown' };
}

/** Returns the transcript from a parsed JSON response body, or throws without echoing the body. */
export function parseTranscriptionBody(body: unknown): string {
  if (typeof body === 'object' && body !== null && 'text' in body) {
    const { text } = body as { text: unknown };
    if (typeof text === 'string') return text;
  }
  throw new TranscriptionError('invalid_response');
}

export interface TranscriptionRequest {
  apiKey: string | undefined;
  audioBytes: Uint8Array;
  filename: string;
  model: string;
  timeoutMs: number;
  /** Injectable for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/** Sends audio to the transcription endpoint and returns the transcript, or throws `TranscriptionError`. */
export async function requestTranscription(request: TranscriptionRequest): Promise<string> {
  if (!request.apiKey) throw new TranscriptionError('not_configured');

  const formData = new FormData();
  formData.append(
    'file',
    new Blob([request.audioBytes as BlobPart], { type: 'audio/mpeg' }),
    request.filename
  );
  formData.append('model', request.model);

  let response: Response;
  try {
    response = await (request.fetchImpl ?? fetch)(
      'https://api.openai.com/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${request.apiKey}` },
        body: formData,
        signal: AbortSignal.timeout(request.timeoutMs),
      }
    );
  } catch {
    throw new TranscriptionError('request_failed');
  }

  // The body of a failed response is never read: it can echo the request.
  if (!response.ok) throw new TranscriptionError('http_error', response.status);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new TranscriptionError('invalid_json', response.status);
  }
  return parseTranscriptionBody(body);
}

export interface TranscriptionPipeline {
  transcribe(): Promise<string>;
  summarize(transcript: string): Promise<string>;
  persist(transcript: string, summary: string): Promise<void>;
  /** Runs on any failure, before the error is rethrown. Must not log or store the error message. */
  recordFailure(error: unknown): Promise<void>;
}

/**
 * Transcribes, truncates, summarizes and stores a recording. A failure at any step goes to
 * `recordFailure` and is rethrown, so error text is never summarized or saved as a transcript.
 */
export async function runTranscriptionPipeline(
  pipeline: TranscriptionPipeline,
  maxTranscriptLength: number
): Promise<{ transcriptLength: number; hasSummary: boolean }> {
  try {
    let transcript = await pipeline.transcribe();

    if (transcript.length > maxTranscriptLength) {
      console.warn(
        `Transcript truncated from ${transcript.length} to ${maxTranscriptLength} chars`
      );
      transcript = transcript.slice(0, maxTranscriptLength);
    }

    const summary = await pipeline.summarize(transcript);
    await pipeline.persist(transcript, summary);
    return { transcriptLength: transcript.length, hasSummary: summary.length > 0 };
  } catch (error) {
    await pipeline.recordFailure(error);
    throw error;
  }
}
