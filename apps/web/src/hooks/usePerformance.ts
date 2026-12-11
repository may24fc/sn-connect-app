import { beginOptimistic, canRollback, settleOptimistic } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import type {
  UpdateReviewCycleInput,
} from '@/lib/schemas/performance.schema';
import type {
  KPI,
  KPIType,
  OKR,
  OKRTarget,
  OKRTargetId,
  PerformanceCycle,
  PerformanceRating,
  ReviewStatus,
  TargetMetricType,
} from '@hr-portal/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

interface ReviewCycleRow {
  id: string;
  name: string;
  description: string | null;
  start_date: string;
  end_date: string;
  okr_submission_deadline: string | null;
  kpi_submission_deadline: string | null;
  self_review_deadline: string | null;
  status: 'draft' | 'active' | 'completed' | 'archived';
  created_at: string;
  updated_at: string;
}

interface OkrRow {
  id: string;
  employee_id: string;
  cycle_id: string | null;
  objective: string;
  description: string | null;
  key_results: Array<{
    id?: string;
    description?: string;
    targetValue?: number;
    currentValue?: number;
    unit?: string;
    weight?: number;
    progressPercentage?: number;
  }>;
  progress: number | null;
  status: string | null;
  weight: number | null;
  admin_rating: PerformanceRating | null;
  admin_comments: string | null;
  evaluated_by: string | null;
  evaluated_at: string | null;
  evaluator_first_name: string | null;
  evaluator_role: string | null;
  created_at: string;
  updated_at: string;
}

interface KpiRow {
  id: string;
  employee_id: string;
  cycle_id: string | null;
  name: string;
  kpi_type: KPIType;
  target_value: number;
  current_value: number;
  unit: string | null;
  self_rating: number | null;
  rubric_1: string | null;
  rubric_2: string | null;
  rubric_3: string | null;
  rubric_4: string | null;
  period_start: string;
  period_end: string;
  created_at: string;
  updated_at: string;
}

interface OkrTargetRow {
  id: string;
  okr_id: string;
  employee_id: string;
  cycle_id: string | null;
  name: string;
  description: string | null;
  metric_type: TargetMetricType;
  start_value: number | null;
  target_value: number;
  current_value: number | null;
  unit: string | null;
  weight: number | null;
  sort_order: number | null;
  admin_rating: string | null;
  admin_comments: string | null;
  rubric_1: string | null;
  rubric_2: string | null;
  rubric_3: string | null;
  rubric_4: string | null;
  self_rating: number | null;
  created_at: string;
  updated_at: string;
}

interface ReviewRow {
  id: string;
  cycle_id: string;
  employee_id: string;
  reviewer_id: string | null;
  status: 'pending' | 'self_review' | 'manager_review' | 'completed';
  self_rating?: number | null;
  self_comments?: string | null;
  manager_rating?: number | null;
  manager_comments?: string | null;
  final_rating?: number | null;
  goals_for_next_period?: string | null;
  submitted_at?: string | null;
  completed_at?: string | null;
}

export interface PerformanceReviewRecord {
  id: string;
  cycleId: string;
  employeeId: string;
  reviewerId: string | null;
  status: ReviewStatus;
  selfRating: number | null;
  selfComments: string | null;
  managerRating: number | null;
  managerComments: string | null;
  finalRating: number | null;
  goalsForNextPeriod: string | null;
  submittedAt: string | null;
  completedAt: string | null;
}

function mapCycleStatus(status: ReviewCycleRow['status']): PerformanceCycle['status'] {
  if (status === 'active') return 'active';
  if (status === 'draft') return 'draft';
  return 'closed';
}

function mapReviewStatus(status: ReviewRow['status']): ReviewStatus {
  if (status === 'pending') return 'pending_self';
  if (status === 'self_review') return 'pending_manager';
  if (status === 'manager_review') return 'pending_hr';
  return 'completed';
}

