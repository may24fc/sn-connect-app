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

interface RevenueForecastGoalsResponse {
  data: Array<{
    id: string;
    year: number;
    goal_amount_aud: number;
    label: string | null;
    sort_order: number;
    created_at: string;
    updated_at: string;
  }>;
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

function mapGoals(payload: RevenueForecastGoalsResponse): Array<RevenueForecastGoal> {
  return payload.data.map((goal) => ({
    id: goal.id,
    year: goal.year,
    goalAmountAud: Number(goal.goal_amount_aud ?? 0),
    label: goal.label,
    sortOrder: goal.sort_order,
    createdAt: goal.created_at,
    updatedAt: goal.updated_at,
  }));
}

const OPTIMISTIC_GOAL_PREFIX = 'optimistic-goal-';

/** A goal still waiting for its create to return a server id; it cannot be deleted yet. */
export function isOptimisticGoalId(id: string): boolean {
  return id.startsWith(OPTIMISTIC_GOAL_PREFIX);
}

/**
 * The server row for a created goal. The create route answers with the whole year's
 * list, so the new goal is the newest row not already in the cached list that matches
 * what was submitted.
 */
function createdGoalIn(
  goals: ReadonlyArray<RevenueForecastGoal>,
  optimistic: RevenueForecastGoal,
  cachedIds: ReadonlySet<string>
): RevenueForecastGoal | undefined {
  return goals
    .filter(
      (goal) =>
        !cachedIds.has(goal.id) &&
        goal.year === optimistic.year &&
        goal.goalAmountAud === optimistic.goalAmountAud &&
        goal.label === optimistic.label &&
        goal.sortOrder === optimistic.sortOrder
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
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
    mutationFn: async (payload: CreateGoalPayload): Promise<Array<RevenueForecastGoal>> => {
      const response = await fetch('/api/revenue-forecast/goals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await readJson<RevenueForecastGoalsResponse>(
        response,
        'Failed to create Revenue Forecast goal'
      );
      return mapGoals(data);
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
    // Swap the temporary row for the server row, so it has a real id before the refetch.
    onSuccess: (goals, payload, context) => {
      if (!context) return;
      const { optimisticGoal } = context;
      queryClient.setQueriesData<Array<RevenueForecastGoal>>(
        { queryKey: queryKeys.revenueForecast.goalsAll(), predicate: listsYear(payload.year) },
        (old) => {
          if (!old) return old;
          const created = createdGoalIn(goals, optimisticGoal, new Set(old.map((goal) => goal.id)));
          return created
            ? old.map((goal) => (goal.id === optimisticGoal.id ? created : goal))
            : old;
        }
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
