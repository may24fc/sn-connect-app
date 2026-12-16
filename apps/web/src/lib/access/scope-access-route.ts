import type { ScopeAccessPerson, ScopeAccessSaveReceipt } from '@/lib/access/scope-access-people';
import { internalErrorResponse } from '@/lib/api/responses';
import { NextResponse } from 'next/server';
import { z } from 'zod';

/**
 * The PUT half of the scope-only access routes (UHP modules, CRM trackers). Each route
 * checks the caller's admin role itself, then hands over here with a callback that runs
 * its set RPC through the RLS-scoped client. Mirrors the marketing PUT
 * (`app/api/marketing/access-grants/route.ts`) without per-scope flags.
 */

export const SCOPE_ACCESS_STALE_MESSAGE =
  "Someone else changed this person's access. Review it and save again.";

/** RPC business results that are not a success, as HTTP responses. */
const SET_SCOPES_ERRORS: Record<string, { status: number; error: string }> = {
  stale: { status: 409, error: SCOPE_ACCESS_STALE_MESSAGE },
  invalid_request: { status: 400, error: 'Invalid request body' },
  unknown_scope: { status: 400, error: 'One of the selected areas is not available.' },
  ineligible_user: { status: 422, error: "This person can't be given access." },
  user_not_found: { status: 404, error: 'User not found' },
};

/**
 * Database errors meaning another writer got there first, so nothing was written: a
 * unique violation (a concurrent insert won the index), a deadlock with a direct write on
 * the same row (Postgres aborted this transaction), or `55000` from the grant-row trigger
 * (the row was already revoked or otherwise changed under this write; migration
 * 20261216300000).
 */
export const CONFLICT_CODES = new Set(['23505', '40P01', '55000']);

/** The write triggers' refusal of a caller that is not an admin or a trusted server role. */
export const PERMISSION_DENIED_CODE = '42501';

const setScopesResultSchema = z.union([
  z.object({ error: z.string() }),
  z.object({ version: z.string(), scopes: z.array(z.string()) }),
]);

/** `?view=`: absent selects the legacy per-scope list, `people` the access manager view. */
const viewSchema = z.enum(['people']).optional();

export function parseAccessView(
  searchParams: URLSearchParams
): { ok: true; view: 'people' | 'legacy' } | { ok: false; response: NextResponse } {
  const raw = searchParams.get('view');
  const parsed = viewSchema.safeParse(raw ?? undefined);
  if (!parsed.success) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Invalid view' }, { status: 400 }),
    };
  }
  return { ok: true, view: parsed.data ?? 'legacy' };
}

/**
 * A database error from a retained per-scope POST or DELETE, as a response: another
 * writer winning (`CONFLICT_CODES`) is 409, a permission refusal is 403, and anything else
 * is a generic 500 logged by code only (a 23505 detail, for one, contains ids).
 */
export function legacyWriteErrorResponse(
  context: string,
  error: { code?: string } | null
): NextResponse {
  if (error?.code === PERMISSION_DENIED_CODE) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  if (error?.code && CONFLICT_CODES.has(error.code)) {
    return NextResponse.json(
      { error: SCOPE_ACCESS_STALE_MESSAGE, code: 'conflict' },
      { status: 409 }
    );
  }
  return internalErrorResponse(context, { code: error?.code ?? 'unknown' });
}

/** A thrown value's code (a PostgREST error's SQLSTATE), never its message or details. */
export function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : 'exception';
}

/** `{ userId, expectedVersion, scopes }`, strict, with distinct scopes from `values`. */
export function setScopesBodySchema<const TValues extends readonly [string, ...Array<string>]>(
  values: TValues
) {
  return z
    .object({
      userId: z
        .string()
        .uuid('User id must be a valid UUID')
        .transform((value) => value.toLowerCase()),
      expectedVersion: z
        .string()
        .regex(/^[0-9a-f]{32}$/, 'Version must be a 32-character hex token'),
      scopes: z
        .array(z.enum(values))
        .max(values.length)
        .refine(
          (scopes) => new Set(scopes).size === scopes.length,
          'Each scope can appear only once'
        ),
    })
    .strict();
}

interface RpcOutcome {
  data: unknown;
  error: { code?: string } | null;
}

/**
 * Validates the body, runs the set RPC, and maps its result. A success returns 200
 * `{ data: { receipt, person } }`: `receipt` is what the transaction committed; `person`
 * is re-read afterwards for display only, and is null if that read fails (the save still
 * succeeded). Errors are logged by code only, never with the body or any person data.
 */
export async function handleSetScopesPut<
  const TValues extends readonly [string, ...Array<string>],
>(options: {
  request: Request;
  scopeValues: TValues;
  logContext: string;
  callRpc: (input: {
    userId: string;
    expectedVersion: string;
    scopes: Array<TValues[number]>;
  }) => PromiseLike<RpcOutcome>;
  loadPerson: (userId: string) => Promise<ScopeAccessPerson<TValues[number]> | null>;
}): Promise<NextResponse> {
  const { request, scopeValues, logContext, callRpc, loadPerson } = options;

  const parsed = setScopesBodySchema(scopeValues).safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const payload = parsed.data;
  const { data: rpcData, error: rpcError } = await callRpc({
    userId: payload.userId,
    expectedVersion: payload.expectedVersion,
    scopes: payload.scopes,
  });

  if (rpcError) {
    if (rpcError.code === PERMISSION_DENIED_CODE) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (rpcError.code && CONFLICT_CODES.has(rpcError.code)) {
      return NextResponse.json(
        { error: SCOPE_ACCESS_STALE_MESSAGE, code: 'stale' },
        { status: 409 }
      );
    }
    return internalErrorResponse(`${logContext}_set_failed`, { code: rpcError.code });
  }

  const result = setScopesResultSchema.safeParse(rpcData);
  if (!result.success) {
    return internalErrorResponse(`${logContext}_set_unexpected_result`, {
      code: 'unexpected_result',
    });
  }

  if ('error' in result.data) {
    const mapped = SET_SCOPES_ERRORS[result.data.error];
    if (!mapped) {
      return internalErrorResponse(`${logContext}_set_failed`, { code: 'unknown_rpc_error' });
    }
    return NextResponse.json(
      { error: mapped.error, code: result.data.error },
      { status: mapped.status }
    );
  }

  // Committed. Nothing below may turn this into a failure.
  const allowed = new Set<string>(scopeValues);
  const receipt: ScopeAccessSaveReceipt<TValues[number]> = {
    userId: payload.userId,
    version: result.data.version,
    grants: result.data.scopes
      .filter((scope): scope is TValues[number] => allowed.has(scope))
      .map((scopeId) => ({ scopeId })),
  };

  let person: ScopeAccessPerson<TValues[number]> | null = null;
  try {
    person = await loadPerson(payload.userId);
  } catch (error) {
    console.error(`[api] ${logContext}_person_reload_failed`, { code: errorCode(error) });
  }

  return NextResponse.json({ data: { receipt, person } });
}
