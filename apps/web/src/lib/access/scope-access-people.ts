import { createHash } from 'node:crypto';
import type { createSupabaseAdminClient } from '@/lib/supabase/server';

/**
 * The people view for scope-only access grants (UHP modules, CRM trackers): one active
 * row per (person, scope), no per-scope flags. The marketing equivalent, with flags, is
 * `app/api/marketing/access-grants/_people.ts`.
 */

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

export interface ScopeAccessScope<TScope extends string = string> {
  id: TScope;
  label: string;
}

export interface ScopeAccessPerson<TScope extends string = string> {
  userId: string;
  fullName: string;
  email: string | null;
  avatarUrl: string | null;
  role: string | null;
  position: string | null;
  departmentName: string | null;
  version: string;
  grants: Array<{ scopeId: TScope }>;
}

export interface ScopeAccessPeople<TScope extends string = string> {
  scopes: Array<ScopeAccessScope<TScope>>;
  /** Every current grant holder, never capped: an admin must be able to revoke anyone. */
  people: Array<ScopeAccessPerson<TScope>>;
}

/** What a PUT committed: the RPC's own result, independent of any later read. */
export interface ScopeAccessSaveReceipt<TScope extends string = string> {
  userId: string;
  version: string;
  grants: Array<{ scopeId: TScope }>;
}

export interface ScopeAccessVersionRow {
  id: string;
  scope: string;
}

/** One active grant row, as read from the grants table. */
export interface ScopeAccessGrantRow extends ScopeAccessVersionRow {
  userId: string;
}

/** The last row of the previous page: the next page starts strictly after it. */
export interface ScopeAccessPageCursor {
  userId: string;
  id: string;
}

/**
 * Reads one keyset page of active grant rows ordered by `(user_id, id)`, strictly after
 * `after` in that order, at most `limit` rows, and only `onlyUserId`'s rows when given.
 */
export type ScopeAccessPageReader = (options: {
  after: ScopeAccessPageCursor | null;
  limit: number;
  onlyUserId?: string;
}) => Promise<Array<ScopeAccessGrantRow>>;

/**
 * A safety bound on the keyset reads, not a cap on people: 200 pages of 1,000 rows is
 * 200,000 active grant rows, far beyond any real workforce (each person holds at most one
 * row per scope). Reaching it throws instead of returning a partial list, because a holder
 * left out of the view could not be revoked from the dialog.
 */
export const SCOPE_GRANT_MAX_PAGES = 200;

/** Keeps PostgREST `in.(...)` URLs well under the local 8 KB limit. */
const ID_BATCH_SIZE = 40;

/** PostgREST returns at most this many rows per request (Supabase's default max-rows). */
export const SCOPE_GRANT_PAGE_SIZE = 1000;

