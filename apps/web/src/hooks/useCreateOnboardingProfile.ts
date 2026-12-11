import { requestInvalidate } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { useMutation, useQueryClient } from '@tanstack/react-query';

export function useCreateOnboardingProfile() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: Record<string, unknown>) => {
      const response = await fetch('/api/onboarding/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const error = await response
          .json()
          .catch(() => ({ error: 'Failed to create onboarding profile' }));
        throw new Error(error.error || 'Failed to create onboarding profile');
      }

      return response.json();
    },
    onSuccess: () => {
      requestInvalidate(queryClient, [queryKeys.onboarding.profile()]);
      requestInvalidate(queryClient, [queryKeys.onboarding.all]);
    },
  });
}
