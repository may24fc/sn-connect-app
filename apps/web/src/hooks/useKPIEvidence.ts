import { requestInvalidate, rollbackOrRefetch } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import type { KPIEvidenceType } from '@hr-portal/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

/**
 * Stable family declared in `meta.affects`. It must not depend on props: a
 * re-render copies new options, `meta` included, onto a pending mutation.
 */
const KPI_EVIDENCE_AFFECTS = [queryKeys.performance.kpiEvidenceAll()];

export interface KPIEvidenceRow {
  id: string;
  kpi_id: string;
  submitted_by: string;
  evidence_type: KPIEvidenceType;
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

export function useKPIEvidence(kpiId: string | null | undefined) {
  return useQuery({
    queryKey: queryKeys.performance.kpiEvidence(kpiId || ''),
    queryFn: async (): Promise<{ data: KPIEvidenceRow[] }> => {
      if (!kpiId) throw new Error('KPI ID is required');
      const response = await fetch(`/api/performance/kpis/${kpiId}/evidence`);
      if (!response.ok) throw new Error('Failed to fetch evidence');
      return response.json();
    },
    enabled: !!kpiId,
  });
}

export function useDeleteKPIEvidence(kpiId: string) {
  const queryClient = useQueryClient();

  const affects = [queryKeys.performance.kpiEvidence(kpiId)];

  return useMutation({
    meta: { affects: KPI_EVIDENCE_AFFECTS },
    mutationFn: async (evidenceId: string): Promise<void> => {
      const response = await fetch(
        `/api/performance/kpis/${kpiId}/evidence?evidenceId=${evidenceId}`,
        { method: 'DELETE' }
      );
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to delete evidence');
      }
    },
    onMutate: async (evidenceId) => {
      const queryKey = queryKeys.performance.kpiEvidence(kpiId);
      await queryClient.cancelQueries({ queryKey });
      const previousEvidence = queryClient.getQueryData<{ data: KPIEvidenceRow[] }>(queryKey);
      queryClient.setQueryData<{ data: KPIEvidenceRow[] }>(queryKey, (current) =>
        current
          ? { ...current, data: current.data.filter((evidence) => evidence.id !== evidenceId) }
          : current
      );
      return { previousEvidence };
    },
    onError: (_error, _evidenceId, context) => {
      if (!context) return;
      rollbackOrRefetch(queryClient, KPI_EVIDENCE_AFFECTS, () => {
        queryClient.setQueryData(
          queryKeys.performance.kpiEvidence(kpiId),
          context.previousEvidence
        );
      });
    },
    onSettled: () => {
      requestInvalidate(queryClient, affects);
    },
  });
}
