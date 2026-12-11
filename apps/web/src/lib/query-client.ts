import { type Query, QueryClient } from '@tanstack/react-query';
import { isQueryFamilyMutating } from './mutation-helpers';

/**
 * Creates a configured QueryClient instance for TanStack Query.
 *
 * Configuration:
 * - staleTime: 5 minutes — default for stable data (departments, bank registry)
 *   Override per-query with 30s for dynamic data (notifications, tasks)
 * - gcTime: 10 minutes — unused data garbage collected after this duration
 * - retry: 1 — single retry on failure for queries
 * - refetchOnWindowFocus: false — prevents refetch on tab focus (reduce API calls)
 * - refetchOnReconnect / refetchOnMount: true, except while a mutation in the
 *   query's family is pending (see "Standard mutation contract" in
 *   docs/apps/web/architecture/optimistic-ui.md). A background refetch that
 *   starts during a pending optimistic mutation returns server state that
 *   predates it, and would briefly undo the optimistic change. The last
 *   mutation in the family to settle reconciles instead.
 */
export function createQueryClient(): QueryClient {
  // `client` is read only when a default runs, which is after construction.
  const unlessFamilyMutating = (query: Query): boolean =>
    !isQueryFamilyMutating(client, query.queryKey);

  const client: QueryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5 * 60 * 1000, // 5 minutes (stable data default)
        gcTime: 10 * 60 * 1000, // 10 minutes (formerly cacheTime)
        retry: 1,
        refetchOnWindowFocus: false,
        refetchOnReconnect: unlessFamilyMutating,
        refetchOnMount: unlessFamilyMutating,
      },
      mutations: {
        retry: 0,
      },
    },
  });
  return client;
}

/**
 * Pre-defined staleTime values for different data volatility levels.
 *
 * Usage:
 * ```ts
 * useQuery({
 *   queryKey: queryKeys.notifications.list(),
 *   queryFn: fetchNotifications,
 *   staleTime: STALE_TIMES.dynamic,
 * });
 * ```
 */
export const STALE_TIMES = {
  /** 30 seconds — notifications, tasks, real-time feeds */
  dynamic: 30 * 1000,
  /** 5 minutes — employee lists, reports, milestones */
  standard: 5 * 60 * 1000,
  /** 1 hour — departments, bank registry, resource categories */
  stable: 60 * 60 * 1000,
} as const;
