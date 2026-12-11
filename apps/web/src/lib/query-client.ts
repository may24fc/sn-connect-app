import { type Query, QueryClient } from '@tanstack/react-query';
import {
  attachMutationCoordinator,
  isQueryKeyBusy,
  requestInvalidate,
} from './mutation-coordinator';

/**
 * Creates a configured QueryClient instance for TanStack Query.
 *
 * Configuration:
 * - staleTime: 5 minutes — default for stable data (departments, bank registry)
 *   Override per-query with 30s for dynamic data (notifications, tasks)
 * - gcTime: 10 minutes — unused data garbage collected after this duration
 * - retry: 1 — single retry on failure for queries
 * - refetchOnWindowFocus: false — prevents refetch on tab focus (reduce API calls)
 * - refetchOnReconnect / refetchOnMount: true, except while a pending mutation
 *   declares an overlapping `meta.affects` key (see "Concurrent mutations" in
 *   docs/apps/web/architecture/optimistic-ui.md). A background refetch that
 *   starts during a pending optimistic mutation returns server state that
 *   predates it, and would briefly undo the optimistic change. The mutation
 *   coordinator, attached here, reconciles once the key is idle.
 */
export function createQueryClient(): QueryClient {
  // `client` is read only when a default runs, which is after construction.
  // A skipped refetch of stale data is deferred, so it runs once the key is idle
  // even when no overlapping mutation invalidates this query when it settles.
  const unlessKeyBusy = (query: Query): boolean => {
    if (!isQueryKeyBusy(client, query.queryKey)) return true;
    if (query.isStale()) requestInvalidate(client, [query.queryKey]);
    return false;
  };

  const client: QueryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5 * 60 * 1000, // 5 minutes (stable data default)
        gcTime: 10 * 60 * 1000, // 10 minutes (formerly cacheTime)
        retry: 1,
        refetchOnWindowFocus: false,
        refetchOnReconnect: unlessKeyBusy,
        refetchOnMount: unlessKeyBusy,
      },
      mutations: {
        retry: 0,
      },
    },
  });
  attachMutationCoordinator(client);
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
