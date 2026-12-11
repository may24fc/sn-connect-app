import { beginOptimistic, canRollback, settleOptimistic } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { stageFormDataFiles } from '@/lib/storage/stage-form-data';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export interface OKRTargetEvidenceRow {
  id: string;
  okr_target_id: string;
  submitted_by: string;
  evidence_type: 'link' | 'note' | 'file';
  content: string;
  label: string | null;
  file_name: string | null;
  file_size: number | null;
  mime_type: string | null;
  created_at: string;
  updated_at: string;
  submitted_by_name: string;
  download_url?: string | null;
}

/**
 * Evidence lists live under `queryKeys.performance.all`, which every
 * performance mutation reconciles, so evidence mutations join that family.
 */
const PERFORMANCE_FAMILY = queryKeys.performance.all;

export function useOKRTargetEvidence(okrTargetId: string | null | undefined) {
  return useQuery({
    queryKey: queryKeys.performance.okrTargetEvidence(okrTargetId || ''),
    queryFn: async (): Promise<{ data: Array<OKRTargetEvidenceRow> }> => {
      if (!okrTargetId) throw new Error('OKR target ID is required');
      const response = await fetch(`/api/performance/okr-targets/${okrTargetId}/evidence`);
      if (!response.ok) throw new Error('Failed to fetch evidence');
      return response.json();
    },
    enabled: !!okrTargetId,
  });
}

export function useCreateOKRTargetEvidence(okrTargetId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (
      payload:
        | { file: File; label?: string | null }
        | { evidenceType: 'link' | 'note'; content: string; label?: string | null }
    ): Promise<{
      data: OKRTargetEvidenceRow;
    }> => {
      const requestInit: RequestInit = { method: 'POST' };

      if ('file' in payload) {
        const formData = new FormData();
        formData.set('file', payload.file);
        if (payload.label) {
          formData.set('label', payload.label);
        }
        requestInit.body = await stageFormDataFiles(formData);
      } else {
        requestInit.headers = { 'Content-Type': 'application/json' };
        requestInit.body = JSON.stringify(payload);
      }

      const response = await fetch(
        `/api/performance/okr-targets/${okrTargetId}/evidence`,
        requestInit
      );

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to submit evidence');
      }

      return response.json();
    },
    onSuccess: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.okrTargetEvidence(okrTargetId),
      ]);
    },
  });
}

export function useDeleteOKRTargetEvidence(okrTargetId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (evidenceId: string): Promise<void> => {
      const response = await fetch(
        `/api/performance/okr-targets/${okrTargetId}/evidence?evidenceId=${evidenceId}`,
        { method: 'DELETE' }
      );

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to delete evidence');
      }
    },
    onMutate: async (evidenceId) => {
      const token = beginOptimistic(queryClient, PERFORMANCE_FAMILY);
      const queryKey = queryKeys.performance.okrTargetEvidence(okrTargetId);
      await queryClient.cancelQueries({ queryKey });
      const previousEvidence = queryClient.getQueryData<{ data: OKRTargetEvidenceRow[] }>(queryKey);
      queryClient.setQueryData<{ data: OKRTargetEvidenceRow[] }>(queryKey, (current) =>
        current ? { ...current, data: current.data.filter((evidence) => evidence.id !== evidenceId) } : current
      );
      return { previousEvidence, token };
    },
    onError: (_error, _evidenceId, context) => {
      if (!context || !canRollback(queryClient, PERFORMANCE_FAMILY, context.token)) return;
      queryClient.setQueryData(
        queryKeys.performance.okrTargetEvidence(okrTargetId),
        context?.previousEvidence
      );
    },
    onSettled: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.okrTargetEvidence(okrTargetId),
      ]);
    },
  });
}