function toUiCycle(row: ReviewCycleRow): PerformanceCycle {
  return {
    id: row.id as PerformanceCycle['id'],
    name: row.name,
    startDate: row.start_date,
    endDate: row.end_date,
    status: mapCycleStatus(row.status),
    ...(row.okr_submission_deadline ? { okrSubmissionDeadline: row.okr_submission_deadline } : {}),
    ...(row.kpi_submission_deadline ? { kpiSubmissionDeadline: row.kpi_submission_deadline } : {}),
    ...(row.self_review_deadline ? { selfAssessmentDeadline: row.self_review_deadline } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toUiOKR(row: OkrRow): OKR {
  const keyResults = Array.isArray(row.key_results) ? row.key_results : [];
  const mappedKeyResults = keyResults.map((keyResult, index) => ({
    id: (keyResult.id || `${row.id}-kr-${index}`) as OKR['keyResults'][0]['id'],
    okrId: row.id as OKR['keyResults'][0]['okrId'],
    description: keyResult.description || 'Key result',
    targetValue: Number(keyResult.targetValue ?? 0),
    currentValue: Number(keyResult.currentValue ?? 0),
    unit: keyResult.unit || '',
    weight: Number(keyResult.weight ?? 0),
    progressPercentage: Number(keyResult.progressPercentage ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));

  return {
    id: row.id as OKR['id'],
    employeeId: row.employee_id as OKR['employeeId'],
    cycleId: (row.cycle_id || 'uncategorized') as OKR['cycleId'],
    objective: row.objective,
    ...(row.description ? { description: row.description } : {}),
    status: (row.status || 'in_progress') as OKR['status'],
    weight: Number(row.weight ?? 1),
    progressPercentage: Number(row.progress ?? 0),
    ...(row.admin_rating ? { adminRating: row.admin_rating } : {}),
    ...(row.admin_comments ? { adminComments: row.admin_comments } : {}),
    ...(row.evaluated_by ? { evaluatedBy: row.evaluated_by } : {}),
    ...(row.evaluated_at ? { evaluatedAt: row.evaluated_at } : {}),
    ...(row.evaluator_first_name !== undefined
      ? { evaluatorFirstName: row.evaluator_first_name }
      : {}),
    ...(row.evaluator_role !== undefined ? { evaluatorRole: row.evaluator_role } : {}),
    targets: [], // Populated separately via useOKRTargets
    keyResults: mappedKeyResults,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function calculateTargetProgress(target: OkrTargetRow): number {
  const current = Number(target.current_value ?? 0);
  const targetVal = Number(target.target_value);

  switch (target.metric_type) {
    case 'boolean':
      return current >= 1 ? 100 : 0;
    case 'scale':
      return target.self_rating ? Math.round((target.self_rating / 4) * 100) : 0;
    case 'number':
    case 'currency':
      return targetVal > 0 ? Math.min(Math.round((current / targetVal) * 100), 100) : 0;
    case 'tasks':
      return targetVal > 0 ? Math.min(Math.round((current / targetVal) * 100), 100) : 0;
    default:
      return 0;
  }
}

function toUiOKRTarget(row: OkrTargetRow): OKRTarget {
  return {
    id: row.id as OKRTargetId,
    okrId: row.okr_id as OKR['id'],
    employeeId: row.employee_id as OKR['employeeId'],
    cycleId: row.cycle_id as OKR['cycleId'] | null,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    metricType: row.metric_type,
    startValue: Number(row.start_value ?? 0),
    targetValue: Number(row.target_value),
    currentValue: Number(row.current_value ?? 0),
    ...(row.unit ? { unit: row.unit } : {}),
    weight: Number(row.weight ?? 1),
    sortOrder: Number(row.sort_order ?? 0),
    progressPercentage: Math.max(0, calculateTargetProgress(row)),
    ...(row.rubric_1 ? { rubric1: row.rubric_1 } : {}),
    ...(row.rubric_2 ? { rubric2: row.rubric_2 } : {}),
    ...(row.rubric_3 ? { rubric3: row.rubric_3 } : {}),
    ...(row.rubric_4 ? { rubric4: row.rubric_4 } : {}),
    ...(row.admin_rating ? { adminRating: row.admin_rating as PerformanceRating } : {}),
    ...(row.admin_comments ? { adminComments: row.admin_comments } : {}),
    selfRating: row.self_rating ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toUiKPI(row: KpiRow): KPI {
  const target = Number(row.target_value || 0);
  const actual = Number(row.current_value || 0);
  const kpiType = (row.kpi_type || 'numeric') as KPIType;

  let score: number;
  if (kpiType === 'scale') {
    score = row.self_rating ? Math.round((row.self_rating / 4) * 100) : 0;
  } else {
    score = target > 0 ? Math.round((actual / target) * 100) : 0;
  }

  return {
    id: row.id as KPI['id'],
    employeeId: row.employee_id as KPI['employeeId'],
    cycleId: (row.cycle_id || 'uncategorized') as KPI['cycleId'],
    name: row.name,
    kpiType,
    target,
    actual,
    unit: row.unit || '',
    weight: 0,
    score,
    selfRating: row.self_rating ?? null,
    rubric1: row.rubric_1 ?? null,
    rubric2: row.rubric_2 ?? null,
    rubric3: row.rubric_3 ?? null,
    rubric4: row.rubric_4 ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Mutation family shared by every performance (cycle, OKR, KPI, target) mutation. */
const PERFORMANCE_FAMILY = queryKeys.performance.all;

export function usePerformanceCycles() {
  return useQuery({
    queryKey: queryKeys.performance.cycles(),
    queryFn: async (): Promise<Array<PerformanceCycle>> => {
      const response = await fetch('/api/performance/cycles', { cache: 'no-store' });
      if (!response.ok) throw new Error('Failed to fetch cycles');
      const payload = (await response.json()) as { data: Array<ReviewCycleRow> };
      return (payload.data || []).map(toUiCycle);
    },
  });
}

export function usePerformanceOKRs(cycleId?: string) {
  return useQuery({
    queryKey: [...queryKeys.performance.okrs(), cycleId || 'all'],
    queryFn: async (): Promise<Array<OKR>> => {
      const params = new URLSearchParams();
      if (cycleId) params.set('cycleId', cycleId);
      const response = await fetch(`/api/performance/okrs?${params.toString()}`);
      if (!response.ok) throw new Error('Failed to fetch OKRs');
      const payload = (await response.json()) as { data: Array<OkrRow> };
      return (payload.data || []).map(toUiOKR);
    },
  });
}

export function useMyPerformanceOKRs(cycleId?: string) {
  return useQuery({
    queryKey: [...queryKeys.performance.okrs(), 'self', cycleId || 'all'],
    queryFn: async (): Promise<Array<OKR>> => {
      const params = new URLSearchParams();
      params.set('scope', 'self');
      if (cycleId) params.set('cycleId', cycleId);
      const response = await fetch(`/api/performance/okrs?${params.toString()}`);
      if (!response.ok) throw new Error('Failed to fetch OKRs');
      const payload = (await response.json()) as { data: Array<OkrRow> };
      return (payload.data || []).map(toUiOKR);
    },
  });
}

export function usePerformanceKPIs(cycleId?: string) {
  return useQuery({
    queryKey: [...queryKeys.performance.kpis(), cycleId || 'all'],
    queryFn: async (): Promise<Array<KPI>> => {
      const params = new URLSearchParams();
      if (cycleId) params.set('cycleId', cycleId);
      const response = await fetch(`/api/performance/kpis?${params.toString()}`);
      if (!response.ok) throw new Error('Failed to fetch KPIs');
      const payload = (await response.json()) as { data: Array<KpiRow> };
      return (payload.data || []).map(toUiKPI);
    },
  });
}

export function usePerformanceReviews(cycleId?: string, employeeId?: string) {
  return useQuery({
    queryKey: [...queryKeys.performance.reviews(), cycleId || 'all', employeeId || 'self'],
    queryFn: async (): Promise<Array<PerformanceReviewRecord>> => {
      const params = new URLSearchParams();
      if (cycleId) params.set('cycleId', cycleId);
      if (employeeId) params.set('employeeId', employeeId);
      const response = await fetch(`/api/performance/reviews?${params.toString()}`, {
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('Failed to fetch reviews');
      const payload = (await response.json()) as { data: Array<ReviewRow> };
      return (payload.data || []).map((row) => ({
        id: row.id,
        cycleId: row.cycle_id,
        employeeId: row.employee_id,
        reviewerId: row.reviewer_id,
        status: mapReviewStatus(row.status),
        selfRating: row.self_rating ?? null,
        selfComments: row.self_comments ?? null,
        managerRating: row.manager_rating ?? null,
        managerComments: row.manager_comments ?? null,
        finalRating: row.final_rating ?? null,
        goalsForNextPeriod: row.goals_for_next_period ?? null,
        submittedAt: row.submitted_at ?? null,
        completedAt: row.completed_at ?? null,
      }));
    },
  });
}

export function useCreatePerformanceReview() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: {
      cycleId: string;
      employeeId: string;
      reviewerId?: string | null;
      status?: 'pending' | 'self_review' | 'manager_review' | 'completed';
      selfRating?: number | null;
      selfComments?: string | null;
      managerRating?: number | null;
      managerComments?: string | null;
      finalRating?: number | null;
      goalsForNextPeriod?: string | null;
    }) => {
      const response = await fetch('/api/performance/reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const error = (await response.json()) as { error?: string };
        throw new Error(error.error || 'Failed to create performance review');
      }

      return response.json();
    },
    onSuccess: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.reviews(),
        queryKeys.performance.all,
      ]);
    },
  });
}

export function useUpdatePerformanceReview() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: {
      id: string;
      status?: 'pending' | 'self_review' | 'manager_review' | 'completed';
      reviewerId?: string | null;
      selfRating?: number | null;
      selfComments?: string | null;
      managerRating?: number | null;
      managerComments?: string | null;
      finalRating?: number | null;
      goalsForNextPeriod?: string | null;
      submittedAt?: string | null;
      completedAt?: string | null;
    }) => {
      const response = await fetch('/api/performance/reviews', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const error = (await response.json()) as { error?: string };
        throw new Error(error.error || 'Failed to update performance review');
      }

      return response.json();
    },
    onSuccess: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.reviews(),
        queryKeys.performance.all,
      ]);
    },
  });
}

