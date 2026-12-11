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
  | 'invalid_response'
  | 'refused'
  | 'truncated'
  | 'unexpected_stop';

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

/**
 * Returns the summary text from a parsed Messages API body, or throws without echoing the body.
 *
 * Text is accepted only from a reply that ended normally (`stop_reason: 'end_turn'`): the answer is
 * the joined `text` blocks, because with adaptive thinking the response can begin with an empty
 * `thinking` block, so `content[0]` is not the answer. Anything else is a fixed failure code and
 * any text in the body is discarded:
 *  - `refusal` -> `refused`;
 *  - `max_tokens` -> `truncated`, even with partial text, because a saved summary could not show
 *    that an action item was cut off (the transcript is still stored);
 *  - any other or missing stop reason (`pause_turn`, `tool_use`, ...) -> `unexpected_stop`;
 *  - `end_turn` with no non-blank text -> `invalid_response`.
 */
export function parseSummaryBody(body: unknown): string {
  if (typeof body !== 'object' || body === null) throw new SummaryError('invalid_response');
  const { content, stop_reason: stopReason } = body as { content?: unknown; stop_reason?: unknown };

  if (stopReason === 'refusal') throw new SummaryError('refused');
  if (stopReason === 'max_tokens') throw new SummaryError('truncated');
  if (stopReason !== 'end_turn') throw new SummaryError('unexpected_stop');

  const text = (Array.isArray(content) ? content : [])
    .map((block: unknown) => {
      if (typeof block !== 'object' || block === null) return '';
      const { type, text: blockText } = block as { type?: unknown; text?: unknown };
      return type === 'text' && typeof blockText === 'string' ? blockText : '';
    })
    .join('');
  if (text.trim().length > 0) return text;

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
      // Claude Haiku 5.5 rules: it thinks adaptively and thinking tokens count toward `max_tokens`, so
      // the cap leaves room for them; `effort: 'low'` keeps that short. Do not send temperature, top_p,
      // top_k (non-default values return 400) or an assistant prefill (400). The Messages API takes
      // `max_tokens`; the legacy `max_tokens_to_sample` is rejected.
      body: JSON.stringify({
        model: request.model,
        max_tokens: 2048,
        output_config: { effort: 'low' },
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
