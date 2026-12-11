# 03 — Code walkthrough

> Excerpts are from the final code on `fix/optimistic-concurrent-mutations`. The approach that was
> abandoned (`02-design.md`, approach 1) is described in prose and one illustrative sketch, since none
> of its code survives.

## Reading order

1. `apps/web/src/lib/mutation-coordinator.ts`, top to bottom (§1–§6). It is 247 lines and is the whole
   mechanism.
2. `apps/web/src/lib/query-client.ts` (§7): the background refetch gate.
3. Three hooks that show the rules in use (§8–§10): Volume Points, task updates, Christmas Tree.
4. The round-2 fixes (§11) and the tests, in `05-testing.md`.

---

## 0. What the first design looked like

Approach 1 counted the family from inside `onSettled`. In outline (simplified from
`mutation-helpers.ts:96-128` at `373d8ed9`):

Illustrative (not from the repo):
```ts
onSettled: () => {
  queue(familyKey, keysToInvalidate);
  // The settling mutation still counts while onSettled runs, so 1 means "only me".
  if (queryClient.isMutating({ mutationKey: familyKey }) === 1) {
    drainQueue(familyKey); // invalidate everything queued by earlier settlers
  }
},
```

The check is right for one mutation at a time and wrong for two that finish together: both callbacks
run while both mutations are still `pending`, both read `2`, and neither drains (B1). Everything below
exists to move the decision out of the callback and onto the status change.

## 1. Declaring what a mutation touches

Source: apps/web/src/lib/mutation-coordinator.ts:34-43 @ 6efd72d4
```ts
declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: MutationMeta;
  }
}

export interface MutationMeta extends Record<string, unknown> {
  /** Every cache key the mutation snapshots, patches, or invalidates. */
  affects?: ReadonlyArray<QueryKey>;
}
```

TanStack's `Register` interface lets an app type `meta` once for every `useMutation` call. A typo such
as `meta: { affect: [...] }` is now a compile error, and `mutation.options.meta?.affects` needs no cast
anywhere in the coordinator.

## 2. When two keys overlap

Source: apps/web/src/lib/mutation-coordinator.ts:66-80 @ 6efd72d4
```ts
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
```

`partialMatchKey(a, b)` is TanStack's own prefix test: it is true when `b` is a prefix of `a`.
Checking **both directions** is the point. A delete that declares `['tasks', 'list', id]` must block an
invalidation of `['tasks']` (child pending, parent requested), and a mutation that declares
`['tasks']` must block `['tasks', 'list', id]` (parent pending, child requested). Approach 1 matched
mutation keys in one direction only, and matched names rather than the cache keys being written.

`isMutating({ predicate })` counts mutations whose status is `pending`. That is the only state the
coordinator reads from TanStack.

## 3. One listener per client, triggered by the status change

Source: apps/web/src/lib/mutation-coordinator.ts:82-95 @ 6efd72d4
```ts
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
```

This is the fix for B1 and B2. The `success` and `error` actions are dispatched **after** the mutation's
callbacks return, and once dispatched the mutation is no longer `pending`. So when two mutations finish
in the same wave, the first `success` event drains with the second still pending (nothing released),
and the second `success` event drains with none pending (everything released). It doesn't matter
whether a hook implemented `onSettled`, `onSuccess` or neither.

`removed` covers a mutation that is garbage-collected or cleared while pending. The state lives in a
`WeakMap` keyed by `QueryClient`, so each test's client gets its own deferred set and nothing leaks
between them.

## 4. The single entry point

Source: apps/web/src/lib/mutation-coordinator.ts:154-168 @ 6efd72d4
```ts
  const cancelRefetch = options.cancelRefetch ?? true;
  const now: Array<InvalidateRequest> = [];
  for (const key of keys) {
    if (pendingOverlapping(queryClient, key) > 0) {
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
  invalidateOnce(queryClient, now);
```

Inside a mutation's own `onSettled` the caller is still pending, so its own keys are **always**
deferred and released by its own status change a moment later. That is deliberate: one code path for
"alone" and "not alone". Deferred keys are stored by `hashKey`, so ten realtime events for the same
list leave one entry. When requests are merged, `cancelRefetch` is true if any caller wanted the
default (cancel and restart), and false only if every caller opted out.

The drain releases each deferred key whose overlap count has reached zero:

Source: apps/web/src/lib/mutation-coordinator.ts:128-136 @ 6efd72d4
```ts
function drain(queryClient: QueryClient, state: CoordinatorState): void {
  const ready: Array<InvalidateRequest> = [];
  for (const [hash, request] of state.deferred) {
    if (pendingOverlapping(queryClient, request.key) > 0) continue;
    state.deferred.delete(hash);
    ready.push(request);
  }
  invalidateOnce(queryClient, ready);
}
```

