'use client';

import { AccessConflictError } from '@/components/access/access-manager-model';
import type {
  ScopeAccessPeople,
  ScopeAccessPerson,
  ScopeAccessSaveReceipt,
} from '@/lib/access/scope-access-people';
import { ensureOk } from '@/lib/api-error';
import { invalidateAndWait } from '@/lib/mutation-helpers';
import {
  type QueryClient,
  type QueryKey,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

/**
 * Query and save hooks for a scope-only access feature (UHP modules, CRM trackers), the
 * same contract as `useMarketingAccess`. Saves are server-confirmed
 * (docs/apps/web/architecture/optimistic-ui.md): they write no cache state and declare no
 * `meta.affects`; `onSettled` waits for the people view and the caller's own access to
 * refetch, so the row stays pending until the list shows the server's state.
 */

export interface ScopeAccessSaveResult<TScope extends string> {
  receipt: ScopeAccessSaveReceipt<TScope>;
  person: ScopeAccessPerson<TScope> | null;
}

export interface SetScopeAccessInput<TScope extends string> {
  userId: string;
  expectedVersion: string;
  scopes: Array<TScope>;
}

interface ScopeAccessHooksConfig {
  /** The feature's access-grants route, e.g. `/api/uhp/access-grants`. */
  url: string;
  peopleKey: QueryKey;
  /** The signed-in user's own access summary, refreshed after a save. */
  accessKey: QueryKey;
  /** "UHP access", for error messages. */
  subject: string;
}

export function createScopeAccessHooks<TScope extends string>(config: ScopeAccessHooksConfig) {
  const { url, peopleKey, accessKey, subject } = config;

  /** Admin only: every scope and everyone holding one. */
  async function fetchPeople(): Promise<ScopeAccessPeople<TScope>> {
    const response = await ensureOk(
      await fetch(`${url}?view=people`, { cache: 'no-store' }),
      `Failed to load ${subject}`
    );
    const payload = (await response.json()) as { data: ScopeAccessPeople<TScope> };
    return payload.data;
  }

  function usePeople(enabled = true) {
    return useQuery({ queryKey: peopleKey, enabled, queryFn: fetchPeople });
  }

  /**
   * Refetches the people view and resolves true only if THIS fetch succeeded. A fetch
   * already in flight is cancelled first, so an earlier background fetch (which may
   * predate the change being checked for) never counts as the refresh.
   */
  async function refreshPeople(client: QueryClient): Promise<boolean> {
    await client.cancelQueries({ queryKey: peopleKey });
    try {
      await client.fetchQuery({
        queryKey: peopleKey,
        queryFn: fetchPeople,
        staleTime: 0,
        retry: false,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sets one person's scopes in one transaction. A 409 refetches the people view itself
   * and rejects with `AccessConflictError` (whose `refreshed` says whether that refetch
   * succeeded); `onSettled` then skips the people view, which is already fresh.
   */
  function useSetScopes() {
    const client = useQueryClient();
    return useMutation({
      mutationFn: async (
        input: SetScopeAccessInput<TScope>
      ): Promise<ScopeAccessSaveResult<TScope>> => {
        const raw = await fetch(url, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        });
        if (raw.status === 409) {
          throw new AccessConflictError(await refreshPeople(client));
        }
        const response = await ensureOk(raw, `Failed to save ${subject}`);
        const payload = (await response.json()) as { data: ScopeAccessSaveResult<TScope> };
        return payload.data;
      },
      onSettled: async (_data, error) => {
        await invalidateAndWait(
          client,
          error instanceof AccessConflictError ? [accessKey] : [peopleKey, accessKey]
        );
      },
    });
  }

  return { fetchPeople, usePeople, refreshPeople, useSetScopes };
}
