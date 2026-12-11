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

/** Options a caller can pass through to `invalidateQueries`. */
export interface InvalidateRequestOptions {
  /**
   * Whether the refetch cancels one already in flight (TanStack's default,
   * `true`). Realtime handlers pass `false` so a burst of events does not keep
   * restarting the same fetch.
   */
  cancelRefetch?: boolean;
}

interface InvalidateRequest {
  key: QueryKey;
  cancelRefetch: boolean;
}

interface CoordinatorState {
  deferred: Map<string, InvalidateRequest>;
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

/**
 * Invalidates each key once: duplicates collapse, and a key that a broader key
 * in the same batch already covers is skipped (a second invalidation would
 * cancel and restart the first refetch). Merged requests cancel an in-flight
 * refetch unless every caller asked not to.
 */
function invalidateOnce(
  queryClient: QueryClient,
  requests: ReadonlyArray<InvalidateRequest>
): Promise<void> {
  const running: Array<Promise<void>> = [];
  const unique = new Map<string, InvalidateRequest>();
  for (const request of requests) {
    const hash = hashKey(request.key);
    const existing = unique.get(hash);
    unique.set(hash, {
      key: request.key,
      cancelRefetch: (existing?.cancelRefetch ?? false) || request.cancelRefetch,
    });
  }
  for (const [hash, request] of unique) {
    const covered = [...unique].some(
      ([otherHash, other]) => otherHash !== hash && partialMatchKey(request.key, other.key)
    );
    if (covered) continue;
    // Options only when they differ from TanStack's default, so the call shape stays plain.
    running.push(
      request.cancelRefetch
        ? queryClient.invalidateQueries({ queryKey: request.key })
        : queryClient.invalidateQueries({ queryKey: request.key }, { cancelRefetch: false })
    );
  }
  return Promise.all(running).then(() => undefined);
}

function drain(queryClient: QueryClient, state: CoordinatorState): void {
  const ready: Array<InvalidateRequest> = [];
  for (const [hash, request] of state.deferred) {
    if (pendingOverlapping(queryClient, request.key) > 0) continue;
    state.deferred.delete(hash);
    ready.push(request);
  }
  void invalidateOnce(queryClient, ready);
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
export function requestInvalidate(
  queryClient: QueryClient,
  keys: ReadonlyArray<QueryKey>,
  options: InvalidateRequestOptions = {}
): void {
  void invalidateAndWait(queryClient, keys, options);
}

/**
 * What `invalidateAndWait` did. It never claims the data is fresh: a refetch it
 * requested can still be cancelled (for example by a mutation's `cancelQueries`)
 * or fail. Callers that must know check the query's own state, such as a
 * successful `dataUpdatedAt` after a timestamp taken before the call.
 */
export interface InvalidateOutcome {
  /** Every key was invalidated now and its refetch request has settled (run, cancelled or failed). */
  requested: boolean;
  /**
   * At least one key overlaps a pending mutation, so its refresh is queued
   * until that mutation settles; the cache may still show older data.
   */
  deferred: boolean;
}

/**
 * `requestInvalidate` for callers that must wait for the refetch (for example
 * to close a dialog only once the list shows the change). It resolves once the
 * refetches requested now have settled. A key deferred behind a pending
 * mutation does not hold the promise; the outcome reports it as `deferred` with
 * `requested: false`. Settled is not succeeded: see `InvalidateOutcome`.
 */
export function invalidateAndWait(
  queryClient: QueryClient,
  keys: ReadonlyArray<QueryKey>,
  options: InvalidateRequestOptions = {}
): Promise<InvalidateOutcome> {
  const state = coordinatorFor(queryClient);
  const cancelRefetch = options.cancelRefetch ?? true;
  const now: Array<InvalidateRequest> = [];
  let deferred = false;
  for (const key of keys) {
    if (pendingOverlapping(queryClient, key) > 0) {
      deferred = true;
      const hash = hashKey(key);
      const existing = state.deferred.get(hash);
      state.deferred.set(hash, {
        key,
        cancelRefetch: (existing?.cancelRefetch ?? false) || cancelRefetch,
      });
    } else {
      now.push({ key, cancelRefetch });
    }
  }
  return invalidateOnce(queryClient, now).then(() => ({ requested: !deferred, deferred }));
}

function hasDeferredOverlap(queryClient: QueryClient, key: QueryKey): boolean {
  for (const deferred of coordinatorFor(queryClient).deferred.values()) {
    if (keysOverlap(deferred.key, key)) return true;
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
