import { loadUhpAccessPeople } from '@/app/api/uhp/access-grants/_people';
import { errorCode, handleSetScopesPut } from '@/lib/access/scope-access-route';
import { internalErrorResponse } from '@/lib/api/responses';
import { logActivity } from '@/lib/audit';
import { uhpAccessGrantSchema } from '@/lib/schemas/uhp.schema';
import { UHP_MODULE_VALUES, type UhpModule } from '@/lib/uhp';
import { resolveUserDisplayName } from '@/lib/user-display';
import { type NextRequest, NextResponse } from 'next/server';
import { getUhpAuthedContext, isUhpAdmin } from '../_lib';

async function listGrants(module?: UhpModule) {
  const auth = await getUhpAuthedContext();
  if (!auth.ok) return auth;
  let query = auth.context.admin
    .from('uhp_access_grants')
    .select('id, user_id, module, granted_by, created_at')
    .is('deleted_at', null)
    .order('created_at', { ascending: false });
  if (module) query = query.eq('module', module);
  const { data: grants, error } = await query;
  if (error) throw error;

  const userIds = [...new Set((grants ?? []).map((grant) => grant.user_id))];
  const { data: employees } = userIds.length
    ? await auth.context.admin
        .from('employees')
        .select('user_id, first_name, middle_name, last_name, preferred_name, department, position')
        .in('user_id', userIds)
        .is('deleted_at', null)
    : { data: [] };
  const { data: users } = userIds.length
    ? await auth.context.admin
        .from('users')
        .select('id, role')
        .in('id', userIds)
        .is('deleted_at', null)
    : { data: [] };
  const employeeByUserId = new Map(
    (employees ?? []).map((employee) => [employee.user_id, employee])
  );
  const roleById = new Map((users ?? []).map((user) => [user.id, user.role]));

  return {
    ok: true as const,
    data: (grants ?? []).map((grant) => {
      const employee = employeeByUserId.get(grant.user_id);
      return {
        id: grant.id,
        userId: grant.user_id,
        module: grant.module,
        grantedBy: grant.granted_by,
        grantedAt: grant.created_at,
        fullName: employee
          ? resolveUserDisplayName({
              employeePreferredName: employee.preferred_name,
              employeeFirstName: employee.first_name,
              employeeMiddleName: employee.middle_name,
              employeeLastName: employee.last_name,
              fallbackLabel: 'UHP member',
            })
          : 'UHP member',
        role: roleById.get(grant.user_id) ?? null,
        department: employee?.department ?? null,
        position: employee?.position ?? null,
      };
    }),
  };
}

function parseModule(value: string | null): UhpModule | undefined {
  return UHP_MODULE_VALUES.includes(value as UhpModule) ? (value as UhpModule) : undefined;
}

/**
 * Admin only.
 * - `?view=people`: every module and everyone holding one, for the access manager.
 * - otherwise (`?module=` optional): the per-module grant list (kept for existing callers).
 */
export async function GET(request: NextRequest) {
  const auth = await getUhpAuthedContext();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!isUhpAdmin(auth.context.role))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  if (request.nextUrl.searchParams.get('view') === 'people') {
    try {
      return NextResponse.json({ data: await loadUhpAccessPeople(auth.context.admin) });
    } catch (error) {
      return internalErrorResponse('uhp_access_people_get_failed', { code: errorCode(error) });
    }
  }
  try {
    const result = await listGrants(parseModule(request.nextUrl.searchParams.get('module')));
    return NextResponse.json({ data: result.ok ? result.data : [] });
  } catch (error) {
    console.error('Failed to list UHP grants:', error);
    return NextResponse.json({ error: 'Failed to list UHP access grants' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = await getUhpAuthedContext();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!isUhpAdmin(auth.context.role))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const parsed = uhpAccessGrantSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });

  const { data: user } = await auth.context.admin
    .from('users')
    .select('id, role, status, deleted_at')
    .eq('id', parsed.data.userId)
    .maybeSingle();
  if (!user || user.deleted_at)
    return NextResponse.json({ error: 'User not found' }, { status: 404 });
  if (
    !['employee', 'associate'].includes(user.role) ||
    ['terminated', 'inactive'].includes(user.status)
  ) {
    return NextResponse.json(
      { error: 'Only active employee or associate accounts are eligible' },
      { status: 400 }
    );
  }

  const { data: oldGrant } = await auth.context.admin
    .from('uhp_access_grants')
    .select('id')
    .eq('user_id', parsed.data.userId)
    .eq('module', parsed.data.module)
    .not('deleted_at', 'is', null)
    .maybeSingle();
  const now = new Date().toISOString();
  const result = oldGrant
    ? await auth.context.admin
        .from('uhp_access_grants')
        .update({ deleted_at: null, granted_by: auth.context.userId, updated_at: now })
        .eq('id', oldGrant.id)
        .select('id')
        .single()
    : await auth.context.admin
        .from('uhp_access_grants')
        .insert({
          user_id: parsed.data.userId,
          module: parsed.data.module,
          granted_by: auth.context.userId,
        })
        .select('id')
        .single();
  if (result.error) return NextResponse.json({ error: 'Failed to grant access' }, { status: 500 });

  void logActivity(auth.context.admin, {
    userId: auth.context.userId,
    action: 'grant_uhp_access',
    tableName: 'uhp_access_grants',
    recordId: result.data.id,
    metadata: parsed.data,
  });
  const grants = await listGrants(parsed.data.module);
  return NextResponse.json({ data: grants.ok ? grants.data : [] }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const auth = await getUhpAuthedContext();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!isUhpAdmin(auth.context.role))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const parsed = uhpAccessGrantSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  const now = new Date().toISOString();
  const { data, error } = await auth.context.admin
    .from('uhp_access_grants')
    .update({ deleted_at: now, updated_at: now })
    .eq('user_id', parsed.data.userId)
    .eq('module', parsed.data.module)
    .is('deleted_at', null)
    .select('id')
    .maybeSingle();
  if (error || !data)
    return NextResponse.json({ error: 'Active grant not found' }, { status: 404 });
  void logActivity(auth.context.admin, {
    userId: auth.context.userId,
    action: 'revoke_uhp_access',
    tableName: 'uhp_access_grants',
    recordId: data.id,
    metadata: parsed.data,
  });
  const grants = await listGrants(parsed.data.module);
  return NextResponse.json({ data: grants.ok ? grants.data : [] });
}

/**
 * Sets one person's full set of UHP modules in one transaction (`set_uhp_access_grants`,
 * SECURITY INVOKER through the RLS-scoped client) against the version the admin loaded.
 * A concurrent change returns 409 and writes nothing.
 */
export async function PUT(request: NextRequest) {
  try {
    const auth = await getUhpAuthedContext();
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
    if (!isUhpAdmin(auth.context.role))
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    const { supabase, admin } = auth.context;
    return await handleSetScopesPut({
      request,
      scopeValues: UHP_MODULE_VALUES,
      logContext: 'uhp_access_grants',
      callRpc: (input) =>
        supabase.rpc('set_uhp_access_grants', {
          p_user_id: input.userId,
          p_expected_version: input.expectedVersion,
          p_modules: input.scopes,
        }),
      loadPerson: async (userId) => (await loadUhpAccessPeople(admin, userId)).people[0] ?? null,
    });
  } catch (error) {
    return internalErrorResponse('uhp_access_grants_put_failed', { code: errorCode(error) });
  }
}
