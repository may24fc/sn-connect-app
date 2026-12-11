// Summary request and response validation for `transcribe-recording`.
//
// Kept free of Deno-only imports so Vitest can import it (tests/lib/edge-transcription.test.ts).
//
// The prompt contains the transcript, so a provider error body or a parser message can echo it.
// Nothing here reads, logs or stores either: a failure carries only a fixed code and, for HTTP
// failures, the status. The caller stores no summary (NULL) when this throws.

export type SummaryFailureCode =
  | 'not_configured'
  | 'request_failed'
  | 'http_error'
  | 'invalid_json'
  | 'invalid_response';

export class SummaryError extends Error {
  readonly code: SummaryFailureCode;
  readonly status: number | undefined;

  constructor(code: SummaryFailureCode, status?: number) {
    super(status === undefined ? `summary_${code}` : `summary_${code}_${status}`);
    this.name = 'SummaryError';
    this.code = code;
    this.status = status;
  }
}

const MAX_TRANSCRIPT_CHARS_IN_PROMPT = 10_000;

/** Returns the summary text from a parsed Messages API body, or throws without echoing the body. */
export function parseSummaryBody(body: unknown): string {
  if (typeof body === 'object' && body !== null && 'content' in body) {
    const { content } = body as { content: unknown };
    const first: unknown = Array.isArray(content) ? content[0] : undefined;
    if (typeof first === 'object' && first !== null && 'text' in first) {
      const { text } = first as { text: unknown };
      if (typeof text === 'string' && text.trim().length > 0) return text;
    }
  }
  throw new SummaryError('invalid_response');
}

export interface SummaryRequest {
  apiKey: string | undefined;
  transcript: string;
  model: string;
  timeoutMs: number;
  /** Injectable for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/** Asks Claude for a short summary and returns it, or throws `SummaryError`. */
export async function requestSummary(request: SummaryRequest): Promise<string> {
  if (!request.apiKey) throw new SummaryError('not_configured');

  const prompt = `Summarize the following stand-up meeting transcript in 3-5 bullet points. Focus on key decisions, blockers, and action items:\n\n${request.transcript.slice(0, MAX_TRANSCRIPT_CHARS_IN_PROMPT)}`;

  let response: Response;
  try {
    response = await (request.fetchImpl ?? fetch)('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': request.apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: request.model,
        // The Messages API takes `max_tokens`; the legacy `max_tokens_to_sample` is rejected.
        max_tokens: 1024,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(request.timeoutMs),
    });
  } catch {
    throw new SummaryError('request_failed');
  }

  // The body of a failed response is never read: it can echo the prompt.
  if (!response.ok) throw new SummaryError('http_error', response.status);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new SummaryError('invalid_json', response.status);
  }
  return parseSummaryBody(body);
}
