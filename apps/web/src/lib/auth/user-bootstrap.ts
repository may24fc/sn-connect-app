import { getNormalizedMetadataRole, normalizeDbRoleClaim } from '@/lib/auth/role';
import { resolveUserDisplayName } from '@/lib/user-display';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { WorkspaceGrant } from '@/lib/workspace-access';

export type UserRoleType =
  | 'employee'
  | 'associate'
  | 'admin'
  | 'super_admin'
  | 'reviewer'
  | 'workspace_user';
export type AccountKindType =
  | 'workforce'
  | 'privileged'
  | 'workspace'
  | 'reviewer'
  | 'test'
  | 'service';

export type UserStatusType =
  | 'active'
  | 'inactive'
  | 'on_leave'
  | 'terminated'
  | 'pending_onboarding'
  | 'awaiting_approval';

export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  role: UserRoleType;
  accountKind?: AccountKindType;
  status?: UserStatusType;
  avatarUrl?: string;
  isOnboardingComplete?: boolean;
  workspaceGrants?: WorkspaceGrant[];
}

export interface AuthUserLike {
  id: string;
  email?: string | null;
  user_metadata?: Record<string, unknown>;
  app_metadata?: Record<string, unknown>;
}

interface UserRecord {
  role: string | null;
  status: string | null;
  account_kind: string | null;
  access_expires_at: string | null;
}

interface OnboardingRecord {
  is_completed: boolean | null;
  first_name: string | null;
  last_name: string | null;
}

export function resolveUiRole(role: string | null | undefined): UserRoleType {
  const normalizedRole = normalizeDbRoleClaim(role);

  switch (normalizedRole) {
    case 'super_admin':
      return 'super_admin';
    case 'admin':
      return 'admin';
    case 'associate':
      return 'associate';
    case 'reviewer':
      return 'reviewer';
    case 'workspace_user':
      return 'workspace_user';
    default:
      return 'employee';
  }
}

function needsOnboardingProfile(role: UserRoleType | null): boolean {
  return role === 'employee' || role === 'associate';
}

function queryUserRecord(supabase: SupabaseClient, userId: string) {
  return supabase
    .from('users')
    .select('role, status, account_kind, access_expires_at')
    .eq('id', userId)
    .is('deleted_at', null)
    .maybeSingle();
}

function queryOnboardingRecord(supabase: SupabaseClient, userId: string) {
  return supabase
    .from('onboarding_profiles')
    .select('is_completed, first_name, last_name')
    .eq('user_id', userId)
    .is('deleted_at', null)
    .maybeSingle();
}

type UserQueryResult = Awaited<ReturnType<typeof queryUserRecord>>;
type OnboardingQueryResult = Awaited<ReturnType<typeof queryOnboardingRecord>>;

async function loadInitialRecords(
  supabase: SupabaseClient,
  userId: string,
  metadataRole: UserRoleType | null
): Promise<{
  userResult: UserQueryResult;
  onboardingResult: OnboardingQueryResult | null;
}> {
  const userRecordPromise = queryUserRecord(supabase, userId);

  if (!needsOnboardingProfile(metadataRole)) {
    return { userResult: await userRecordPromise, onboardingResult: null };
  }

  const [userResult, onboardingResult] = await Promise.all([
    userRecordPromise,
    queryOnboardingRecord(supabase, userId),
  ]);
  return { userResult, onboardingResult };
}

function resolveOnboardingComplete(
  role: UserRoleType,
  result: OnboardingQueryResult | null
): boolean {
  if (!needsOnboardingProfile(role) || result?.error) {
    return true;
  }

  const profile = result?.data as OnboardingRecord | null;
  return profile?.is_completed ?? false;
}

async function completeOnboardingLookup(
  supabase: SupabaseClient,
  userId: string,
  role: UserRoleType,
  initialResult: OnboardingQueryResult | null
): Promise<OnboardingQueryResult | null> {
  const result =
    initialResult ??
    (needsOnboardingProfile(role) ? await queryOnboardingRecord(supabase, userId) : null);

  if (result?.error) {
    console.warn(
      'Failed to fetch onboarding status; treating onboarding as non-blocking:',
      result.error.message
    );
  }

  return result;
}

