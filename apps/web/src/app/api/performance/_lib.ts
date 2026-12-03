import type { RouteAuthResult } from '@/lib/api/route';
import { normalizeDbRoleClaim } from '@/lib/auth/role';
import { type DirectoryPerson, normalizeDepartmentName } from '@/lib/people/directory-people';
import { EMPLOYEE_EQUIVALENT_ROLES } from '@/lib/roles';
import { createSupabaseAdminClient, createSupabaseServerClient } from '@/lib/supabase/server';

export const PERFORMANCE_ADMIN_ROLES: readonly string[] = ['admin', 'super_admin'];
export const PERFORMANCE_MANAGER_ROLES: readonly string[] = [
  'admin',
  'super_admin',
] as const;

export function isPerformanceAdmin(role: string | null): boolean {
  return role ? PERFORMANCE_ADMIN_ROLES.includes(role) : false;
}

export function canManagePerformance(role: string | null): boolean {
  return role ? PERFORMANCE_MANAGER_ROLES.includes(role) : false;
}

export function toUiReviewStatus(
  status: string | null
): 'pending_self' | 'pending_manager' | 'pending_hr' | 'completed' {
  if (status === 'pending') return 'pending_self';
  if (status === 'self_review') return 'pending_manager';
  if (status === 'manager_review') return 'pending_hr';
  if (status === 'completed') return 'completed';
  return 'pending_self';
}

export function toUiCycleStatus(status: string | null): 'draft' | 'active' | 'closed' {
  if (status === 'active') return 'active';
  if (status === 'draft') return 'draft';
  return 'closed';
}

export async function resolveEmployeeIdForUser(
  supabase: any,
  userId: string
): Promise<string | null> {
  const { data, error } = await supabase
    .from('employees')
    .select('id')
    .eq('user_id', userId)
    .is('deleted_at', null)
    .maybeSingle();

  if (error) return null;
  return data?.id ?? null;
}

type PerformanceIdentityUser = {
  id: string;
  email?: string | null;
  user_metadata?: Record<string, unknown> | null;
};

export type PerformanceIdentitySnapshot = {
  fullName: string;
  departmentRole: string;
};

export type PerformanceAudienceMember = {
  userId: string;
  employeeId: string | null;
  fullName: string;
  departmentRole: string;
  avatarUrl: string | null;
  role: string | null;
};

export function formatRoleLabel(role: string | null): string {
  if (!role) {
    return 'Unassigned';
  }

  return role
    .split('_')
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ');
}

function resolveMetadataFullName(user: PerformanceIdentityUser): string {
  const metadata = user.user_metadata ?? {};
  if (typeof metadata.full_name === 'string' && metadata.full_name.trim()) {
    return metadata.full_name.trim();
  }

  const firstName = typeof metadata.first_name === 'string' ? metadata.first_name.trim() : '';
  const lastName = typeof metadata.last_name === 'string' ? metadata.last_name.trim() : '';
  const fullName = [firstName, lastName].filter(Boolean).join(' ').trim();

  if (fullName) {
    return fullName;
  }

  if (typeof user.email === 'string' && user.email.includes('@')) {
    return user.email.split('@')[0] ?? 'Unknown user';
  }

  return 'Unknown user';
}

function resolveDirectoryDepartmentRole(directoryEntry: {
  department_name?: string | null;
  position?: string | null;
  role?: string | null;
}): string {
  const department = normalizeDepartmentName(directoryEntry.department_name);
  if (department) {
    return department;
  }

  if (typeof directoryEntry.position === 'string' && directoryEntry.position.trim()) {
    return directoryEntry.position.trim();
  }

  return formatRoleLabel(directoryEntry.role ?? null);
}

/** Department/role label for a submitter whose saved snapshot is blank, from their directory row. */
export function resolvePersonDepartmentRole(person: DirectoryPerson | undefined): string {
  return resolveDirectoryDepartmentRole({
    department_name: person?.department ?? null,
    position: person?.position ?? null,
    role: person?.role ?? null,
  });
}

