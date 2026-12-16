import { normalizeDbRoleClaim } from '@/lib/auth/role';
import { resolveAccountingSfoAccess } from '@/lib/sfo-access';
import { createSupabaseAdminClient, createSupabaseServerClient } from '@/lib/supabase/server';
import { buildPreferredDisplayName, resolveUserDisplayName } from '@/lib/user-display';

export const CRM_TRACKER_VALUES = ['meta_leads', 'google_ads_leads', 'sn_tech_inquiries'] as const;
export type CrmTrackerKey = (typeof CRM_TRACKER_VALUES)[number];

interface CrmAccessGrantTrackerRow {
  tracker: string | null;
}

export interface CrmAuthedContext {
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>;
  supabaseAdmin: ReturnType<typeof createSupabaseAdminClient>;
  user: { id: string; app_metadata?: Record<string, unknown> };
  role: string | null;
  grantedTrackers: CrmTrackerKey[];
  workspaceAccessLevel: 'read' | 'write' | null;
}

async function resolveUserRole(
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>,
  user: { id: string; app_metadata?: Record<string, unknown> }
): Promise<string | null> {
  const { data, error } = await supabase
    .from('users')
    .select('role')
    .eq('id', user.id)
    .is('deleted_at', null)
    .maybeSingle();

  if (error) {
    throw new Error('Failed to resolve user role');
  }

  return normalizeDbRoleClaim(data?.role ?? null);
}

export function canAccessCrm(role: string | null): boolean {
  return role === 'admin' || role === 'super_admin';
}

export function getSfoTrackerKey(platform: 'Meta' | 'Google Ads'): CrmTrackerKey {
  return platform === 'Google Ads' ? 'google_ads_leads' : 'meta_leads';
}

async function resolveCrmGrants(
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>,
  userId: string,
): Promise<CrmTrackerKey[]> {
  const { data, error } = await supabase
    .from('crm_access_grants')
    .select('tracker')
    .eq('user_id', userId)
    .is('deleted_at', null);

  if (error) {
    console.error('[api] crm_grants_resolve_failed', { code: error.code });
    return [];
  }

  const grantRows: CrmAccessGrantTrackerRow[] = data ?? [];

  return grantRows
    .map((row: CrmAccessGrantTrackerRow) => row.tracker)
    .filter((tracker: CrmAccessGrantTrackerRow['tracker']): tracker is CrmTrackerKey =>
      CRM_TRACKER_VALUES.includes(tracker as CrmTrackerKey)
    );
}

async function resolveSfoWorkspaceAccess(
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>,
  userId: string
): Promise<'read' | 'write' | null> {
  const { data, error } = await supabase
    .from('workspace_access_grants')
    .select('access_level')
    .eq('user_id', userId)
    .eq('workspace', 'sfo')
    .is('deleted_at', null)
    .maybeSingle();
  if (error) return null;
  return data?.access_level === 'write' ? 'write' : data?.access_level === 'read' ? 'read' : null;
}

export function canAccessCrmTracker(
  role: string | null,
  grantedTrackers: CrmTrackerKey[],
  tracker: CrmTrackerKey,
): boolean {
  return canAccessCrm(role) || grantedTrackers.includes(tracker);
}

export function assertCrmTrackerAccess(
  role: string | null,
  grantedTrackers: CrmTrackerKey[],
  tracker: CrmTrackerKey,
): { ok: true } | { ok: false; status: number; error: string } {
  if (canAccessCrmTracker(role, grantedTrackers, tracker)) {
    return { ok: true };
  }

  return { ok: false, status: 403, error: 'Forbidden' };
}

export function isCrmAdmin(role: string | null): boolean {
  return canAccessCrm(role);
}

