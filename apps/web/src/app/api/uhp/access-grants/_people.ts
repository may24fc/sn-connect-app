import {
  type ScopeAccessPeople,
  type ScopeAccessScope,
  loadScopeAccessPeople,
} from '@/lib/access/scope-access-people';
import type { createSupabaseAdminClient } from '@/lib/supabase/server';
import type { UhpModule } from '@/lib/uhp';

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

/** Every UHP module, in the order the workspace shows them. */
export const UHP_ACCESS_SCOPES: ReadonlyArray<ScopeAccessScope<UhpModule>> = [
  { id: 'client_tracker', label: 'Outreach Tracker' },
  { id: 'portal_reminders', label: 'Portal Reminders' },
  { id: 'volume_points', label: 'Volume Points' },
];

/**
 * The UHP people view: every module, and everyone with an active module grant, with the
 * version token `set_uhp_access_grants` checks. Admin callers only (reads through the
 * admin client).
 */
export function loadUhpAccessPeople(
  admin: AdminClient,
  onlyUserId?: string
): Promise<ScopeAccessPeople<UhpModule>> {
  return loadScopeAccessPeople({
    admin,
    scopes: UHP_ACCESS_SCOPES,
    ...(onlyUserId ? { onlyUserId } : {}),
    readPage: async ({ after, limit, onlyUserId: userId }) => {
      let query = admin
        .from('uhp_access_grants')
        .select('id, user_id, module')
        .is('deleted_at', null);
      if (userId) query = query.eq('user_id', userId);
      if (after) {
        // Ids are UUIDs from the database, so they are safe inside the filter string.
        query = query.or(
          `user_id.gt.${after.userId},and(user_id.eq.${after.userId},id.gt.${after.id})`
        );
      }
      const { data, error } = await query
        .order('user_id', { ascending: true })
        .order('id', { ascending: true })
        .limit(limit);
      if (error) throw error;
      return (data ?? []).map((row) => ({ id: row.id, userId: row.user_id, scope: row.module }));
    },
  });
}