export async function listPerformanceAudience(
  supabaseAdmin: any
): Promise<PerformanceAudienceMember[]> {
  const { data, error } = await supabaseAdmin
    .from('employee_directory')
    .select('user_id, employee_id, full_name, department_name, position, avatar_url, role')
    .in('role', [...EMPLOYEE_EQUIVALENT_ROLES, 'associate'])
    .neq('status', 'terminated')
    .not('user_id', 'is', null)
    .order('full_name', { ascending: true });

  if (error) {
    throw new Error(`Failed to fetch performance audience: ${error.message}`);
  }

  return (data ?? []).map((entry: any) => ({
    userId: entry.user_id as string,
    employeeId: (entry.employee_id as string | null) ?? null,
    fullName:
      typeof entry.full_name === 'string' && entry.full_name.trim()
        ? entry.full_name.trim()
        : 'Unknown user',
    departmentRole: resolveDirectoryDepartmentRole(entry),
    avatarUrl:
      typeof entry.avatar_url === 'string' && entry.avatar_url.trim()
        ? entry.avatar_url.trim()
        : null,
    role: typeof entry.role === 'string' ? entry.role : null,
  }));
}

export async function resolvePerformanceIdentitySnapshot(
  supabase: any,
  user: PerformanceIdentityUser,
  role: string | null
): Promise<PerformanceIdentitySnapshot> {
  const { data } = await supabase
    .from('employee_directory')
    .select('full_name, department_name, position')
    .eq('user_id', user.id)
    .maybeSingle();

  const fullName =
    typeof data?.full_name === 'string' && data.full_name.trim()
      ? data.full_name.trim()
      : resolveMetadataFullName(user);

  const departmentRole = resolveDirectoryDepartmentRole({
    department_name: data?.department_name ?? null,
    position: data?.position ?? null,
    role,
  });

  return {
    fullName,
    departmentRole,
  };
}

export async function getAuthedPerformanceContext() {
  const supabase = await createSupabaseServerClient();
  const supabaseAdmin = createSupabaseAdminClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    return { supabase, supabaseAdmin, user: null, role: null, error: 'Unauthorized' as const };
  }

  const { data: roleData, error: roleError } = await supabase
    .from('users')
    .select('role')
    .eq('id', user.id)
    .is('deleted_at', null)
    .maybeSingle();

  if (roleError) {
    return {
      supabase,
      supabaseAdmin,
      user,
      role: null,
      error: 'Failed to resolve user role' as const,
    };
  }

  const role = normalizeDbRoleClaim(roleData?.role ?? null);
  if (!role) {
    return { supabase, supabaseAdmin, user: null, role: null, error: 'Unauthorized' as const };
  }

  return { supabase, supabaseAdmin, user, role, error: null };
}

type AuthedPerformanceContext = Awaited<ReturnType<typeof getAuthedPerformanceContext>>;

export type PerformanceRouteContext = {
  supabase: AuthedPerformanceContext['supabase'];
  supabaseAdmin: AuthedPerformanceContext['supabaseAdmin'];
  user: NonNullable<AuthedPerformanceContext['user']>;
  role: string;
};

/** `withRoute` auth adapter: any signed-in user with a role. */
export async function requirePerformanceUser(): Promise<RouteAuthResult<PerformanceRouteContext>> {
  const context = await getAuthedPerformanceContext();
  if (context.error === 'Failed to resolve user role') {
    return { ok: false, status: 500, error: 'Failed to resolve user role' };
  }
  if (context.error || !context.user || !context.role) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  return {
    ok: true,
    context: {
      supabase: context.supabase,
      supabaseAdmin: context.supabaseAdmin,
      user: context.user,
      role: context.role,
    },
  };
}

/** `withRoute` auth adapter: performance admins only (403 for everyone else). */
export async function requirePerformanceManager(): Promise<
  RouteAuthResult<PerformanceRouteContext>
> {
  const result = await requirePerformanceUser();
  if (result.ok && !canManagePerformance(result.context.role)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  return result;
}
