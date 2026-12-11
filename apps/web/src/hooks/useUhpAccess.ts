'use client';

import { installOrRefetch, requestInvalidate, rollbackOrRefetch } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import type { UhpModule } from '@/lib/uhp';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

/**
 * Stable family declared in `meta.affects`. It must not depend on props: a
 * re-render copies new options, `meta` included, onto a pending mutation.
 */
const UHP_ACCESS_AFFECTS = [queryKeys.uhp.accessGrantsAll(), queryKeys.uhp.access()];

async function readJson<T>(response: Response, fallback: string): Promise<T> {
  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: fallback }));
    throw new Error(payload.error || fallback);
  }
  return response.json() as Promise<T>;
}

export interface UhpAccessResponse {
  canAccess: boolean;
  grantedModules: UhpModule[];
  isAdmin: boolean;
}

export interface UhpAccessGrant {
  id: string;
  userId: string;
  module: UhpModule;
  grantedBy: string | null;
  grantedAt: string;
  fullName: string;
  role: string | null;
  department: string | null;
  position: string | null;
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

export function useUhpAccessGrants(module: UhpModule, enabled = true) {
  return useQuery({
    queryKey: queryKeys.uhp.accessGrants(module),
    enabled,
    queryFn: async () => {
      const response = await fetch(`/api/uhp/access-grants?module=${module}`);
      return readJson<{ data: UhpAccessGrant[] }>(response, 'Failed to load UHP grants');
    },
  });
}

export function useGrantUhpAccess(module: UhpModule) {
  const client = useQueryClient();
  // What a settled grant change refreshes for this module.
  const affects = [queryKeys.uhp.accessGrants(module), queryKeys.uhp.access()];
  return useMutation({
    meta: { affects: UHP_ACCESS_AFFECTS },
    mutationFn: async (userId: string) => {
      const response = await fetch('/api/uhp/access-grants', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, module }),
      });
      return readJson<{ data: UhpAccessGrant[] }>(response, 'Failed to grant UHP access');
    },
    onMutate: async (userId) => {
      const key = queryKeys.uhp.accessGrants(module);
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<{ data: UhpAccessGrant[] }>(key);
      return { previous, userId };
    },
    onSuccess: (payload) => {
      // Written only when no other grant change is pending; otherwise refetched once idle.
      installOrRefetch(client, queryKeys.uhp.accessGrants(module), payload);
    },
    onError: (_error, _userId, context) => {
      const previous = context?.previous;
      if (!previous) return;
      rollbackOrRefetch(client, UHP_ACCESS_AFFECTS, () => {
        client.setQueryData(queryKeys.uhp.accessGrants(module), previous);
      });
    },
    onSettled: () => {
      requestInvalidate(client, affects);
    },
  });
}

export function useRevokeUhpAccess(module: UhpModule) {
  const client = useQueryClient();
  // What a settled grant change refreshes for this module.
  const affects = [queryKeys.uhp.accessGrants(module), queryKeys.uhp.access()];
  return useMutation({
    meta: { affects: UHP_ACCESS_AFFECTS },
    mutationFn: async (userId: string) => {
      const response = await fetch('/api/uhp/access-grants', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, module }),
      });
      return readJson<{ data: UhpAccessGrant[] }>(response, 'Failed to revoke UHP access');
    },
    onMutate: async (userId) => {
      const key = queryKeys.uhp.accessGrants(module);
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<{ data: UhpAccessGrant[] }>(key);
      client.setQueryData<{ data: UhpAccessGrant[] }>(key, (current) => ({
        data: (current?.data ?? []).filter((grant) => grant.userId !== userId),
      }));
      return { previous };
    },
    onSuccess: (payload) => {
      // Written only when no other grant change is pending; otherwise refetched once idle.
      installOrRefetch(client, queryKeys.uhp.accessGrants(module), payload);
    },
    onError: (_error, _userId, context) => {
      const previous = context?.previous;
      if (!previous) return;
      rollbackOrRefetch(client, UHP_ACCESS_AFFECTS, () => {
        client.setQueryData(queryKeys.uhp.accessGrants(module), previous);
      });
    },
    onSettled: () => {
      requestInvalidate(client, affects);
    },
  });
}
