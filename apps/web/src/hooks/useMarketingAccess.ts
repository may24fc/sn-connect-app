'use client';

import type {
  MarketingAccessPerson,
  MarketingAccessSaveReceipt,
  MarketingAccessScope,
} from '@/app/api/marketing/access-grants/_people';
import { AccessConflictError } from '@/components/access/access-manager-model';
import { ensureOk } from '@/lib/api-error';
import { invalidateAndWait } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export type { MarketingAccessPerson, MarketingAccessSaveReceipt, MarketingAccessScope };

/** The save response: what committed, plus a display re-read that may be null. */
export interface MarketingAccessSaveResult {
  receipt: MarketingAccessSaveReceipt;
  person: MarketingAccessPerson | null;
}

export interface MarketingAccessPeople {
  scopes: MarketingAccessScope[];
  people: MarketingAccessPerson[];
}

export interface SetMarketingAccessGrantsInput {
  userId: string;
  expectedVersion: string;
  grants: Array<{ platformId: string; canSubmit: boolean; canViewOverview: boolean }>;
}

/** What a settled save refreshes: the people view, and the caller's own access summary. */
export const MARKETING_ACCESS_REFRESH = [
  queryKeys.marketing.adSpend.accessGrants(),
  queryKeys.marketing.adSpend.access(),
];

/** Admin only: every active platform and everyone with a grant on one. */
export async function fetchMarketingAccessPeople(): Promise<MarketingAccessPeople> {
  const response = await ensureOk(
    await fetch('/api/marketing/access-grants?view=people', { cache: 'no-store' }),
    'Failed to load ad spend access'
  );
  const payload = (await response.json()) as { data: MarketingAccessPeople };
  return payload.data;
}

export function useMarketingAccessPeople(enabled = true) {
  return useQuery({
    queryKey: queryKeys.marketing.adSpend.accessGrants(),
    enabled,
    queryFn: fetchMarketingAccessPeople,
  });
}

/**
 * Refetches the people view and resolves true only if THIS fetch succeeded. Any
 * fetch already in flight is cancelled first, so an earlier background fetch (which
 * may predate the change being checked for) can never count as the refresh. Used
 * after a 409 and by the dialog's Reload.
 */
export async function refreshMarketingAccessPeople(client: QueryClient): Promise<boolean> {
  const queryKey = queryKeys.marketing.adSpend.accessGrants();
  await client.cancelQueries({ queryKey });
  try {
    await client.fetchQuery({
      queryKey,
      queryFn: fetchMarketingAccessPeople,
      staleTime: 0,
      retry: false,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sets one person's platform grants in one transaction. Server-confirmed
 * (docs/apps/web/architecture/optimistic-ui.md): it writes no cache state, so it
 * declares no `meta.affects`. `onSettled` waits for the people view to refetch,
 * so the caller's row stays pending until the list shows the server's state.
 *
 * A 409 (someone else changed the person) refetches the people view itself and
 * rejects with `AccessConflictError`, whose `refreshed` says whether that refetch
 * succeeded; `onSettled` then skips the people view, which is already fresh.
 */
export function useSetMarketingAccessGrants() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (
      input: SetMarketingAccessGrantsInput
    ): Promise<MarketingAccessSaveResult> => {
      const raw = await fetch('/api/marketing/access-grants', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (raw.status === 409) {
        throw new AccessConflictError(await refreshMarketingAccessPeople(client));
      }
      const response = await ensureOk(raw, 'Failed to save ad spend access');
      const payload = (await response.json()) as { data: MarketingAccessSaveResult };
      return payload.data;
    },
    onSettled: async (_data, error) => {
      await invalidateAndWait(
        client,
        error instanceof AccessConflictError
          ? [queryKeys.marketing.adSpend.access()]
          : MARKETING_ACCESS_REFRESH
      );
    },
  });
}