export function useUpdatePerformanceCycle() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: UpdateReviewCycleInput) => {
      const response = await fetch('/api/performance/cycles', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to update cycle');
      }

      return response.json();
    },
    onSuccess: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.cycles(),
        queryKeys.performance.all,
      ]);
    },
  });
}

export function useDeletePerformanceCycle() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (id: string) => {
      const response = await fetch(`/api/performance/cycles?id=${id}`, { method: 'DELETE' });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to delete cycle');
      }

      return response.json();
    },
    onMutate: async (id: string) => {
      const token = beginOptimistic(queryClient, PERFORMANCE_FAMILY);
      await queryClient.cancelQueries({ queryKey: queryKeys.performance.cycles() });

      const previousCycles = queryClient.getQueryData<Array<PerformanceCycle>>(
        queryKeys.performance.cycles()
      );

      if (previousCycles) {
        queryClient.setQueryData<Array<PerformanceCycle>>(
          queryKeys.performance.cycles(),
          previousCycles.filter((cycle) => cycle.id !== id)
        );
      }

      return { previousCycles, token };
    },
    onError: (_error, _id, context) => {
      if (!context || !canRollback(queryClient, PERFORMANCE_FAMILY, context.token)) return;
      if (context?.previousCycles) {
        queryClient.setQueryData(queryKeys.performance.cycles(), context.previousCycles);
      }
    },
    onSettled: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.cycles(),
        queryKeys.performance.all,
      ]);
    },
  });
}

