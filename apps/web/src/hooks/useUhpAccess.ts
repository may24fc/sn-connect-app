'use client';

import { createScopeAccessHooks } from '@/hooks/scope-access-hooks';
import { queryKeys } from '@/lib/query-keys';
import type { UhpModule } from '@/lib/uhp';
import { useQuery } from '@tanstack/react-query';

async function readJson<T>(response: Response, fallback: string): Promise<T> {
  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: fallback }));
    throw new Error(payload.error || fallback);
  }
  return response.json() as Promise<T>;
}

export interface UhpAccessResponse {
  canAccess: boolean;
  grantedModules: Array<UhpModule>;
  isAdmin: boolean;
}

export function useUhpAccess(enabled = true) {
  return useQuery({
    queryKey: queryKeys.uhp.access(),
    enabled,
    queryFn: async () => {
      const response = await fetch('/api/uhp/access');
      const payload = await readJson<{ data: UhpAccessResponse }>(
        response,
        'Failed to load UHP access'
      );
      return payload.data;
    },
    staleTime: 60_000,
  });
}

/**
 * The admin access manager's data and save (server-confirmed; see
 * `hooks/scope-access-hooks.ts`). Grant changes are no longer optimistic: a save sets the
 * person's full module set in one transaction and the row stays pending until the list
 * has refetched.
 */
const uhpAccessHooks = createScopeAccessHooks<UhpModule>({
  url: '/api/uhp/access-grants',
  peopleKey: queryKeys.uhp.accessPeople(),
  accessKey: queryKeys.uhp.access(),
  subject: 'UHP access',
});

export const useUhpAccessPeople = uhpAccessHooks.usePeople;
export const refreshUhpAccessPeople = uhpAccessHooks.refreshPeople;
export const useSetUhpAccessGrants = uhpAccessHooks.useSetScopes;