function resolveAuthUserName(
  authUser: AuthUserLike,
  onboardingProfile: OnboardingRecord | null
): string {
  return resolveUserDisplayName({
    metadataPreferredFullName:
      typeof authUser.user_metadata?.preferred_full_name === 'string'
        ? authUser.user_metadata.preferred_full_name
        : null,
    metadataFullName:
      typeof authUser.user_metadata?.full_name === 'string'
        ? authUser.user_metadata.full_name
        : null,
    metadataName:
      typeof authUser.user_metadata?.name === 'string' ? authUser.user_metadata.name : null,
    metadataFirstName:
      typeof authUser.user_metadata?.first_name === 'string'
        ? authUser.user_metadata.first_name
        : null,
    metadataLastName:
      typeof authUser.user_metadata?.last_name === 'string'
        ? authUser.user_metadata.last_name
        : null,
    onboardingFirstName: onboardingProfile?.first_name ?? null,
    onboardingLastName: onboardingProfile?.last_name ?? null,
    fallbackEmail: authUser.email ?? null,
  });
}

/**
 * Resolves the minimal user snapshot needed by auth routing and the signed-in shell.
 * When a JWT role identifies an employee/associate, account and onboarding records
 * are fetched concurrently instead of serially.
 */
export async function resolveAuthenticatedUser(
  supabase: SupabaseClient,
  authUser: AuthUserLike
): Promise<AuthenticatedUser> {
  let dbRole = getNormalizedMetadataRole(authUser.app_metadata);
  const metadataRole = dbRole ? resolveUiRole(dbRole) : null;
  const initialRecords = await loadInitialRecords(supabase, authUser.id, metadataRole);
  const { userResult } = initialRecords;
  let { onboardingResult } = initialRecords;

  if (userResult.error) {
    console.error('Failed to fetch user role and status:', userResult.error.message);
  }

  const userRecord = userResult.data as UserRecord | null;
  dbRole = normalizeDbRoleClaim(userRecord?.role ?? dbRole);
  const resolvedRole = resolveUiRole(dbRole);

  const accountKind = (userRecord?.account_kind ?? 'workforce') as AccountKindType;
  if (resolvedRole === 'reviewer' && accountKind !== 'reviewer') {
    throw new Error('Reviewer role is missing its reviewer account classification.');
  }
  if (
    resolvedRole === 'reviewer' &&
    (!userRecord?.access_expires_at ||
      new Date(userRecord.access_expires_at).getTime() <= Date.now())
  ) {
    throw new Error('Reviewer access has expired.');
  }

  // Metadata can be absent or stale. If the database resolves to an onboarding
  // role, fetch the profile now unless it was already loaded in parallel.
  onboardingResult = await completeOnboardingLookup(
    supabase,
    authUser.id,
    resolvedRole,
    onboardingResult
  );

  const onboardingProfile = (onboardingResult?.data as OnboardingRecord | null) ?? null;
  const isOnboardingComplete = resolveOnboardingComplete(resolvedRole, onboardingResult);
  let workspaceGrants: WorkspaceGrant[] | undefined;
  if (resolvedRole === 'workspace_user') {
    if (accountKind !== 'workspace') {
      throw new Error('Workspace-only role is missing its workspace account classification.');
    }
    const { data: grantRows, error: grantError } = await supabase
      .from('workspace_access_grants')
      .select('workspace, access_level')
      .eq('user_id', authUser.id)
      .is('deleted_at', null);
    if (grantError) throw new Error('Unable to resolve workspace access.');
    workspaceGrants = (grantRows ?? []).map((grant) => ({
      workspace: grant.workspace as WorkspaceGrant['workspace'],
      accessLevel: grant.access_level as WorkspaceGrant['accessLevel'],
    }));
  }

  const avatarUrlFromMetadata =
    typeof authUser.user_metadata?.avatar_url === 'string'
      ? authUser.user_metadata.avatar_url
      : undefined;

  const name = resolveAuthUserName(authUser, onboardingProfile);

  return {
    id: authUser.id,
    name,
    email: authUser.email ?? '',
    role: resolvedRole,
    accountKind,
    status: (userRecord?.status as UserStatusType | null) ?? 'active',
    isOnboardingComplete,
    ...(workspaceGrants ? { workspaceGrants } : {}),
    ...(avatarUrlFromMetadata ? { avatarUrl: avatarUrlFromMetadata } : {}),
  };
}