export function useUpdateOKR() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: {
      id: string;
      objective?: string;
      description?: string;
      keyResults?: Array<Record<string, unknown>>;
      progress?: number;
      status?: string;
      weight?: number;
      adminRating?: 'exceptional' | 'exceeds' | 'meets' | 'needs_improvement' | 'unsatisfactory';
      adminComments?: string;
      evaluatedBy?: string;
      evaluatedAt?: string;
    }) => {
      const response = await fetch('/api/performance/okrs', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const error = (await response.json()) as { error?: string };
        throw new Error(error.error || 'Failed to update OKR');
      }
      return response.json();
    },
    onMutate: async (payload) => {
      const token = beginOptimistic(queryClient, PERFORMANCE_FAMILY);
      const queryKey = queryKeys.performance.okrs();
      await queryClient.cancelQueries({ queryKey });
      const previousOkrs = queryClient.getQueryData<OKR[]>(queryKey);
      queryClient.setQueryData<OKR[]>(queryKey, (current) => current?.map((okr) =>
        okr.id !== payload.id ? okr : {
          ...okr,
          ...(payload.objective !== undefined ? { objective: payload.objective } : {}),
          ...(payload.description !== undefined ? { description: payload.description } : {}),
          ...(payload.progress !== undefined ? { progressPercentage: payload.progress } : {}),
          ...(payload.status !== undefined ? { status: payload.status as OKR['status'] } : {}),
          ...(payload.weight !== undefined ? { weight: payload.weight } : {}),
          ...(payload.adminRating !== undefined ? { adminRating: payload.adminRating } : {}),
          ...(payload.adminComments !== undefined ? { adminComments: payload.adminComments } : {}),
          ...(payload.evaluatedBy !== undefined ? { evaluatedBy: payload.evaluatedBy } : {}),
          ...(payload.evaluatedAt !== undefined ? { evaluatedAt: payload.evaluatedAt } : {}),
        } as OKR
      ));
      return { previousOkrs, token };
    },
    onError: (_error, _payload, context) => {
      if (!context || !canRollback(queryClient, PERFORMANCE_FAMILY, context.token)) return;
      queryClient.setQueryData(queryKeys.performance.okrs(), context?.previousOkrs);
    },
    onSettled: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.okrs(),
        queryKeys.performance.all,
      ]);
    },
  });
}

