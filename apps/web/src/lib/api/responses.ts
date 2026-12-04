import { NextResponse } from 'next/server';

function describeError(error: unknown): { code?: unknown; message?: unknown } {
  if (error instanceof Error) return { message: error.message };
  if (typeof error === 'object' && error !== null) {
    const { code, message } = error as Record<string, unknown>;
    return { code, message };
  }
  return { message: String(error) };
}

/**
 * Logs an unexpected server-side failure and returns a generic 500 response.
 *
 * Database and exception messages expose schema details, so they stay in the
 * server log. Only `code` and `message` are logged: PostgREST `details` can
 * contain row values (for example the conflicting email in a unique violation).
 */
export function internalErrorResponse(
  context: string,
  error: unknown,
  message = 'Something went wrong. Please try again.'
): NextResponse<{ error: string }> {
  console.error(`[api] ${context}`, describeError(error));
  return NextResponse.json({ error: message }, { status: 500 });
}

/** SQLSTATE of a PL/pgSQL `RAISE EXCEPTION '...'` without an explicit ERRCODE. */
const RAISED_EXCEPTION_CODE = 'P0001';

/**
 * Maps an RPC error to a response. Business rules raised by the function with
 * `RAISE EXCEPTION '<message>'` are written for users and return 409 with that message;
 * any other database error (constraints, permissions, connectivity) is logged and
 * returned as a generic 500.
 */
export function rpcErrorResponse(
  context: string,
  error: unknown,
  message?: string
): NextResponse<{ error: string }> {
  const { code, message: raised } = describeError(error);
  if (code === RAISED_EXCEPTION_CODE && typeof raised === 'string' && raised.trim()) {
    return NextResponse.json({ error: raised }, { status: 409 });
  }
  return internalErrorResponse(context, error, message);
}
