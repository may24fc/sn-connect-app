import type { CrmTrackerKey } from '@/app/api/crm/_lib';
import {
  type ScopeAccessPeople,
  type ScopeAccessScope,
  loadScopeAccessPeople,
} from '@/lib/access/scope-access-people';
import type { createSupabaseAdminClient } from '@/lib/supabase/server';

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

/** Every CRM tracker, in the order the CRM page shows its tabs. */
export const CRM_ACCESS_SCOPES: ReadonlyArray<ScopeAccessScope<CrmTrackerKey>> = [
  { id: 'meta_leads', label: 'Meta Leads' },
  { id: 'google_ads_leads', label: 'Google Ads Leads' },
  { id: 'sn_tech_inquiries', label: 'SN Tech Inquiries' },
];

/**
 * The CRM people view: every tracker, and everyone with an active tracker grant, with the
 * version token `set_crm_access_grants` checks. Admin callers only (reads through the
 * admin client).
 */
export function loadCrmAccessPeople(
  admin: AdminClient,
  onlyUserId?: string
): Promise<ScopeAccessPeople<CrmTrackerKey>> {
  return loadScopeAccessPeople({
    admin,
    scopes: CRM_ACCESS_SCOPES,
    ...(onlyUserId ? { onlyUserId } : {}),
    readPage: async ({ afterId, limit, onlyUserId: userId }) => {
      let query = admin
        .from('crm_access_grants')
        .select('id, user_id, tracker')
        .is('deleted_at', null);
      if (userId) query = query.eq('user_id', userId);
      if (afterId) query = query.gt('id', afterId);
      const { data, error } = await query.order('id', { ascending: true }).limit(limit);
      if (error) throw error;
      return (data ?? []).map((row) => ({ id: row.id, userId: row.user_id, scope: row.tracker }));
    },
  });
}

/**
 * The CRM department rule (owner decision 2026-12-15), shared by the POST route and the
 * picker: the directory's department name contains "marketing". `set_crm_access_grants`
 * applies the same rule in SQL.
 */
export function isMarketingDepartment(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().toLowerCase().includes('marketing');
}
