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

const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * Stands in for a caught error on a span while content capture is off. Error messages from the
 * model provider or the database often echo the prompt, the answer or a row, and LangWatch's
 * `withActiveSpan` copies `error.message` into the span status and records the exception
 * (message and stack) as an event. This carries a fixed message and, at most, the original
 * error's class name. The original stays reachable through `original` for the route's own
 * logging, and is never read by the tracer.
 */
export class TraceSanitizedError extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super('Error message withheld from traces (LANGWATCH_CAPTURE_CONTENT is off)');
    this.name =
      original instanceof Error && SAFE_ERROR_NAME.test(original.name) ? original.name : 'Error';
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
