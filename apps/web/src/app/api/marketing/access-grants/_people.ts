import { createHash } from 'node:crypto';
import type { createSupabaseAdminClient } from '@/lib/supabase/server';

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

export interface MarketingAccessScope {
  id: string;
  label: string;
}

export interface MarketingAccessPersonGrant {
  scopeId: string;
  canSubmit: boolean;
  canViewOverview: boolean;
}

export interface MarketingAccessPerson {
  userId: string;
  fullName: string;
  email: string | null;
  avatarUrl: string | null;
  role: string | null;
  position: string | null;
  departmentName: string | null;
  version: string;
  grants: MarketingAccessPersonGrant[];
}

/** What a PUT committed: the RPC's own result, independent of any later read. */
export interface MarketingAccessSaveReceipt {
  userId: string;
  version: string;
  grants: MarketingAccessPersonGrant[];
}

export interface MarketingAccessVersionRow {
  id: string;
  platformId: string;
  canSubmit: boolean;
  canViewOverview: boolean;
}

/** Keeps PostgREST `in.(...)` URLs well under the local 8 KB limit. */
const ID_BATCH_SIZE = 40;

function byteOrder(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * The person's version token. It must equal the one `set_marketing_access_grants`
 * computes (migration 20261215100000): md5 over the in-domain rows formatted as
 * `<id>:<platformId>:<submit 0|1><overview 0|1>`, sorted by id in byte order and
 * joined with ','. No rows gives md5('').
 */
export function computeMarketingAccessVersion(
  rows: ReadonlyArray<MarketingAccessVersionRow>
): string {
  const payload = [...rows]
    .sort((a, b) => byteOrder(a.id, b.id))
    .map(
      (row) =>
        `${row.id}:${row.platformId}:${row.canSubmit ? '1' : '0'}${row.canViewOverview ? '1' : '0'}`
    )
    .join(',');
  return createHash('md5').update(payload).digest('hex');
}

function chunk<T>(items: ReadonlyArray<T>, size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

async function loadActiveScopes(admin: AdminClient): Promise<MarketingAccessScope[]> {
  const { data, error } = await admin
    .from('marketing_platforms')
    .select('id, name')
    .is('deleted_at', null)
    .order('name', { ascending: true });
  if (error) throw error;
  return (data ?? []).map((platform) => ({ id: platform.id, label: platform.name }));
}

async function loadProfiles(admin: AdminClient, userIds: ReadonlyArray<string>) {
  const roles = new Map<string, string | null>();
  const profiles = new Map<
    string,
    {
      full_name: string | null;
      email: string | null;
      position: string | null;
      department_name: string | null;
      avatar_url: string | null;
    }
  >();

  for (const batch of chunk(userIds, ID_BATCH_SIZE)) {
    const [usersResult, directoryResult] = await Promise.all([
      admin.from('users').select('id, role').in('id', batch).is('deleted_at', null),
      admin
        .from('employee_directory')
        .select('user_id, full_name, email, position, department_name, avatar_url')
        .in('user_id', batch),
    ]);
    if (usersResult.error) throw usersResult.error;
    if (directoryResult.error) throw directoryResult.error;
    for (const user of usersResult.data ?? []) roles.set(user.id, user.role);
    for (const row of directoryResult.data ?? []) {
      if (row.user_id) profiles.set(row.user_id, row);
    }
  }

  return { roles, profiles };
}

/** PostgREST returns at most this many rows per request (Supabase's default max-rows). */
export const GRANT_PAGE_SIZE = 1000;

interface ActiveGrantRow extends MarketingAccessVersionRow {
  userId: string;
}

/**
 * Every active grant on an active platform, filtered in the database and read in
 * keyset pages (`id > last id seen`, ordered by id), so the view never silently
 * stops at the max-rows limit. Keyset rather than offset paging: if a row on an
 * earlier page is revoked between requests, an offset would shift and skip a row.
 * Only a full page triggers another request.
 */
async function loadActiveGrantRows(
  admin: AdminClient,
  activeScopeIds: ReadonlyArray<string>,
  onlyUserId?: string
): Promise<ActiveGrantRow[]> {
  if (activeScopeIds.length === 0) return [];
  const rows: ActiveGrantRow[] = [];
  let lastId: string | null = null;
  for (;;) {
    let query = admin
      .from('marketing_access_grants')
      .select('id, user_id, platform_id, can_submit, can_view_overview')
      .is('deleted_at', null)
      .in('platform_id', [...activeScopeIds]);
    if (onlyUserId) {
      query = query.eq('user_id', onlyUserId);
    }
    if (lastId) {
      query = query.gt('id', lastId);
    }
    const { data, error } = await query.order('id', { ascending: true }).limit(GRANT_PAGE_SIZE);
    if (error) throw error;
    const page = data ?? [];
    for (const row of page) {
      if (!row.platform_id) continue;
      rows.push({
        id: row.id,
        userId: row.user_id,
        platformId: row.platform_id,
        canSubmit: Boolean(row.can_submit),
        canViewOverview: Boolean(row.can_view_overview),
      });
    }
    const last = page.at(-1);
    if (page.length < GRANT_PAGE_SIZE || !last) break;
    lastId = last.id;
  }
  return rows;
}

/**
 * The people view: every active platform, and every person holding at least one
 * active grant on an active platform, with per-platform flags OR'd across any
 * duplicate rows (what the RLS `EXISTS` checks enforce). With `onlyUserId`, the
 * result holds exactly that person, even when they hold no grants.
 *
 * The caller must have checked the admin role: this reads through the admin client.
 */
export async function loadMarketingAccessPeople(
  admin: AdminClient,
  onlyUserId?: string
): Promise<{ scopes: MarketingAccessScope[]; people: MarketingAccessPerson[] }> {
  const scopes = await loadActiveScopes(admin);
  const activeScopeIds = new Set(scopes.map((scope) => scope.id));

  const rowsByUser = new Map<string, MarketingAccessVersionRow[]>();
  for (const row of await loadActiveGrantRows(admin, [...activeScopeIds], onlyUserId)) {
    const rows = rowsByUser.get(row.userId) ?? [];
    rows.push({
      id: row.id,
      platformId: row.platformId,
      canSubmit: row.canSubmit,
      canViewOverview: row.canViewOverview,
    });
    rowsByUser.set(row.userId, rows);
  }
  if (onlyUserId && !rowsByUser.has(onlyUserId)) {
    rowsByUser.set(onlyUserId, []);
  }

  const userIds = [...rowsByUser.keys()];
  const { roles, profiles } = await loadProfiles(admin, userIds);
  const scopeOrder = new Map(scopes.map((scope, index) => [scope.id, index]));

  const people = userIds.map((userId): MarketingAccessPerson => {
    const rows = rowsByUser.get(userId) ?? [];
    const effective = new Map<string, MarketingAccessPersonGrant>();
    for (const row of rows) {
      const current = effective.get(row.platformId);
      effective.set(row.platformId, {
        scopeId: row.platformId,
        canSubmit: (current?.canSubmit ?? false) || row.canSubmit,
        canViewOverview: (current?.canViewOverview ?? false) || row.canViewOverview,
      });
    }
    const profile = profiles.get(userId);
    return {
      userId,
      fullName: profile?.full_name || profile?.email || 'Unknown user',
      email: profile?.email ?? null,
      avatarUrl: profile?.avatar_url ?? null,
      role: roles.get(userId) ?? null,
      position: profile?.position ?? null,
      departmentName: profile?.department_name ?? null,
      version: computeMarketingAccessVersion(rows),
      grants: [...effective.values()].sort(
        (a, b) => (scopeOrder.get(a.scopeId) ?? 0) - (scopeOrder.get(b.scopeId) ?? 0)
      ),
    };
  });

  people.sort((a, b) => a.fullName.localeCompare(b.fullName));
  return { scopes, people };
}
