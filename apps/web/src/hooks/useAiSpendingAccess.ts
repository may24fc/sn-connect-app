'use client';

import { AccessConflictError } from '@/components/access/access-manager-model';
import { toApiError } from '@/lib/api-error';
import { requestInvalidate } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { readAfterWrite } from '@/lib/read-after-write';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export interface AiSpendingAccessResponse {
  canAccess: boolean;
  hasGrant: boolean;
  role: string | null;
}

interface AiSpendingAccessEnvelope {
  data: AiSpendingAccessResponse;
}

export interface AiSpendingAccessGrantRecord {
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

interface AiSpendingAccessGrantsResponse {
  data: Array<AiSpendingAccessGrantRecord>;
}

async function readJson<T>(response: Response, fallbackMessage: string): Promise<T> {
  if (!response.ok) {
    throw await toApiError(response, fallbackMessage);
  }

  return response.json() as Promise<T>;
}

export function useAiSpendingAccess(enabled = true) {
  return useQuery({
    queryKey: queryKeys.aiSpending.access(),
    enabled,
    queryFn: async (): Promise<AiSpendingAccessResponse> => {
      const response = await fetch('/api/ai-expenses/access');
      const payload = await readJson<AiSpendingAccessEnvelope>(
        response,
        'Failed to load AI spending access'
      );
      return payload.data;
    },
    staleTime: 60 * 1000,
  });
}

/** Admin only: everyone holding an active grant. Exported so a 409 can refetch it directly. */
export async function fetchAiSpendingAccessGrants(): Promise<AiSpendingAccessGrantsResponse> {
  const response = await fetch('/api/ai-expenses/access-grants');
  return readJson<AiSpendingAccessGrantsResponse>(
    response,
    'Failed to load AI spending access grants'
  );
}

export function useAiSpendingAccessGrants(enabled = true) {
  return useQuery({
    queryKey: queryKeys.aiSpending.accessGrants(),
    enabled,
    queryFn: fetchAiSpendingAccessGrants,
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
): Promise<AiSpendingAccessGrantsResponse> {
  const response = await fetch('/api/ai-expenses/access-grants', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
  if (response.status === 409) {
    throw new AccessConflictError(
      await readAfterWrite(
        queryClient,
        queryKeys.aiSpending.accessGrants(),
        fetchAiSpendingAccessGrants
      )
    );
  }
  return readJson<AiSpendingAccessGrantsResponse>(response, failureMessage);
}

/**
 * Settles a grant write. The row stays pending until a read that started after the write has
 * landed, on success AND failure (a failed revoke of a grant that is already gone must still
 * end with the server's list). A 409 already did that read.
 */
async function settleGrantWrite(queryClient: QueryClient, error: unknown): Promise<void> {
  requestInvalidate(queryClient, [queryKeys.aiSpending.access()]);
  if (error instanceof AccessConflictError) return;
  await readAfterWrite(
    queryClient,
    queryKeys.aiSpending.accessGrants(),
    fetchAiSpendingAccessGrants
  );
}

export function useGrantAiSpendingAccess() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (userId: string) =>
      sendGrantWrite(queryClient, 'POST', userId, 'Failed to grant AI spending access'),
    onSettled: (_data, error) => settleGrantWrite(queryClient, error),
  });
}

export function useRevokeAiSpendingAccess() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (userId: string) =>
      sendGrantWrite(queryClient, 'DELETE', userId, 'Failed to revoke AI spending access'),
    onSettled: (_data, error) => settleGrantWrite(queryClient, error),
  });
}
