import { TraceSanitizedError, traceErrorName } from './trace-content';

/**
 * What may be logged or traced about a caught error: an allow-listed class name, a SQLSTATE or
 * PostgREST code, and an HTTP status. Never the message, details, hint or stack: database and
 * provider messages can quote rows, prompts or answers. This holds even when
 * `LANGWATCH_CAPTURE_CONTENT` is on.
 */
export interface SafeErrorFields {
  name: string;
  code?: string;
  status?: number;
}

const CODE_PATTERN = /^[A-Za-z0-9_]{1,20}$/;

function read(error: unknown, key: string): unknown {
  return typeof error === 'object' && error !== null
    ? (error as Record<string, unknown>)[key]
    : undefined;
}

export function safeErrorFields(error: unknown): SafeErrorFields {
  const original = error instanceof TraceSanitizedError ? error.original : error;
  const fields: SafeErrorFields = { name: traceErrorName(original) };
  const code = read(original, 'code');
  if (typeof code === 'string' && CODE_PATTERN.test(code)) fields.code = code;
  const status = read(original, 'status');
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
    fields.status = status;
  }
  return fields;
}

/** Logs a failure as `[label] operation failed` with the safe fields only. */
export function logSafeError(label: string, operation: string, error: unknown): void {
  console.error(`[${label}] ${operation} failed`, safeErrorFields(error));
}

/**
 * The error to record on a span: the allow-listed class name with a message built from the safe
 * fields only, and no stack (a span exporter would otherwise ship the original's frames).
 */
export function safeErrorForSpan(error: unknown): Error {
  const { name, code, status } = safeErrorFields(error);
  const detail = [code, status].filter((part) => part !== undefined).join(' ');
  const safe = new Error(detail ? `${name} (${detail})` : name);
  safe.name = name;
  safe.stack = `${safe.name}: ${safe.message}`;
  return safe;
}

/** An error that carries only a fixed operation label and a code, safe to throw across modules. */
export class SafeOperationError extends Error {
  readonly code: string | undefined;

  constructor(operation: string, cause: unknown) {
    const { code } = safeErrorFields(cause);
    super(code ? `${operation} failed (${code})` : `${operation} failed`);
    this.name = 'SafeOperationError';
    this.code = code;
  }
}