function byteOrder(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * The person's version token. It must equal the one `set_uhp_access_grants` and
 * `set_crm_access_grants` compute (migration 20261216210000): md5 over the person's
 * active rows formatted as `<id>:<scope>`, sorted by id in byte order and joined
 * with ','. No rows gives md5('').
 */
export function computeScopeAccessVersion(rows: ReadonlyArray<ScopeAccessVersionRow>): string {
  const payload = [...rows]
    .sort((a, b) => byteOrder(a.id, b.id))
    .map((row) => `${row.id}:${row.scope}`)
    .join(',');
  return createHash('md5').update(payload).digest('hex');
}

function chunk<T>(items: ReadonlyArray<T>, size: number): Array<Array<T>> {
  const out: Array<Array<T>> = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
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

function isAfter(row: ScopeAccessGrantRow, cursor: ScopeAccessPageCursor): boolean {
  const byUser = byteOrder(row.userId, cursor.userId);
  return byUser > 0 || (byUser === 0 && byteOrder(row.id, cursor.id) > 0);
}

/**
 * Every active grant row, read in keyset pages ordered by `(user_id, id)`, so a row
 * revoked between requests cannot shift a page and skip another, and the view never
 * silently stops at the max-rows limit. A reader that does not advance the cursor, or more
 * than `maxPages` full pages, throws: the caller answers 500 rather than a partial list.
 */
async function loadAllRows(
  readPage: ScopeAccessPageReader,
  options: { maxPages: number; onlyUserId?: string }
): Promise<Array<ScopeAccessGrantRow>> {
  const { maxPages, onlyUserId } = options;
  const rows: Array<ScopeAccessGrantRow> = [];
  let after: ScopeAccessPageCursor | null = null;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = await readPage({
      after,
      limit: SCOPE_GRANT_PAGE_SIZE,
      ...(onlyUserId ? { onlyUserId } : {}),
    });
    for (const row of page) {
      if (after && !isAfter(row, after)) {
        throw new Error('scope_access_page_not_advancing');
      }
      rows.push(row);
    }
    const last = page.at(-1);
    if (page.length < SCOPE_GRANT_PAGE_SIZE || !last) {
      return rows;
    }
    after = { userId: last.userId, id: last.id };
  }
  throw new Error('scope_access_page_bound_reached');
}

/**
 * The people view: every scope, and every person holding at least one active grant, with
 * their version token. Holders are never capped; candidates to add come from the paged
 * person search, not from this payload. Rows whose scope is not in `scopes` are skipped (the CHECK
 * constraints make that impossible today). With `onlyUserId`, the result holds exactly
 * that person, even when they hold no grants.
 *
 * The caller must have checked the admin role: profiles are read through the admin client.
 */
export async function loadScopeAccessPeople<TScope extends string>(options: {
  admin: AdminClient;
  scopes: ReadonlyArray<ScopeAccessScope<TScope>>;
  readPage: ScopeAccessPageReader;
  onlyUserId?: string;
  maxPages?: number;
}): Promise<ScopeAccessPeople<TScope>> {
  const { admin, scopes, readPage, onlyUserId, maxPages = SCOPE_GRANT_MAX_PAGES } = options;
  const scopeOrder = new Map<string, number>(scopes.map((scope, index) => [scope.id, index]));
  const isScope = (value: string): value is TScope => scopeOrder.has(value);

  const grantRows = await loadAllRows(readPage, {
    maxPages,
    ...(onlyUserId ? { onlyUserId } : {}),
  });
  const rowsByUser = new Map<string, Array<ScopeAccessVersionRow>>();
  for (const row of grantRows) {
    const rows = rowsByUser.get(row.userId) ?? [];
    rows.push({ id: row.id, scope: row.scope });
    rowsByUser.set(row.userId, rows);
  }
  if (onlyUserId && !rowsByUser.has(onlyUserId)) {
    rowsByUser.set(onlyUserId, []);
  }

  const userIds = [...rowsByUser.keys()];
  const { roles, profiles } = await loadProfiles(admin, userIds);

  const people = userIds.map((userId): ScopeAccessPerson<TScope> => {
    const rows = rowsByUser.get(userId) ?? [];
    const granted = [...new Set(rows.map((row) => row.scope))]
      .filter(isScope)
      .sort((a, b) => (scopeOrder.get(a) ?? 0) - (scopeOrder.get(b) ?? 0));
    const profile = profiles.get(userId);
    return {
      userId,
      fullName: profile?.full_name?.trim() || profile?.email || 'Unknown user',
      email: profile?.email ?? null,
      avatarUrl: profile?.avatar_url ?? null,
      role: roles.get(userId) ?? null,
      position: profile?.position ?? null,
      departmentName: profile?.department_name ?? null,
      version: computeScopeAccessVersion(rows),
      grants: granted.map((scopeId) => ({ scopeId })),
    };
  });

  people.sort((a, b) => a.fullName.localeCompare(b.fullName));
  return { scopes: [...scopes], people };
}