export function useDeleteOKR() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: { id: string }) => {
      const response = await fetch(`/api/performance/okrs?id=${payload.id}`, {
        method: 'DELETE',
      });

      if (!response.ok) {
        const error = (await response.json()) as { error?: string };
        throw new Error(error.error || 'Failed to delete OKR');
      }

      return response.json();
    },
    onMutate: async ({ id }) => {
      const token = beginOptimistic(queryClient, PERFORMANCE_FAMILY);
      const queryKey = queryKeys.performance.okrs();
      await queryClient.cancelQueries({ queryKey });
      const previousOkrs = queryClient.getQueryData<OKR[]>(queryKey);
      queryClient.setQueryData<OKR[]>(queryKey, (current) =>
        current?.filter((okr) => okr.id !== id)
      );
      return { previousOkrs, token };
    },
    onError: (_error, _payload, context) => {
      if (!context || !canRollback(queryClient, PERFORMANCE_FAMILY, context.token)) return;
      queryClient.setQueryData(queryKeys.performance.okrs(), context?.previousOkrs);
    },
    onSettled: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.okrs(),
        queryKeys.performance.all,
      ]);
    },
  });
}

export function useUpdateKPI() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: {
      id: string;
      name?: string;
      targetValue?: number;
      currentValue?: number;
      unit?: string;
      status?: string;
      selfRating?: number | null;
      rubric1?: string;
      rubric2?: string;
      rubric3?: string;
      rubric4?: string;
      adminRating?: 'exceptional' | 'exceeds' | 'meets' | 'needs_improvement' | 'unsatisfactory';
      adminComments?: string;
      evaluatedBy?: string;
      evaluatedAt?: string;
    }) => {
      const response = await fetch('/api/performance/kpis', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const error = (await response.json()) as { error?: string };
        throw new Error(error.error || 'Failed to update KPI');
      }
      return response.json();
    },
    onMutate: async (payload) => {
      const token = beginOptimistic(queryClient, PERFORMANCE_FAMILY);
      const queryKey = queryKeys.performance.kpis();
      await queryClient.cancelQueries({ queryKey });
      const previousKpis = queryClient.getQueryData<KPI[]>(queryKey);
      queryClient.setQueryData<KPI[]>(queryKey, (current) => current?.map((kpi) =>
        kpi.id !== payload.id ? kpi : {
          ...kpi,
          ...(payload.name !== undefined ? { name: payload.name } : {}),
          ...(payload.targetValue !== undefined ? { target: payload.targetValue } : {}),
          ...(payload.currentValue !== undefined ? { actual: payload.currentValue } : {}),
          ...(payload.unit !== undefined ? { unit: payload.unit } : {}),
          ...(payload.selfRating !== undefined ? { selfRating: payload.selfRating } : {}),
          ...(payload.rubric1 !== undefined ? { rubric1: payload.rubric1 } : {}),
          ...(payload.rubric2 !== undefined ? { rubric2: payload.rubric2 } : {}),
          ...(payload.rubric3 !== undefined ? { rubric3: payload.rubric3 } : {}),
          ...(payload.rubric4 !== undefined ? { rubric4: payload.rubric4 } : {}),
          ...(payload.adminRating !== undefined ? { adminRating: payload.adminRating } : {}),
          ...(payload.adminComments !== undefined ? { adminComments: payload.adminComments } : {}),
          ...(payload.evaluatedBy !== undefined ? { evaluatedBy: payload.evaluatedBy } : {}),
          ...(payload.evaluatedAt !== undefined ? { evaluatedAt: payload.evaluatedAt } : {}),
        } as KPI
      ));
      return { previousKpis, token };
    },
    onError: (_error, _payload, context) => {
      if (!context || !canRollback(queryClient, PERFORMANCE_FAMILY, context.token)) return;
      queryClient.setQueryData(queryKeys.performance.kpis(), context?.previousKpis);
    },
    onSettled: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.kpis(),
        queryKeys.performance.all,
      ]);
    },
  });
}