export async function listCrmAccessGrants(
  tracker?: CrmTrackerKey,
) {
  const admin = createSupabaseAdminClient();

  let grantsQuery = admin
    .from('crm_access_grants')
    .select('id, user_id, tracker, created_at, updated_at, granted_by')
    .is('deleted_at', null)
    .order('created_at', { ascending: false });

  if (tracker) {
    grantsQuery = grantsQuery.eq('tracker', tracker);
  }

  const { data: grantRows, error: grantsError } = await grantsQuery;

  if (grantsError) {
    throw grantsError;
  }

  if (!grantRows || grantRows.length === 0) {
    return [];
  }

  const userIds = [...new Set(grantRows.map((row) => row.user_id))];
  const granterIds = [...new Set(grantRows.map((row) => row.granted_by).filter(Boolean))] as string[];

  const { data: userRows, error: usersError } = await admin
    .from('users')
    .select('id, role, avatar_url')
    .in('id', [...new Set([...userIds, ...granterIds])])
    .is('deleted_at', null);

  if (usersError) {
    throw usersError;
  }

  const { data: employeeRows, error: employeeError } = await admin
    .from('employees')
    .select('user_id, first_name, middle_name, last_name, preferred_name, position, department')
    .in('user_id', userIds)
    .is('deleted_at', null);

  if (employeeError) {
    throw employeeError;
  }

  const userById = new Map((userRows ?? []).map((row) => [row.id, row]));
  const employeeByUserId = new Map((employeeRows ?? []).map((row) => [row.user_id, row]));

  const authEmailById = new Map<string, string>();
  for (const userId of userIds) {
    const { data, error } = await admin.auth.admin.getUserById(userId);
    if (!error && data.user?.email) {
      authEmailById.set(userId, data.user.email);
    }
  }

  return grantRows.map((row) => {
    const userRow = userById.get(row.user_id);
    const employee = employeeByUserId.get(row.user_id);

    // Prefer the `employees` table (or `employee_directory` view) for display names
    const fullName = (
      employee
        ? resolveUserDisplayName({
            employeePreferredName: employee.preferred_name,
            employeeFirstName: employee.first_name,
            employeeMiddleName: employee.middle_name,
            employeeLastName: employee.last_name,
            fallbackLabel: 'CRM user',
          })
        : authEmailById.get(row.user_id) ?? null
    ) || 'CRM user';

    const granterEmployee = row.granted_by ? employeeByUserId.get(row.granted_by) : null;
    const grantedByName = granterEmployee
      ? buildPreferredDisplayName(
          granterEmployee.preferred_name,
          granterEmployee.first_name,
          granterEmployee.last_name
        ) || null
      : null;

    return {
      id: row.id,
      userId: row.user_id,
      tracker: row.tracker,
      grantedAt: row.created_at,
      grantedBy: row.granted_by,
      grantedByName,
      fullName,
      email: authEmailById.get(row.user_id) ?? null,
      role: userRow?.role ?? null,
      department: employee?.department ?? null,
      position: employee?.position ?? null,
      avatarUrl: userRow?.avatar_url ?? null,
    };
  });
}

export async function getCrmAuthedContext(): Promise<
  { ok: true; context: CrmAuthedContext } | { ok: false; status: number; error: string }
> {
  try {
    const supabase = await createSupabaseServerClient();
    const supabaseAdmin = createSupabaseAdminClient();
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser();

    if (error || !user) {
      return { ok: false, status: 401, error: 'Unauthorized' };
    }

    const role = await resolveUserRole(supabase, user);
    if (!role) {
      return { ok: false, status: 401, error: 'Unauthorized' };
    }
    const workspaceAccessLevel =
      role === 'workspace_user'
        ? await resolveSfoWorkspaceAccess(supabase, user.id)
        : await resolveAccountingSfoAccess(supabaseAdmin, user.id);
    const grantedTrackers = canAccessCrm(role)
      ? []
      : workspaceAccessLevel
        ? [...CRM_TRACKER_VALUES]
        : await resolveCrmGrants(supabase, user.id);

    if (!canAccessCrm(role) && grantedTrackers.length === 0) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }

    return {
      ok: true,
      context: {
        supabase,
        supabaseAdmin,
        user,
        role,
        grantedTrackers,
        workspaceAccessLevel,
      },
    };
  } catch (error) {
    console.error('[api] crm_auth_context_failed', {
      code: typeof error === 'object' && error !== null && 'code' in error ? error.code : 'exception',
    });
    return { ok: false, status: 500, error: 'Failed to initialize request context' };
  }
}
