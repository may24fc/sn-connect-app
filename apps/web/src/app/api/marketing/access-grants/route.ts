import { getMarketingAuthedContext, isMarketingAdmin } from '@/app/api/marketing/_lib';
import {
  type MarketingAccessPerson,
  type MarketingAccessSaveReceipt,
  loadMarketingAccessPeople,
} from '@/app/api/marketing/access-grants/_people';
import { internalErrorResponse } from '@/lib/api/responses';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/**
 * Marketing (Ad Spend) access grants, admin only.
 *
 * - GET: the people view (every active platform and everyone holding a grant on one).
 * - PUT: sets one person's full set of platform grants in one transaction.
 *
 * Every write goes through `set_marketing_access_grants`; the per-platform POST and
 * DELETE were removed once the access manager stopped using them (nothing else did).
 */

/** UUIDs are compared and stored lowercase, so case never defeats the duplicate check. */
const uuid = (message: string) =>
  z
    .string()
    .uuid(message)
    .transform((value) => value.toLowerCase());

/** One person's full set of grants on active platforms. `grants: []` removes all of them. */
const setGrantsSchema = z
  .object({
    userId: uuid('User id must be a valid UUID'),
    expectedVersion: z.string().regex(/^[0-9a-f]{32}$/, 'Version must be a 32-character hex token'),
    grants: z
      .array(
        z
          .object({
            platformId: uuid('Platform id must be a valid UUID'),
            canSubmit: z.boolean(),
            canViewOverview: z.boolean(),
          })
          .strict()
      )
      .max(100, 'At most 100 platforms per save')
      .refine(
        (grants) => new Set(grants.map((grant) => grant.platformId)).size === grants.length,
        'Each platform can appear only once'
      ),
  })
  .strict();

const setGrantsResultSchema = z.union([
  z.object({ error: z.string() }),
  z.object({
    version: z.string(),
    grants: z.array(
      z.object({ platform_id: z.string(), can_submit: z.boolean(), can_view_overview: z.boolean() })
    ),
  }),
]);

const STALE_MESSAGE = "Someone else changed this person's access. Review it and save again.";

/** RPC business results that are not a success, as HTTP responses. */
const SET_GRANTS_ERRORS: Record<string, { status: number; error: string }> = {
  stale: { status: 409, error: STALE_MESSAGE },
  invalid_request: { status: 400, error: 'Invalid request body' },
  unknown_scope: { status: 400, error: 'One of the platforms is no longer available.' },
  empty_permissions: {
    status: 400,
    error: 'Turn on at least one permission for each platform you add or change.',
  },
  user_not_found: { status: 404, error: 'User not found' },
};

/**
 * Database errors that mean another writer got there first, so nothing was written:
 * a unique violation (a concurrent insert won the index) or a deadlock with a direct
 * write on the same row (Postgres aborted this transaction).
 */
const CONFLICT_CODES = new Set(['23505', '40P01']);

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : 'exception';
}

export async function GET() {
  try {
    const auth = await getMarketingAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    if (!isMarketingAdmin(auth.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    return NextResponse.json({ data: await loadMarketingAccessPeople(auth.supabaseAdmin) });
  } catch (error) {
    return internalErrorResponse('marketing_access_grants_get_failed', { code: errorCode(error) });
  }
}

/**
 * Sets one person's grants on every active platform in one transaction
 * (`set_marketing_access_grants`, SECURITY INVOKER through the RLS-scoped client).
 * The body carries the version the admin loaded; a concurrent change returns 409.
 *
 * The response's `receipt` is what the transaction committed. `person` (name, role,
 * and so on) is read afterwards for display only: if that read fails the save still
 * succeeded, so the response is still 200 with `person: null`.
 */
export async function PUT(request: NextRequest) {
  try {
    const auth = await getMarketingAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    if (!isMarketingAdmin(auth.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const parsed = setGrantsSchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const payload = parsed.data;
    const { data: rpcData, error: rpcError } = await auth.supabase.rpc(
      'set_marketing_access_grants',
      {
        p_user_id: payload.userId,
        p_expected_version: payload.expectedVersion,
        p_grants: payload.grants.map((grant) => ({
          platform_id: grant.platformId,
          can_submit: grant.canSubmit,
          can_view_overview: grant.canViewOverview,
        })),
      }
    );

    if (rpcError) {
      if (rpcError.code === '42501') {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
      if (CONFLICT_CODES.has(rpcError.code)) {
        return NextResponse.json({ error: STALE_MESSAGE, code: 'stale' }, { status: 409 });
      }
      return internalErrorResponse('marketing_access_grants_set_failed', { code: rpcError.code });
    }

    const result = setGrantsResultSchema.safeParse(rpcData);
    if (!result.success) {
      return internalErrorResponse('marketing_access_grants_set_unexpected_result', {
        code: 'unexpected_result',
      });
    }

    if ('error' in result.data) {
      const mapped = SET_GRANTS_ERRORS[result.data.error];
      if (!mapped) {
        return internalErrorResponse('marketing_access_grants_set_failed', {
          code: 'unknown_rpc_error',
        });
      }
      return NextResponse.json(
        { error: mapped.error, code: result.data.error },
        { status: mapped.status }
      );
    }

    // Committed. Nothing below may turn this into a failure.
    const receipt: MarketingAccessSaveReceipt = {
      userId: payload.userId,
      version: result.data.version,
      grants: result.data.grants.map((grant) => ({
        scopeId: grant.platform_id,
        canSubmit: grant.can_submit,
        canViewOverview: grant.can_view_overview,
      })),
    };

    let person: MarketingAccessPerson | null = null;
    try {
      const { people } = await loadMarketingAccessPeople(auth.supabaseAdmin, payload.userId);
      person = people[0] ?? null;
    } catch (error) {
      console.error('marketing_access_grants_person_reload_failed', { code: errorCode(error) });
    }

    return NextResponse.json({ data: { receipt, person } });
  } catch (error) {
    return internalErrorResponse('marketing_access_grants_put_failed', { code: errorCode(error) });
  }
}