export function useCreateKPI() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: {
      name: string;
      targetValue: number;
      currentValue?: number;
      unit?: string;
      cycleId?: string;
      employeeId?: string;
      periodStart?: string;
      periodEnd?: string;
      kpiType?: KPIType;
      rubric1?: string;
      rubric2?: string;
      rubric3?: string;
      rubric4?: string;
    }) => {
      const response = await fetch('/api/performance/kpis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const error = (await response.json()) as { error?: string };
        throw new Error(error.error || 'Failed to create KPI');
      }

      return response.json() as Promise<{ data: KpiRow }>;
    },
    onSuccess: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.kpis(),
        queryKeys.performance.all,
      ]);
    },
  });
}

export function useCreateOKR() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: {
      objective: string;
      description?: string;
      cycleId?: string;
      keyResults?: Array<Record<string, unknown>>;
      progress?: number;
      status?: string;
      weight?: number;
      employeeId?: string;
    }) => {
      const response = await fetch('/api/performance/okrs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to create OKR');
      }

      return response.json();
    },
    onSuccess: () => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.okrs(),
        queryKeys.performance.all,
      ]);
    },
  });
}

// =============================================
// OKR Target Hooks
// =============================================

export function useOKRTargets(okrId?: string) {
  return useQuery({
    queryKey: queryKeys.performance.okrTargets(okrId),
    queryFn: async (): Promise<Array<OKRTarget>> => {
      const params = new URLSearchParams();
      if (okrId) params.set('okrId', okrId);
      const response = await fetch(`/api/performance/okr-targets?${params.toString()}`);
      if (!response.ok) throw new Error('Failed to fetch targets');
      const payload = (await response.json()) as { data: Array<OkrTargetRow> };
      return (payload.data || []).map(toUiOKRTarget);
    },
    enabled: !!okrId,
  });
}

export function useCreateOKRTarget() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: {
      okrId: string;
      name: string;
      description?: string;
      metricType: TargetMetricType;
      startValue?: number;
      targetValue: number;
      currentValue?: number;
      unit?: string;
      weight?: number;
      sortOrder?: number;
      rubric1?: string;
      rubric2?: string;
      rubric3?: string;
      rubric4?: string;
    }) => {
      const response = await fetch('/api/performance/okr-targets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const error = (await response.json()) as { error?: string };
        throw new Error(error.error || 'Failed to create target');
      }

      return response.json() as Promise<{ data: OkrTargetRow }>;
    },
    onSuccess: (_data, variables) => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.okrTargets(variables.okrId),
        queryKeys.performance.okrs(),
        queryKeys.performance.all,
      ]);
    },
  });
}

