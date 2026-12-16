'use client';

import { AccessConflictError } from '@/components/access/access-manager-model';
import { toApiError } from '@/lib/api-error';
import { requestInvalidate } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { readAfterWrite } from '@/lib/read-after-write';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export interface RevenueForecastAccessResponse {
  canAccess: boolean;
  hasGrant: boolean;
  role: string | null;
}

interface RevenueForecastAccessEnvelope {
  data: RevenueForecastAccessResponse;
}

export interface RevenueForecastAccessGrantRecord {
  id: string;
  userId: string;
  accessLevel: string;
  grantedAt: string;
  grantedBy: string | null;
  grantedByName: string | null;
  fullName: string | null;
  email: string | null;
  role: string | null;
  department: string | null;
  position: string | null;
  avatarUrl?: string | null;
}

interface RevenueForecastAccessGrantsResponse {
  data: Array<RevenueForecastAccessGrantRecord>;
}

async function readJson<T>(response: Response, fallbackMessage: string): Promise<T> {
  if (!response.ok) {
    throw await toApiError(response, fallbackMessage);
  }

  return response.json() as Promise<T>;
}

export function useRevenueForecastAccess(enabled = true) {
  return useQuery({
    queryKey: queryKeys.revenueForecast.access(),
    enabled,
    queryFn: async (): Promise<RevenueForecastAccessResponse> => {
      const response = await fetch('/api/revenue-forecast/access');
      const payload = await readJson<RevenueForecastAccessEnvelope>(
        response,
        'Failed to load Revenue Forecast access'
      );
      return payload.data;
    },
    staleTime: 60 * 1000,
  });
}

/** Admin only: everyone holding an active grant. Exported so a 409 can refetch it directly. */
export async function fetchRevenueForecastAccessGrants(): Promise<RevenueForecastAccessGrantsResponse> {
  const response = await fetch('/api/revenue-forecast/access-grants');
  return readJson<RevenueForecastAccessGrantsResponse>(
    response,
    'Failed to load Revenue Forecast access grants'
  );
}

export function useRevenueForecastAccessGrants(enabled = true) {
  return useQuery({
    queryKey: queryKeys.revenueForecast.accessGrants(),
    enabled,
    queryFn: fetchRevenueForecastAccessGrants,
  });
}

/**
 * Sends one grant write. Server-confirmed: nothing is written to the cache. A 409 (already
 * granted by someone else) reads the grants after the response and rejects with
 * `AccessConflictError(refreshed)`, so the dialog's notice reuses that read.
 */
async function sendGrantWrite(
  queryClient: QueryClient,
  method: 'POST' | 'DELETE',
  userId: string,
  failureMessage: string
): Promise<RevenueForecastAccessGrantsResponse> {
  const response = await fetch('/api/revenue-forecast/access-grants', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
  if (response.status === 409) {
    throw new AccessConflictError(
      await readAfterWrite(
        queryClient,
        queryKeys.revenueForecast.accessGrants(),
        fetchRevenueForecastAccessGrants
      )
    );
  }
  return readJson<RevenueForecastAccessGrantsResponse>(response, failureMessage);
}

/**
 * Settles a grant write. The row stays pending until a read that started after the write has
 * landed, on success AND failure (a failed revoke of a grant that is already gone must still
 * end with the server's list). A 409 already did that read.
 */
async function settleGrantWrite(queryClient: QueryClient, error: unknown): Promise<void> {
  requestInvalidate(queryClient, [queryKeys.revenueForecast.access()]);
  if (error instanceof AccessConflictError) return;
  await readAfterWrite(
    queryClient,
    queryKeys.revenueForecast.accessGrants(),
    fetchRevenueForecastAccessGrants
  );
}

export function useGrantRevenueForecastAccess() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (userId: string) =>
      sendGrantWrite(queryClient, 'POST', userId, 'Failed to grant Revenue Forecast access'),
    onSettled: (_data, error) => settleGrantWrite(queryClient, error),
  });
}

export function useRevokeRevenueForecastAccess() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (userId: string) =>
      sendGrantWrite(queryClient, 'DELETE', userId, 'Failed to revoke Revenue Forecast access'),
    onSettled: (_data, error) => settleGrantWrite(queryClient, error),
  });
}
