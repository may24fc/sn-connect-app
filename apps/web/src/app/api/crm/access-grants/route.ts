import { loadCrmAccessPeople } from '@/app/api/crm/access-grants/_people';
import {
  errorCode,
  handleSetScopesPut,
  legacyWriteErrorResponse,
  parseAccessView,
} from '@/lib/access/scope-access-route';
import { internalErrorResponse } from '@/lib/api/responses';
import { logActivity } from '@/lib/audit';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  CRM_TRACKER_VALUES,
  type CrmTrackerKey,
  getCrmAuthedContext,
  isCrmAdmin,
  listCrmAccessGrants,
} from '../_lib';

const grantSchema = z.object({
  userId: z.string().uuid('User id must be a valid UUID'),
  tracker: z.enum(CRM_TRACKER_VALUES),
});

function getTrackerQueryParam(value: string | null): CrmTrackerKey | null {
  if (!value) {
    return null;
  }

  return CRM_TRACKER_VALUES.includes(value as CrmTrackerKey) ? (value as CrmTrackerKey) : null;
}

/**
 * Raised by the `crm_access_grants_require_eligible` trigger (migration 20261216210000),
 * which enforces who can hold a CRM grant for every writer, this route included.
 */
const TARGET_NOT_FOUND_CODE = 'UA404';
const TARGET_INELIGIBLE_CODE = 'UA422';

/**
 * Admin only.
 * - `?view=people`: every tracker and everyone holding one, for the access manager.
 * - no `view` (`?tracker=` optional): the per-tracker grant list (kept for existing callers).
 * - any other `view`: 400.
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await getCrmAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    if (!isCrmAdmin(auth.context.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const view = parseAccessView(request.nextUrl.searchParams);
    if (!view.ok) return view.response;

    if (view.view === 'people') {
      return NextResponse.json({ data: await loadCrmAccessPeople(auth.context.supabaseAdmin) });
    }

    const tracker = getTrackerQueryParam(request.nextUrl.searchParams.get('tracker'));

    return NextResponse.json({ data: await listCrmAccessGrants(tracker ?? undefined) });
  } catch (error) {
    return internalErrorResponse('crm_access_grants_get_failed', { code: errorCode(error) });
  }
}

/**
 * Grants one tracker (kept for existing callers; the access manager uses PUT). Who may
 * hold a grant (an active employee or associate in Marketing) is decided by the
 * database trigger at the insert, in the same transaction, so this route does not
 * re-check it: a refusal comes back as 422 (or 404 for no such account).
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getCrmAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    if (!isCrmAdmin(auth.context.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const parsed = grantSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const { userId, tracker } = parsed.data;
    const admin = createSupabaseAdminClient();

    const { data: insertedGrant, error: insertError } = await admin
      .from('crm_access_grants')
      .insert({
        user_id: userId,
        tracker,
        granted_by: auth.context.user.id,
      })
      .select('id')
      .single();

    if (insertError?.code === TARGET_INELIGIBLE_CODE) {
      return NextResponse.json(
        { error: "This person can't be given access.", code: 'ineligible_user' },
        { status: 422 }
      );
    }
    if (insertError?.code === TARGET_NOT_FOUND_CODE) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }
    if (insertError?.code === '23505') {
      return NextResponse.json(
        { error: 'CRM access is already granted for this user and tracker' },
        { status: 409 }
      );
    }
    if (insertError || !insertedGrant) {
      return legacyWriteErrorResponse('crm_access_grant_failed', insertError);
    }

    void logActivity(admin, {
      userId: auth.context.user.id,
      action: 'grant_crm_access',
      tableName: 'crm_access_grants',
      recordId: insertedGrant.id,
      metadata: { grantedUserId: userId, tracker },
    });

    return NextResponse.json({ data: await listCrmAccessGrants(tracker) }, { status: 201 });
  } catch (error) {
    return internalErrorResponse('crm_access_grants_post_failed', { code: errorCode(error) });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const auth = await getCrmAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    if (!isCrmAdmin(auth.context.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const parsed = grantSchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const { userId, tracker } = parsed.data;
    const admin = createSupabaseAdminClient();
    const deletedAt = new Date().toISOString();

    const { data: grant, error: revokeError } = await admin
      .from('crm_access_grants')
      .update({ deleted_at: deletedAt, updated_at: deletedAt })
      .eq('user_id', userId)
      .eq('tracker', tracker)
      .is('deleted_at', null)
      .select('id')
      .maybeSingle();

    if (revokeError) {
      return legacyWriteErrorResponse('crm_access_revoke_failed', revokeError);
    }
    if (!grant) {
      return NextResponse.json({ error: 'Active grant not found' }, { status: 404 });
    }

    void logActivity(admin, {
      userId: auth.context.user.id,
      action: 'revoke_crm_access',
      tableName: 'crm_access_grants',
      recordId: grant.id,
      metadata: { revokedUserId: userId, tracker },
    });

    return NextResponse.json({ data: await listCrmAccessGrants(tracker) });
  } catch (error) {
    return internalErrorResponse('crm_access_grants_delete_failed', { code: errorCode(error) });
  }
}

/**
 * Sets one person's full set of CRM trackers in one transaction (`set_crm_access_grants`,
 * SECURITY INVOKER through the RLS-scoped client) against the version the admin loaded.
 * A concurrent change returns 409 and writes nothing; adding a tracker for someone outside
 * Marketing returns 422.
 */
export async function PUT(request: NextRequest) {
  try {
    const auth = await getCrmAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    if (!isCrmAdmin(auth.context.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { supabase, supabaseAdmin } = auth.context;
    return await handleSetScopesPut({
      request,
      scopeValues: CRM_TRACKER_VALUES,
      logContext: 'crm_access_grants',
      callRpc: (input) =>
        supabase.rpc('set_crm_access_grants', {
          p_user_id: input.userId,
          p_expected_version: input.expectedVersion,
          p_trackers: input.scopes,
        }),
      loadPerson: async (userId) =>
        (await loadCrmAccessPeople(supabaseAdmin, userId)).people[0] ?? null,
    });
  } catch (error) {
    return internalErrorResponse('crm_access_grants_put_failed', { code: errorCode(error) });
  }
}
