'use client';

import { ensureOk } from '@/lib/api-error';
import { createOptimisticMutation } from '@/lib/mutation-helpers';
import type { CommitmentItem, MyCommitments } from '@/lib/performance/five-percent-commitments';
import { queryKeys } from '@/lib/query-keys';
import type { UpdateFivePercentCommitmentInput } from '@/lib/schemas/performance.schema';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export type { MyCommitments };

const BASE_URL = '/api/performance/five-percent-reflections/commitments';

/** The signed-in user's commitments from the last 12 months of 5% Reflections. */
export function useMyFivePercentCommitments() {
  return useQuery({
    queryKey: queryKeys.performance.fivePercentCommitments(),
    queryFn: async (): Promise<MyCommitments> => {
      const response = await fetch(BASE_URL, { credentials: 'include' });
      await ensureOk(response, 'Failed to load your commitments');
      const payload = (await response.json()) as { data: MyCommitments };
      return payload.data;
    },
  });
}

function applyChange(
  item: CommitmentItem,
  change: UpdateFivePercentCommitmentInput
): CommitmentItem {
  const now = new Date().toISOString();
  if ('completed' in change) {
    return change.completed
      ? { ...item, completedAt: now, archivedAt: null, reason: null }
      : { ...item, completedAt: null };
  }
  if (change.action === 'archive') {
    return { ...item, archivedAt: item.archivedAt ?? now, reason: change.reason.trim() };
  }
  if (change.action === 'update_reason') return { ...item, reason: change.reason.trim() };
  return { ...item, archivedAt: null, reason: null };
}

/**
 * Optimistic: every change (tick, archive with a reason, edit the reason, restore)
 * is owner-only, deterministic, and reversible. Rolls back if the server refuses.
 */
export function useUpdateFivePercentCommitment() {
  const queryClient = useQueryClient();

  return useMutation(
    createOptimisticMutation<{ items: Array<CommitmentItem> }, UpdateFivePercentCommitmentInput>(
      queryClient,
      {
        mutationFn: async (variables) => {
          const response = await fetch(BASE_URL, {
            method: 'PATCH',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(variables),
          });
          await ensureOk(response, 'Failed to update commitment');
          const payload = (await response.json()) as { data: { items: Array<CommitmentItem> } };
          return payload.data;
        },
        mutationKey: queryKeys.performance.fivePercentCommitments(),
        queryKey: queryKeys.performance.fivePercentCommitments(),
        optimisticUpdate: (current, variables) => {
          const data = current as MyCommitments | undefined;
          if (!data) return current;
          return {
            ...data,
            items: data.items.map((item) =>
              item.reflectionId === variables.reflectionId && item.area === variables.area
                ? applyChange(item, variables)
                : item
            ),
          };
        },
      }
    )
  );
}
