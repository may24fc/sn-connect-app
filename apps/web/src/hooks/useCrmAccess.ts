'use client';

import { createScopeAccessHooks } from '@/hooks/scope-access-hooks';
import { queryKeys } from '@/lib/query-keys';
import { useQuery } from '@tanstack/react-query';

export type CrmTrackerKey = 'meta_leads' | 'google_ads_leads' | 'sn_tech_inquiries';

export interface CrmAccessResponse {
  canAccess: boolean;
  grantedTrackers: Array<CrmTrackerKey>;
}

export function useCrmAccess(enabled = true) {
  return useQuery({
    queryKey: queryKeys.crm.access(),
    enabled,
    queryFn: async (): Promise<CrmAccessResponse> => {
      const response = await fetch('/api/crm/access');
      if (!response.ok) {
        const payload = await response
          .json()
          .catch(() => ({ error: 'Failed to fetch CRM access' }));
        throw new Error(payload.error || 'Failed to fetch CRM access');
      }

      const payload = await response.json();
      return payload.data as CrmAccessResponse;
    },
    staleTime: 60 * 1000,
  });
}

/**
 * The admin access manager's data and save (server-confirmed; see
 * `hooks/scope-access-hooks.ts`): a save sets the person's full tracker set in one
 * transaction, and the row stays pending until the list has refetched.
 */
const crmAccessHooks = createScopeAccessHooks<CrmTrackerKey>({
  url: '/api/crm/access-grants',
  peopleKey: queryKeys.crm.accessPeople(),
  accessKey: queryKeys.crm.access(),
  subject: 'CRM access',
});

export const useCrmAccessPeople = crmAccessHooks.usePeople;
export const refreshCrmAccessPeople = crmAccessHooks.refreshPeople;
export const useSetCrmAccessGrants = crmAccessHooks.useSetScopes;
