import {
  type RevenueForecastEntry,
  useDeleteRevenueForecastEntry,
  useUpsertRevenueForecastEntry,
} from '@/hooks/useRevenueForecastEntries';
import {
  type RevenueForecastGoal,
  isOptimisticGoalId,
  useCreateRevenueForecastGoal,
} from '@/hooks/useRevenueForecastGoals';
import { createQueryClient } from '@/lib/query-client';
import { queryKeys } from '@/lib/query-keys';
import { QueryClientProvider, partialMatchKey } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();

function entry(id: string, year: number, month: number, amount: number): RevenueForecastEntry {
  return {
    id,
    year,
    month,
    actualRevenueAud: amount,
    notes: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function goal(id: string, year: number): RevenueForecastGoal {
  return {
    id,
    year,
    goalAmountAud: 1000,
    label: null,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function deferredResponse() {
  let resolve: (value: Response) => void = () => undefined;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function failedResponse(): Response {
  return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
}

function setup() {
  const queryClient = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, wrapper };
}

describe('revenueForecast query keys', () => {
  it('makes the entries and goals families prefixes of every per-year key', () => {
    const { entries, entriesAll, goals, goalsAll } = queryKeys.revenueForecast;
    expect(partialMatchKey(entries(2026), entriesAll())).toBe(true);
    expect(partialMatchKey(entries(), entriesAll())).toBe(true);
    expect(partialMatchKey(goals(2026), goalsAll())).toBe(true);
    expect(partialMatchKey(goals(), goalsAll())).toBe(true);
    expect(partialMatchKey(entries(2026), goalsAll())).toBe(false);
    expect(partialMatchKey(entries(2026), entries())).toBe(false);
  });
});

describe('Revenue Forecast optimistic mutations patch per-year caches', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('upsert patches the matching year and unfiltered lists, then rolls back and invalidates on error', async () => {
    const { queryClient, wrapper } = setup();
    const { entries } = queryKeys.revenueForecast;
    const seed2026 = [entry('e-1', 2026, 1, 100)];
    const seed2025 = [entry('e-0', 2025, 12, 50)];
    queryClient.setQueryData(entries(2026), seed2026);
    queryClient.setQueryData(entries(2025), seed2025);
    queryClient.setQueryData(entries(), [...seed2025, ...seed2026]);

    const response = deferredResponse();
    fetchMock.mockReturnValueOnce(response.promise);
    const { result } = renderHook(() => useUpsertRevenueForecastEntry(), { wrapper });

    act(() => {
      result.current.mutate({ year: 2026, month: 1, actualRevenueAud: 999 });
    });

    await waitFor(() => {
      expect(
        queryClient.getQueryData<Array<RevenueForecastEntry>>(entries(2026))?.[0]?.actualRevenueAud
      ).toBe(999);
    });
    expect(
      queryClient.getQueryData<Array<RevenueForecastEntry>>(entries())?.find((e) => e.year === 2026)
        ?.actualRevenueAud
    ).toBe(999);
    expect(queryClient.getQueryData(entries(2025))).toEqual(seed2025);

    await act(async () => {
      response.resolve(failedResponse());
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(queryClient.getQueryData(entries(2026))).toEqual(seed2026);
    expect(queryClient.getQueryData(entries())).toEqual([...seed2025, ...seed2026]);
    await waitFor(() => {
      expect(queryClient.getQueryState(entries(2026))?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(entries(2025))?.isInvalidated).toBe(true);
    });
  });

  it('delete removes the entry from a per-year list', async () => {
    const { queryClient, wrapper } = setup();
    const { entries } = queryKeys.revenueForecast;
    queryClient.setQueryData(entries(2026), [
      entry('e-1', 2026, 1, 100),
      entry('e-2', 2026, 2, 200),
    ]);

    const response = deferredResponse();
    fetchMock.mockReturnValueOnce(response.promise);
    const { result } = renderHook(() => useDeleteRevenueForecastEntry(), { wrapper });

    act(() => {
      result.current.mutate('e-1');
    });

    await waitFor(() => {
      expect(
        queryClient.getQueryData<Array<RevenueForecastEntry>>(entries(2026))?.map((e) => e.id)
      ).toEqual(['e-2']);
    });

    await act(async () => {
      response.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  it('goal create appends to the matching year list only, then rolls back on error', async () => {
    const { queryClient, wrapper } = setup();
    const { goals } = queryKeys.revenueForecast;
    const seed2026 = [goal('g-1', 2026)];
    const seed2025 = [goal('g-0', 2025)];
    queryClient.setQueryData(goals(2026), seed2026);
    queryClient.setQueryData(goals(2025), seed2025);

    const response = deferredResponse();
    fetchMock.mockReturnValueOnce(response.promise);
    const { result } = renderHook(() => useCreateRevenueForecastGoal(), { wrapper });

    act(() => {
      result.current.mutate({ year: 2026, goalAmountAud: 5000 });
    });

    await waitFor(() => {
      expect(queryClient.getQueryData<Array<RevenueForecastGoal>>(goals(2026))).toHaveLength(2);
    });
    expect(queryClient.getQueryData(goals(2025))).toEqual(seed2025);

    await act(async () => {
      response.resolve(failedResponse());
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(queryClient.getQueryData(goals(2026))).toEqual(seed2026);
  });

  it('overlapping identical goal creates each swap their own temporary row for their own record', async () => {
    const { queryClient, wrapper } = setup();
    const { goals } = queryKeys.revenueForecast;
    queryClient.setQueryData(goals(2026), [goal('g-1', 2026)]);

    const first = deferredResponse();
    const second = deferredResponse();
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderHook(
      () => ({ a: useCreateRevenueForecastGoal(), b: useCreateRevenueForecastGoal() }),
      { wrapper }
    );
    // Two identical submissions, in flight together.
    act(() => {
      result.current.a.mutate({ year: 2026, goalAmountAud: 5000 });
      result.current.b.mutate({ year: 2026, goalAmountAud: 5000 });
    });
    await waitFor(() => {
      expect(queryClient.getQueryData<Array<RevenueForecastGoal>>(goals(2026))).toHaveLength(3);
    });
    const [, tempA, tempB] =
      queryClient.getQueryData<Array<RevenueForecastGoal>>(goals(2026)) ?? [];
    expect(tempA && isOptimisticGoalId(tempA.id)).toBe(true);
    expect(tempB && isOptimisticGoalId(tempB.id)).toBe(true);

    const created = (id: string) =>
      new Response(
        JSON.stringify({
          data: {
            id,
            year: 2026,
            goal_amount_aud: 5000,
            label: null,
            sort_order: 0,
            created_at: '2026-12-11T00:00:00.000Z',
            updated_at: '2026-12-11T00:00:00.000Z',
          },
        }),
        { status: 201 }
      );
    // The second request answers first, with its own inserted row.
    await act(async () => {
      second.resolve(created('g-b'));
    });
    await waitFor(() => expect(result.current.b.isSuccess).toBe(true));
    expect(
      queryClient.getQueryData<Array<RevenueForecastGoal>>(goals(2026))?.map((g) => g.id)
    ).toEqual(['g-1', tempA?.id, 'g-b']);

    await act(async () => {
      first.resolve(created('g-a'));
    });
    await waitFor(() => expect(result.current.a.isSuccess).toBe(true));
    expect(
      queryClient.getQueryData<Array<RevenueForecastGoal>>(goals(2026))?.map((g) => g.id)
    ).toEqual(['g-1', 'g-a', 'g-b']);
  });
});