## 5. Invalidate each key once (N1)

Source: apps/web/src/lib/mutation-coordinator.ts:116-125 @ 6efd72d4
```ts
  for (const [hash, request] of unique) {
    const covered = [...unique].some(
      ([otherHash, other]) => otherHash !== hash && partialMatchKey(request.key, other.key)
    );
    if (covered) continue;
    // Options only when they differ from TanStack's default, so the call shape stays plain.
    void (request.cancelRefetch
      ? queryClient.invalidateQueries({ queryKey: request.key })
      : queryClient.invalidateQueries({ queryKey: request.key }, { cancelRefetch: false }));
  }
```

A batch like `[['items','list'], ['items']]` invalidates only `['items']`. Invalidating both would
start a refetch of the list and then cancel and restart it, because `invalidateQueries` cancels an
in-flight fetch by default. Round 2 found that the immediate path skipped this step; it now goes
through the same function as the drain. The two-branch call keeps the plain one-argument shape that
existing tests spy on (`4579df9f`).

## 6. Rollbacks and full responses: write wholesale only when alone

Source: apps/web/src/lib/mutation-coordinator.ts:195-206 @ 6efd72d4
```ts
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
```

`canWriteWholesale` (`:183-187`) allows `pendingOverlapping <= 1`, because the caller is itself still
pending inside `onError`, **and** no overlapping key is already deferred. The second condition is the
B4 fix. If B succeeded first and is owed a refetch, A's snapshot (which still contains B) must not be
restored even though A is now alone. A refetch will produce the right answer anyway.

`installOrRefetch` (`:213-224`) applies the same test to a full server response from `onSuccess`. A
response is a picture of the server when the request finished. If another overlapping mutation is still
pending, the picture predates it.

## 7. Background refetches: mount and reconnect

Source: apps/web/src/lib/query-client.ts:28-42 @ 6efd72d4
```ts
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
```

TanStack accepts a function for `refetchOnMount` and `refetchOnReconnect`. Returning `false` while a
key is busy stops the race; the `isStale()` line (S2, round 2) makes sure the skipped refetch still
happens. Without it, a component mounted during a delete that declares the whole family, but only
settles the list, would keep its stale detail data until the next unrelated refetch. Fresh data is not
queued, so mounting a fresh query costs nothing extra.

Polling uses a hook rather than a default, because `refetchInterval` is set per query.
`useUnreadCount` (`apps/web/src/hooks/useNotifications.ts:64` and `:75`) sets
`refetchInterval: familyIdle ? 30_000 : false`, where `familyIdle = useKeysIdle(NOTIFICATIONS_AFFECTS)`.
`useKeysIdle` (`mutation-coordinator.ts:240-247`) wraps `useIsMutating` with the same overlap
predicate, so the component re-renders when the pending set changes and the interval is re-armed.

Realtime handlers call the same entry point. The application list handler, which used to invalidate
three keys directly:

Source: apps/web/src/hooks/useRealtimeApplications.ts:40-49 @ 6efd72d4
```ts
    const invalidateApplicationQueries = (payload?: ApplicationChangePayload): void => {
      const affectedId = payload?.new.id ?? payload?.old.id ?? null;
      requestInvalidate(queryClient, [
        queryKeys.applications.lists(),
        ...(affectedId ? [queryKeys.applications.detail(affectedId)] : []),
        ...(applicationId && applicationId !== affectedId
          ? [queryKeys.applications.detail(applicationId)]
          : []),
      ]);
    };
```

## 8. Volume Points: from `useState` to the cache, with an exact inverse

Source: apps/web/src/components/uhp/UhpVolumePointsPage.tsx:318-331 @ 6efd72d4
```tsx
    onError: (_error, { queryKey, editing, entry }, context) => {
      if (!editing) {
        // A failed create removes only its own temporary row and VP delta;
        // that inverse is exact even while other mutations are in flight.
        queryClient.setQueryData<PeriodData>(queryKey, (current) =>
          current
            ? {
                summary: updateSummaryEntries(current.summary, entry, null) ?? current.summary,
                entries: current.entries.filter((item) => item.id !== entry.id),
              }
            : current
        );
        return;
      }
```

A failed create doesn't need a snapshot. Removing the one row it added (and subtracting its points) is
correct whatever else is pending, so it skips the gate entirely. An edit has no exact inverse that is
safe to compute here, so it goes through `rollbackOrRefetch` (`:332-335`).

On success the temporary row is swapped for the saved record (`:306-317`). Until then the row has no
server id, and its Edit and Delete buttons are disabled:

Source: apps/web/src/components/uhp/UhpVolumePointsPage.tsx:189-196 @ 6efd72d4
```tsx
/** Every Volume Points change touches, and reconciles, all loaded periods. */
const VOLUME_POINTS_AFFECTS = [queryKeys.uhp.volumePoints()];
const OPTIMISTIC_ID_PREFIX = 'optimistic-vp-';

/** A row created optimistically has no server id until its POST returns. */
function hasServerId(entry: Entry): boolean {
  return !entry.id.startsWith(OPTIMISTIC_ID_PREFIX);
}
```

The buttons use it at `:1006` and `:1018`. Without that, deleting a just-created row would send
`DELETE /entries/optimistic-vp-…` and fail. The success and error toasts for deletes moved into the
mutation options (`:364-370`), so they fire once per mutation, not once per click handler.

## 9. Task updates: overlap by key, not by name (B3)

Source: apps/web/src/hooks/useUpdateTask.ts:13-23 @ 6efd72d4
```ts
/**
 * Cache keys every task update touches (`meta.affects`). The Work Tracker key is
 * shared with project checklist mutations, so the two coordinate (B3). Project
 * progress and health are server-computed from child tasks.
 */
export const TASK_AFFECTS: Array<QueryKey> = [
  queryKeys.tasks.all,
  queryKeys.workTracker.all,
  queryKeys.projects.all,
  queryKeys.adminProjects.all,
];
```

Approach 1 had a `TASKS_FAMILY` and a `PROJECTS_FAMILY` mutation key. Both families patched
`workTracker`, but they counted separately, so a task update could refetch the Work Tracker while a
checklist change was pending. Now both declare `workTracker.all`, and the overlap is found from the keys.

## 10. Christmas Tree: one snapshot, many writers (B4)

Source: apps/web/src/hooks/useChristmasTree.ts:40-49 @ 6efd72d4
```ts
/** Restores a whole-snapshot rollback, or refetches when another change overlaps it. */
function rollbackTreeSnapshot(
  queryClient: QueryClient,
  previous: ChristmasTreeSnapshot | undefined
) {
  rollbackOrRefetch(queryClient, TREE_AFFECTS, () => {
    queryClient.setQueryData(TREE_KEY, previous);
    localSnapshotUpdatedAt.set(queryClient, Date.now());
  });
}
```

Its sibling `installTreeSnapshot` (`:34-38`) writes a mutation's full server response through
`installOrRefetch`. Many tree endpoints return the whole tree. Before, each response was written straight into the cache,
so a slow response for an ornament move could overwrite a light move made after it. The "recently
updated locally" timestamp is set only when a write actually happens, so the realtime handler's
two-second quiet window isn't started by a write that was skipped. Its realtime refresh passes
`cancelRefetch: false` (`:578`, N2), so a burst of events doesn't keep restarting one fetch.

## 11. Round-2 fixes worth reading

**S4, stable families.** `meta.affects` built from a prop re-targets a pending mutation when the prop
changes, because `useMutation` copies new options onto it on every render. The fix adds family
prefixes to `query-keys.ts` (`proofsAll`, `commentsAll`, `kpiEvidenceAll`, `clientMetricsAll`, …) and
declares those:

Source: apps/web/src/hooks/useTaskProofs.ts:5-9 @ 6efd72d4
```ts
/**
 * Stable family declared in `meta.affects`. It must not depend on props: a
 * re-render copies new options, `meta` included, onto a pending mutation.
 */
const TASK_PROOFS_AFFECTS = [queryKeys.tasks.proofsAll()];
```

Invalidation can still be precise (`useUhpAccess.ts:70` builds the module's keys for
`requestInvalidate`); only the declaration has to be stable.

**N5, a key that matched nothing.** `queryKeys.uhp.clientMetrics()` with no arguments is
`['uhp', 'client-metrics', '', '']`, which is not a prefix of any real metrics key. Client changes now
refresh `clientMetricsAll()`.

**AI chat conversation list (`80687504`).** A PR merged on `main` during this work had shipped a local
copy of the counter design for the conversation list. It now uses the coordinator, with no change to
`UnifiedAIChat.tsx`: `isConversationListMutating` is `isQueryKeyBusy` on the user's list key, and
`refreshConversationList` is `requestInvalidate` on it
(`apps/web/src/app/(app)/ai-chat/conversationListMutations.ts:17-28`). Its row-level rollbacks were
already exact inverses and stayed as they were.

## What stayed on purpose

- **`createOptimisticMutation`'s API.** Callers pass the same config; `affects` defaults to the query
  keys plus `additionalCancelKeys` (`mutation-helpers.ts:89`).
- **`refetchOnWindowFocus: false`.** It was already off globally, so focus needed no gate.
- **Direct `invalidateQueries` in files without optimistic mutations on that key** (S1 follow-up).