export function useUpdateOKRTarget() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: {
      id: string;
      okrId: string; // needed for cache invalidation
      name?: string;
      description?: string;
      metricType?: TargetMetricType;
      startValue?: number;
      targetValue?: number;
      currentValue?: number;
      unit?: string;
      weight?: number;
      sortOrder?: number;
      adminRating?: string;
      adminComments?: string;
      evaluatedBy?: string;
      evaluatedAt?: string;
      rubric1?: string;
      rubric2?: string;
      rubric3?: string;
      rubric4?: string;
      selfRating?: number | null;
    }) => {
      const { okrId: _, ...body } = payload;
      const response = await fetch('/api/performance/okr-targets', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const error = (await response.json()) as { error?: string };
        throw new Error(error.error || 'Failed to update target');
      }

      return response.json();
    },
    onMutate: async (payload) => {
      const token = beginOptimistic(queryClient, PERFORMANCE_FAMILY);
      const queryKey = queryKeys.performance.okrTargets(payload.okrId);
      await queryClient.cancelQueries({ queryKey });
      const previousTargets = queryClient.getQueryData<OKRTarget[]>(queryKey);
      queryClient.setQueryData<OKRTarget[]>(queryKey, (current) => current?.map((target) =>
        target.id !== payload.id ? target : {
          ...target,
          ...(payload.name !== undefined ? { name: payload.name } : {}),
          ...(payload.description !== undefined ? { description: payload.description } : {}),
          ...(payload.metricType !== undefined ? { metricType: payload.metricType } : {}),
          ...(payload.startValue !== undefined ? { startValue: payload.startValue } : {}),
          ...(payload.targetValue !== undefined ? { targetValue: payload.targetValue } : {}),
          ...(payload.currentValue !== undefined ? { currentValue: payload.currentValue } : {}),
          ...(payload.unit !== undefined ? { unit: payload.unit } : {}),
          ...(payload.weight !== undefined ? { weight: payload.weight } : {}),
          ...(payload.sortOrder !== undefined ? { sortOrder: payload.sortOrder } : {}),
          ...(payload.adminRating !== undefined ? { adminRating: payload.adminRating } : {}),
          ...(payload.adminComments !== undefined ? { adminComments: payload.adminComments } : {}),
          ...(payload.rubric1 !== undefined ? { rubric1: payload.rubric1 } : {}),
          ...(payload.rubric2 !== undefined ? { rubric2: payload.rubric2 } : {}),
          ...(payload.rubric3 !== undefined ? { rubric3: payload.rubric3 } : {}),
          ...(payload.rubric4 !== undefined ? { rubric4: payload.rubric4 } : {}),
          ...(payload.selfRating !== undefined ? { selfRating: payload.selfRating } : {}),
        } as OKRTarget
      ));
      return { previousTargets, token };
    },
    onError: (_error, payload, context) => {
      if (!context || !canRollback(queryClient, PERFORMANCE_FAMILY, context.token)) return;
      queryClient.setQueryData(
        queryKeys.performance.okrTargets(payload.okrId),
        context?.previousTargets
      );
    },
    onSettled: (_data, _error, variables) => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.okrTargets(variables.okrId),
        queryKeys.performance.okrs(),
        queryKeys.performance.all,
      ]);
    },
  });
}

export function useDeleteOKRTarget() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PERFORMANCE_FAMILY,
    mutationFn: async (payload: { id: string; okrId: string }) => {
      const response = await fetch(`/api/performance/okr-targets?id=${payload.id}`, {
        method: 'DELETE',
      });

      if (!response.ok) {
        const error = (await response.json()) as { error?: string };
        throw new Error(error.error || 'Failed to delete target');
      }

      return response.json();
    },
    onMutate: async ({ id, okrId }) => {
      const token = beginOptimistic(queryClient, PERFORMANCE_FAMILY);
      const queryKey = queryKeys.performance.okrTargets(okrId);
      await queryClient.cancelQueries({ queryKey });
      const previousTargets = queryClient.getQueryData<OKRTarget[]>(queryKey);
      queryClient.setQueryData<OKRTarget[]>(queryKey, (current) =>
        current?.filter((target) => target.id !== id)
      );
      return { previousTargets, token };
    },
    onError: (_error, payload, context) => {
      if (!context || !canRollback(queryClient, PERFORMANCE_FAMILY, context.token)) return;
      queryClient.setQueryData(
        queryKeys.performance.okrTargets(payload.okrId),
        context?.previousTargets
      );
    },
    onSettled: (_data, _error, variables) => {
      void settleOptimistic(queryClient, PERFORMANCE_FAMILY, [
        queryKeys.performance.okrTargets(variables.okrId),
        queryKeys.performance.okrs(),
        queryKeys.performance.all,
      ]);
    },
  });
}
