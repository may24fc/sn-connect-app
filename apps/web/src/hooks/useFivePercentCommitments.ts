'use client';

import { ensureOk } from '@/lib/api-error';
import { createOptimisticMutation } from '@/lib/mutation-helpers';
import type { Commitment, CommitmentArea } from '@/lib/performance/five-percent-commitments';
import { queryKeys } from '@/lib/query-keys';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export type MyCommitments = {
  reflectionId: string;
  monthKey: string;
  commitments: Array<Commitment>;
};

type ToggleCommitmentVariables = {
  reflectionId: string;
  area: CommitmentArea;
  completed: boolean;
};

const BASE_URL = '/api/performance/five-percent-reflections/commitments';

/** The signed-in user's commitments from their latest 5% Reflection (`null` if none). */
export function useMyFivePercentCommitments() {
  return useQuery({
    queryKey: queryKeys.performance.fivePercentCommitments(),
    queryFn: async (): Promise<MyCommitments | null> => {
      const response = await fetch(BASE_URL, { credentials: 'include' });
      await ensureOk(response, 'Failed to load your commitments');
      const payload = (await response.json()) as { data: MyCommitments | null };
      return payload.data;
    },
  });
}

/** Optimistic: ticking your own commitment is deterministic and reversible. */
export function useToggleFivePercentCommitment() {
  const queryClient = useQueryClient();

  return useMutation(
    createOptimisticMutation<MyCommitments, ToggleCommitmentVariables>(queryClient, {
      mutationFn: async (variables) => {
        const response = await fetch(BASE_URL, {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(variables),
        });
        await ensureOk(response, 'Failed to update commitment');
        const payload = (await response.json()) as { data: MyCommitments };
        return payload.data;
      },
      queryKey: queryKeys.performance.fivePercentCommitments(),
      optimisticUpdate: (current, { reflectionId, area, completed }) => {
        const data = current as MyCommitments | null | undefined;
        if (!data || data.reflectionId !== reflectionId) return current;
        return {
          ...data,
          commitments: data.commitments.map((commitment) =>
            commitment.area === area
              ? { ...commitment, completedAt: completed ? new Date().toISOString() : null }
              : commitment
          ),
        };
      },
    })
  );
}
