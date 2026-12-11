'use client';

import { requestInvalidate, rollbackOrRefetch } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { type Query, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

/** Cache keys touched (`meta.affects`) by Revenue Forecast entry and goal mutations. */
const REVENUE_FORECAST_AFFECTS = [queryKeys.revenueForecast.all];

export interface RevenueForecastEntry {
  id: string;
  year: number;
  month: number;
  actualRevenueAud: number;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RevenueForecastEntriesResponse {
  data: Array<{
    id: string;
    year: number;
    month: number;
    actual_revenue_aud: number;
    notes: string | null;
    created_at: string;
    updated_at: string;
  }>;
}

interface UpsertEntryPayload {
  year: number;
  month: number;
  actualRevenueAud: number;
  notes?: string | null;
}

interface UpdateEntryPayload {
  id: string;
  actualRevenueAud?: number;
  notes?: string | null;
}

async function readJson<T>(response: Response, fallbackMessage: string): Promise<T> {
  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: fallbackMessage }));
    throw new Error(payload.error || fallbackMessage);
  }

  return response.json() as Promise<T>;
}

function mapEntries(payload: RevenueForecastEntriesResponse): Array<RevenueForecastEntry> {
  return payload.data.map((entry) => ({
    id: entry.id,
    year: entry.year,
    month: entry.month,
    actualRevenueAud: Number(entry.actual_revenue_aud ?? 0),
    notes: entry.notes,
    createdAt: entry.created_at,
    updatedAt: entry.updated_at,
  }));
}

/** Matches the entries queries whose list can contain `year`: that year's and the unfiltered one. */
function listsYear(year: number): (query: Query) => boolean {
  return (query) => {
    const filter = query.queryKey[queryKeys.revenueForecast.entriesAll().length];
    return filter === year || filter === 'all';
  };
}

export function useRevenueForecastEntries(year?: number, enabled = true) {
  return useQuery({
    queryKey: queryKeys.revenueForecast.entries(year),
    enabled,
    queryFn: async (): Promise<Array<RevenueForecastEntry>> => {
      const params = typeof year === 'number' ? `?year=${year}` : '';
      const response = await fetch(`/api/revenue-forecast/entries${params}`);
      const payload = await readJson<RevenueForecastEntriesResponse>(
        response,
        'Failed to load Revenue Forecast entries'
      );
      return mapEntries(payload);
    },
  });
}

export function useUpsertRevenueForecastEntry() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { affects: REVENUE_FORECAST_AFFECTS },
    mutationFn: async (payload: UpsertEntryPayload): Promise<Array<RevenueForecastEntry>> => {
      const response = await fetch('/api/revenue-forecast/entries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await readJson<RevenueForecastEntriesResponse>(
        response,
        'Failed to save Revenue Forecast entry'
      );
      return mapEntries(data);
    },
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.revenueForecast.entriesAll() });
      const previousEntries = queryClient.getQueriesData<Array<RevenueForecastEntry>>({
        queryKey: queryKeys.revenueForecast.entriesAll(),
      });
      const optimisticId = `optimistic-entry-${payload.year}-${payload.month}`;
      queryClient.setQueriesData<Array<RevenueForecastEntry>>(
        { queryKey: queryKeys.revenueForecast.entriesAll(), predicate: listsYear(payload.year) },
        (old) => {
          if (!old) return old;
          const optimisticEntry: RevenueForecastEntry = {
            id: optimisticId,
            year: payload.year,
            month: payload.month,
            actualRevenueAud: payload.actualRevenueAud,
            notes: payload.notes ?? null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          const existingIndex = old.findIndex(
            (entry) => entry.year === payload.year && entry.month === payload.month
          );
          return existingIndex === -1
            ? [...old, optimisticEntry]
            : old.map((entry, index) => (index === existingIndex ? { ...entry, ...optimisticEntry } : entry));
        }
      );
      return { previousEntries };
    },
    onError: (_error, _payload, context) => {
      if (!context) return;
      rollbackOrRefetch(queryClient, REVENUE_FORECAST_AFFECTS, () => {
        for (const [key, data] of context.previousEntries) {
          queryClient.setQueryData(key, data);
        }
      });
    },
    onSettled: () => {
      requestInvalidate(queryClient, [queryKeys.revenueForecast.entriesAll()]);
    },
  });
}

export function useUpdateRevenueForecastEntry() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { affects: REVENUE_FORECAST_AFFECTS },
    mutationFn: async (payload: UpdateEntryPayload): Promise<void> => {
      const response = await fetch(`/api/revenue-forecast/entries/${payload.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(payload.actualRevenueAud !== undefined
            ? { actualRevenueAud: payload.actualRevenueAud }
            : {}),
          ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
        }),
      });

      await readJson<{ success: boolean }>(response, 'Failed to update Revenue Forecast entry');
    },
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.revenueForecast.entriesAll() });
      const previousEntries = queryClient.getQueriesData<Array<RevenueForecastEntry>>({
        queryKey: queryKeys.revenueForecast.entriesAll(),
      });
      queryClient.setQueriesData<Array<RevenueForecastEntry>>(
        { queryKey: queryKeys.revenueForecast.entriesAll() },
        (old) =>
          old
            ? old.map((entry) =>
                entry.id === payload.id
                  ? {
                      ...entry,
                      ...(payload.actualRevenueAud !== undefined
                        ? { actualRevenueAud: payload.actualRevenueAud }
                        : {}),
                      ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
                      updatedAt: new Date().toISOString(),
                    }
                  : entry
              )
            : old
      );
      return { previousEntries };
    },
    onError: (_error, _payload, context) => {
      if (!context) return;
      rollbackOrRefetch(queryClient, REVENUE_FORECAST_AFFECTS, () => {
        for (const [key, data] of context.previousEntries) {
          queryClient.setQueryData(key, data);
        }
      });
    },
    onSettled: () => {
      requestInvalidate(queryClient, [queryKeys.revenueForecast.entriesAll()]);
    },
  });
}

export function useDeleteRevenueForecastEntry() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { affects: REVENUE_FORECAST_AFFECTS },
    mutationFn: async (id: string): Promise<void> => {
      const response = await fetch(`/api/revenue-forecast/entries/${id}`, {
        method: 'DELETE',
      });

      await readJson<{ success: boolean }>(response, 'Failed to delete Revenue Forecast entry');
    },
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.revenueForecast.entriesAll() });
      const previousEntries = queryClient.getQueriesData<Array<RevenueForecastEntry>>({
        queryKey: queryKeys.revenueForecast.entriesAll(),
      });
      queryClient.setQueriesData<Array<RevenueForecastEntry>>(
        { queryKey: queryKeys.revenueForecast.entriesAll() },
        (old) => old?.filter((entry) => entry.id !== id)
      );
      return { previousEntries };
    },
    onError: (_error, _id, context) => {
      if (!context) return;
      rollbackOrRefetch(queryClient, REVENUE_FORECAST_AFFECTS, () => {
        for (const [key, data] of context.previousEntries) {
          queryClient.setQueryData(key, data);
        }
      });
    },
    onSettled: () => {
      requestInvalidate(queryClient, [queryKeys.revenueForecast.entriesAll()]);
    },
  });
}
