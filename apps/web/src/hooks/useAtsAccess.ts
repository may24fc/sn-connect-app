'use client';

import { AccessConflictError } from '@/components/access/access-manager-model';
import { toApiError } from '@/lib/api-error';
import { requestInvalidate } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { readAfterWrite } from '@/lib/read-after-write';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export interface AtsAccessResponse {
  canAccess: boolean;
  hasGrant: boolean;
  role: string | null;
}

interface AtsAccessEnvelope {
  data: AtsAccessResponse;
}

export interface AtsAccessGrantRecord {
  userId: string;
  accessLevel: string;
  grantedAt: string;
  grantedBy: string | null;
  fullName: string | null;
  email: string | null;
  role: string | null;
  department: string | null;
  position: string | null;
  avatarUrl?: string | null;
}

interface AtsAccessGrantsResponse {
  data: AtsAccessGrantRecord[];
}

async function readJson<T>(response: Response, fallbackMessage: string): Promise<T> {
  if (!response.ok) {
    throw await toApiError(response, fallbackMessage);
  }

  return response.json() as Promise<T>;
}

export function useAtsAccess(enabled = true) {
  return useQuery({
    queryKey: queryKeys.ats.access(),
    enabled,
    queryFn: async (): Promise<AtsAccessResponse> => {
      const response = await fetch('/api/ats/access');
      const payload = await readJson<AtsAccessEnvelope>(response, 'Failed to load ATS access');
      return payload.data;
    },
    staleTime: 60 * 1000,
  });
}

/** Admin only: everyone holding an active grant. Exported so a 409 can refetch it directly. */
export async function fetchAtsAccessGrants(): Promise<AtsAccessGrantsResponse> {
  const response = await fetch('/api/ats/access-grants');
  return readJson<AtsAccessGrantsResponse>(response, 'Failed to load ATS access grants');
}

export function useAtsAccessGrants(enabled = true) {
  return useQuery({
    queryKey: queryKeys.ats.accessGrants(),
    enabled,
    queryFn: fetchAtsAccessGrants,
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
): Promise<AtsAccessGrantsResponse> {
  const response = await fetch('/api/ats/access-grants', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
  if (response.status === 409) {
    throw new AccessConflictError(
      await readAfterWrite(queryClient, queryKeys.ats.accessGrants(), fetchAtsAccessGrants)
    );
  }
  return readJson<AtsAccessGrantsResponse>(response, failureMessage);
}

/**
 * Settles a grant write. The row stays pending until a read that started after the write has
 * landed, on success AND failure (a failed revoke of a grant that is already gone must still
 * end with the server's list). A 409 already did that read.
 */
async function settleGrantWrite(queryClient: QueryClient, error: unknown): Promise<void> {
  requestInvalidate(queryClient, [queryKeys.ats.access()]);
  if (error instanceof AccessConflictError) return;
  await readAfterWrite(queryClient, queryKeys.ats.accessGrants(), fetchAtsAccessGrants);
}

export function useGrantAtsAccess() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (userId: string) =>
      sendGrantWrite(queryClient, 'POST', userId, 'Failed to grant ATS access'),
    onSettled: (_data, error) => settleGrantWrite(queryClient, error),
  });
}

export function useRevokeAtsAccess() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (userId: string) =>
      sendGrantWrite(queryClient, 'DELETE', userId, 'Failed to revoke ATS access'),
    onSettled: (_data, error) => settleGrantWrite(queryClient, error),
  });
}
