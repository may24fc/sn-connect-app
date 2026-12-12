/**
 * Server-only rules for what LangWatch trace spans may carry. Traces leave the database's RLS, so
 * spans record metadata only (ids, counts, lengths, scores) unless content capture is explicitly
 * turned on.
 *
 * With capture off, no span field (attribute, input, output, status message or exception event)
 * may hold a value derived from user content, retrieved content, or model or provider output.
 * The only exceptions are a number, a boolean, a known enum label or a UUID, each validated here
 * or at the call site before it is set.
 */

/**
 * Only the exact value `true` enables content capture; `1`, `TRUE` and anything else stay off. It
 * is read on every call, never at module load. With it on, admin-only knowledge text is readable
 * by anyone with access to the LangWatch project.
 */
export function isTraceContentEnabled(): boolean {
  return process.env.LANGWATCH_CAPTURE_CONTENT === 'true';
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The value when it is a UUID, otherwise `null`. For ids that come from outside the code. */
export function traceUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value : null;
}

/** The value when it is a finite number, otherwise `null`. */
export function traceNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The error class names a span may carry. A name is a label only if it is in this fixed set; an
 * identifier-shaped name from a dependency is not, because it is still text the code did not write.
 * Each entry is the literal class (or `name`) used by the library named beside it:
 * - built-ins and the platform's abort error;
 * - `openai@4.104.0` `error.js`: these classes never set `name`, so it is always `Error` and only
 *   `constructor.name` tells them apart;
 * - `@supabase/postgrest-js@2.108.1` `PostgrestError`, which sets `name` (thrown only under
 *   `throwOnError()`, which this route does not use).
 */
const TRACEABLE_ERROR_NAMES: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'AbortError',
  'APIError',
  'APIConnectionError',
  'APIConnectionTimeoutError',
  'APIUserAbortError',
  'RateLimitError',
  'AuthenticationError',
  'BadRequestError',
  'NotFoundError',
  'PermissionDeniedError',
  'ConflictError',
  'UnprocessableEntityError',
  'InternalServerError',
  'PostgrestError',
  // Unified RAG failures: fixed messages, and a database or provider code at most.
  'RetrievalError',
  'SummaryLookupError',
  'CatalogError',
  'ProviderStreamError',
]);

/** The most specific allow-listed class name of an error, or `Error` when there is none. */
export function traceErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'Error';
  const candidates: Array<unknown> = [error.constructor?.name, error.name];
  for (const candidate of candidates) {
    if (
      typeof candidate === 'string' &&
      candidate !== 'Error' &&
      TRACEABLE_ERROR_NAMES.has(candidate)
    ) {
      return candidate;
    }
  }
  return 'Error';
}

/**
 * Stands in for a caught error on a span while content capture is off. Error messages from the
 * model provider or the database often echo the prompt, the answer or a row, and LangWatch's
 * `withActiveSpan` copies `error.message` into the span status and records the exception
 * (type, message and stack) as an event. This carries a fixed message and, at most, an
 * allow-listed class name. The original stays reachable through `original` for the route's own
 * logging, and is never read by the tracer.
 */
export class TraceSanitizedError extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super('Error message withheld from traces (LANGWATCH_CAPTURE_CONTENT is off)');
    this.name = traceErrorName(original);
    this.original = original;
  }
}

/** The error to put on a span: unchanged when content capture is on, otherwise sanitized. */
export function sanitizeErrorForTrace(error: unknown, captureContent: boolean): unknown {
  if (captureContent || error instanceof TraceSanitizedError) return error;
  return new TraceSanitizedError(error);
}

/** The error the route should log: the original behind a sanitized one, otherwise the error. */
export function unwrapTraceError(error: unknown): unknown {
  return error instanceof TraceSanitizedError ? error.original : error;
}
