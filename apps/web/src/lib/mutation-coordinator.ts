import {
  type MutationCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
  hashKey,
  partialMatchKey,
  useIsMutating,
} from '@tanstack/react-query';

// ──────────────────────────────────────────────────────────────
// Mutation coordinator
// ──────────────────────────────────────────────────────────────
//
// Optimistic mutations that overlap in time must not undo each other. When a
// refetch, rollback, or full-response write lands while another mutation on
// the same cache is pending, it briefly shows server state that predates that
// mutation (a deleted item reappears, then vanishes).
//
// Contract (docs/apps/web/architecture/optimistic-ui.md, "Concurrent mutations"):
// - Every mutation declares `meta: { affects: QueryKey[] }` covering every
//   cache key it snapshots, patches, or invalidates. Keys overlap when one is a
//   prefix of the other, in either direction.
// - Invalidation goes through `requestInvalidate`: it runs now when no pending
//   mutation overlaps the key, and is otherwise deferred.
// - One `MutationCache` listener per QueryClient drains deferred keys whenever
//   a mutation leaves `pending` (success or error, whichever handlers ran).
//   TanStack runs `onSettled` while the mutation is still pending, so counting
//   inside callbacks cannot see two mutations settling in the same tick; the
//   status transition can.
// - Snapshot restores and full-response writes happen only when no other
//   overlapping mutation is pending and nothing overlapping is deferred;
//   otherwise the key is marked dirty and refetched once idle.

declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: MutationMeta;
  }
}

export interface MutationMeta extends Record<string, unknown> {
  /** Every cache key the mutation snapshots, patches, or invalidates. */
  affects?: ReadonlyArray<QueryKey>;
}

interface CoordinatorState {
  deferred: Map<string, QueryKey>;
}

const coordinators = new WeakMap<QueryClient, CoordinatorState>();

/** True when one key is a prefix of the other. */
export function keysOverlap(a: QueryKey, b: QueryKey): boolean {
  return partialMatchKey(a, b) || partialMatchKey(b, a);
}

function affectsOf(mutation: { options: { meta?: MutationMeta } }): ReadonlyArray<QueryKey> {
  return mutation.options.meta?.affects ?? [];
}

/** Number of pending mutations whose `meta.affects` overlaps `key`. */
export function pendingOverlapping(queryClient: QueryClient, key: QueryKey): number {
  return queryClient.isMutating({
    predicate: (mutation) => affectsOf(mutation).some((affected) => keysOverlap(affected, key)),
  });
}

function coordinatorFor(queryClient: QueryClient): CoordinatorState {
  const state = coordinators.get(queryClient);
  if (state) return state;
  const created: CoordinatorState = { deferred: new Map() };
  coordinators.set(queryClient, created);
  queryClient.getMutationCache().subscribe((event: MutationCacheNotifyEvent) => {
    const settled =
      (event.type === 'updated' &&
        (event.action.type === 'success' || event.action.type === 'error')) ||
      event.type === 'removed';
    if (settled) drain(queryClient, created);
  });
  return created;
}

function drain(queryClient: QueryClient, state: CoordinatorState): void {
  const ready: Array<QueryKey> = [];
  for (const [hash, key] of state.deferred) {
    if (pendingOverlapping(queryClient, key) > 0) continue;
    state.deferred.delete(hash);
    ready.push(key);
  }
  // Invalidate each key once, skipping keys a broader ready key already covers
  // (a second invalidation would cancel and restart the first refetch).
  for (const key of ready) {
    const covered = ready.some((other) => other !== key && partialMatchKey(key, other));
    if (!covered) void queryClient.invalidateQueries({ queryKey: key });
  }
}

/** Installs the coordinator's listener; `createQueryClient` calls it once. */
export function attachMutationCoordinator(queryClient: QueryClient): void {
  coordinatorFor(queryClient);
}

/**
 * The single entry point for invalidating coordinated caches (mutation settle
 * paths and realtime handlers). Each key is invalidated now when no pending
 * mutation overlaps it, and otherwise once the last overlapping one settles.
 */
export function requestInvalidate(queryClient: QueryClient, keys: ReadonlyArray<QueryKey>): void {
  const state = coordinatorFor(queryClient);
  for (const key of keys) {
    if (pendingOverlapping(queryClient, key) > 0) {
      state.deferred.set(hashKey(key), key);
    } else {
      void queryClient.invalidateQueries({ queryKey: key });
    }
  }
}

function hasDeferredOverlap(queryClient: QueryClient, key: QueryKey): boolean {
  for (const deferred of coordinatorFor(queryClient).deferred.values()) {
    if (keysOverlap(deferred, key)) return true;
  }
  return false;
}

/**
 * Whether the calling mutation, still pending inside its own callbacks, may
 * write `keys` wholesale: it is the only overlapping pending mutation and no
 * overlapping refetch is already owed.
 */
function canWriteWholesale(queryClient: QueryClient, keys: ReadonlyArray<QueryKey>): boolean {
  return keys.every(
    (key) => pendingOverlapping(queryClient, key) <= 1 && !hasDeferredOverlap(queryClient, key)
  );
}

/**
 * Call from `onError`. Runs `restore` (put the `onMutate` snapshots back) only
 * when no other overlapping mutation is pending and nothing overlapping is
 * deferred. Otherwise the snapshot predates another change, so the keys are
 * marked dirty and refetched once idle. Returns whether it restored.
 */
export function rollbackOrRefetch(
  queryClient: QueryClient,
  keys: ReadonlyArray<QueryKey>,
  restore: () => void
): boolean {
  if (canWriteWholesale(queryClient, keys)) {
    restore();
    return true;
  }
  requestInvalidate(queryClient, keys);
  return false;
}

/**
 * Call from `onSuccess` to write a full server response into the cache. The
 * response predates any other overlapping pending mutation, so it is written
 * only when there is none; otherwise the key is refetched once idle.
 */
export function installOrRefetch<TData>(
  queryClient: QueryClient,
  key: QueryKey,
  data: TData
): boolean {
  if (canWriteWholesale(queryClient, [key])) {
    queryClient.setQueryData<TData>(key, data);
    return true;
  }
  requestInvalidate(queryClient, [key]);
  return false;
}

/**
 * True while a pending mutation affects `queryKey`. The QueryClient defaults
 * use it to skip mount and reconnect refetches that would overwrite optimistic
 * state with a response that predates the pending mutation.
 */
export function isQueryKeyBusy(queryClient: QueryClient, queryKey: QueryKey): boolean {
  return pendingOverlapping(queryClient, queryKey) > 0;
}

/**
 * React hook: true when no pending mutation affects any of `keys`. Polling
 * queries pause with `refetchInterval: idle ? 30_000 : false`; the hook
 * re-renders when the pending set changes, so the interval timer is re-armed.
 */
export function useKeysIdle(keys: ReadonlyArray<QueryKey>): boolean {
  return (
    useIsMutating({
      predicate: (mutation) =>
        affectsOf(mutation).some((affected) => keys.some((key) => keysOverlap(affected, key))),
    }) === 0
  );
}
