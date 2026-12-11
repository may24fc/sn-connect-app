'use client';

import { requestInvalidate, rollbackOrRefetch } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { type Query, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

/** Cache keys touched (`meta.affects`) by Revenue Forecast entry and goal mutations. */
const REVENUE_FORECAST_AFFECTS = [queryKeys.revenueForecast.all];

export interface RevenueForecastGoal {
  id: string;
  year: number;
  goalAmountAud: number;
  label: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

interface RevenueForecastGoalRow {
  id: string;
  year: number;
  goal_amount_aud: number;
  label: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

interface RevenueForecastGoalsResponse {
  data: Array<RevenueForecastGoalRow>;
}

/** `POST /api/revenue-forecast/goals` answers with exactly the inserted goal. */
interface RevenueForecastGoalCreatedResponse {
  data: RevenueForecastGoalRow;
}

interface CreateGoalPayload {
  year: number;
  goalAmountAud: number;
  label?: string | null;
  sortOrder?: number;
}

async function readJson<T>(response: Response, fallbackMessage: string): Promise<T> {
  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: fallbackMessage }));
    throw new Error(payload.error || fallbackMessage);
  }

  return response.json() as Promise<T>;
}

function mapGoal(goal: RevenueForecastGoalRow): RevenueForecastGoal {
  return {
    id: goal.id,
    year: goal.year,
    goalAmountAud: Number(goal.goal_amount_aud ?? 0),
    label: goal.label,
    sortOrder: goal.sort_order,
    createdAt: goal.created_at,
    updatedAt: goal.updated_at,
  };
}

function mapGoals(payload: RevenueForecastGoalsResponse): Array<RevenueForecastGoal> {
  return payload.data.map(mapGoal);
}

const OPTIMISTIC_GOAL_PREFIX = 'optimistic-goal-';

/** A goal still waiting for its create to return a server id; it cannot be deleted yet. */
export function isOptimisticGoalId(id: string): boolean {
  return id.startsWith(OPTIMISTIC_GOAL_PREFIX);
}

/** Matches the goals queries whose list can contain `year`: that year's and the unfiltered one. */
function listsYear(year: number): (query: Query) => boolean {
  return (query) => {
    const filter = query.queryKey[queryKeys.revenueForecast.goalsAll().length];
    return filter === year || filter === 'all';
  };
}

export function useRevenueForecastGoals(year?: number, enabled = true) {
  return useQuery({
    queryKey: queryKeys.revenueForecast.goals(year),
    enabled,
    queryFn: async (): Promise<Array<RevenueForecastGoal>> => {
      const params = typeof year === 'number' ? `?year=${year}` : '';
      const response = await fetch(`/api/revenue-forecast/goals${params}`);
      const payload = await readJson<RevenueForecastGoalsResponse>(
        response,
        'Failed to load Revenue Forecast goals'
      );
      return mapGoals(payload);
    },
  });
}

export function useCreateRevenueForecastGoal() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { affects: REVENUE_FORECAST_AFFECTS },
    mutationFn: async (payload: CreateGoalPayload): Promise<RevenueForecastGoal> => {
      const response = await fetch('/api/revenue-forecast/goals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await readJson<RevenueForecastGoalCreatedResponse>(
        response,
        'Failed to create Revenue Forecast goal'
      );
      return mapGoal(data.data);
    },
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.revenueForecast.goalsAll() });
      const previousGoals = queryClient.getQueriesData<Array<RevenueForecastGoal>>({
        queryKey: queryKeys.revenueForecast.goalsAll(),
      });
      const optimisticGoal: RevenueForecastGoal = {
        id: `${OPTIMISTIC_GOAL_PREFIX}${crypto.randomUUID()}`,
        year: payload.year,
        goalAmountAud: payload.goalAmountAud,
        label: payload.label ?? null,
        sortOrder: payload.sortOrder ?? 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      queryClient.setQueriesData<Array<RevenueForecastGoal>>(
        { queryKey: queryKeys.revenueForecast.goalsAll(), predicate: listsYear(payload.year) },
        (old) => (old ? [...old, optimisticGoal] : old)
      );
      return { previousGoals, optimisticGoal };
    },
    // Swap this create's temporary row for exactly the goal the server inserted, by id.
    onSuccess: (created, _payload, context) => {
      if (!context) return;
      const temporaryId = context.optimisticGoal.id;
      queryClient.setQueriesData<Array<RevenueForecastGoal>>(
        { queryKey: queryKeys.revenueForecast.goalsAll() },
        (old) => old?.map((goal) => (goal.id === temporaryId ? created : goal))
      );
    },
    onError: (_error, _payload, context) => {
      if (!context) return;
      rollbackOrRefetch(queryClient, REVENUE_FORECAST_AFFECTS, () => {
        for (const [key, data] of context.previousGoals) {
          queryClient.setQueryData(key, data);
        }
      });
    },
    onSettled: () => {
      requestInvalidate(queryClient, [queryKeys.revenueForecast.goalsAll()]);
    },
  });
}

export function useDeleteRevenueForecastGoal() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { affects: REVENUE_FORECAST_AFFECTS },
    mutationFn: async (id: string): Promise<void> => {
      const response = await fetch(`/api/revenue-forecast/goals/${id}`, {
        method: 'DELETE',
      });

      await readJson<{ success: boolean }>(response, 'Failed to delete Revenue Forecast goal');
    },
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.revenueForecast.goalsAll() });
      const previousGoals = queryClient.getQueriesData<Array<RevenueForecastGoal>>({
        queryKey: queryKeys.revenueForecast.goalsAll(),
      });
      queryClient.setQueriesData<Array<RevenueForecastGoal>>(
        { queryKey: queryKeys.revenueForecast.goalsAll() },
        (old) => old?.filter((goal) => goal.id !== id)
      );
      return { previousGoals };
    },
    onError: (_error, _id, context) => {
      if (!context) return;
      rollbackOrRefetch(queryClient, REVENUE_FORECAST_AFFECTS, () => {
        for (const [key, data] of context.previousGoals) {
          queryClient.setQueryData(key, data);
        }
      });
    },
    onSettled: () => {
      requestInvalidate(queryClient, [queryKeys.revenueForecast.goalsAll()]);
    },
  });
}
