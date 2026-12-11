# 02 · Design: from a counter per list to one coordinator per client

> This file records two designs. The first (a "family" counter, commits `9a921556`, `373d8ed9`,
> `93868636`) was built, tested and reviewed, and failed review with five Blockers. The second (the
> mutation coordinator, `6f15aeb3`, `b05df8cd`, `24feec5d`) replaced it and is what shipped. Both are
> described honestly, because the reason the first failed is the most useful part of this study.

## The question every design has to answer

A settle, a background refetch, a rollback and a full-response write are all "writes of server state
into the cache". Each of them is safe only if **no other change to the same data is still pending**.
So every design needs three things:

1. a way to tell which pending mutations touch which cache keys;
2. a reliable moment to run the deferred work, once nothing overlapping is pending;
3. one gate that every writer goes through, including writers that are not mutations (realtime,
   polling, reconnect, mount).

## Approach 1: count the family inside `onSettled` (built, then abandoned)

This is the approach TanStack's maintainer describes for concurrent optimistic updates (see
"Further reading" in `07-study-guide.md`): give the mutations on a list a shared `mutationKey`, and in
`onSettled` invalidate only when `queryClient.isMutating({ mutationKey }) === 1`. The settling mutation
still counts as pending inside its own `onSettled`, because `Mutation.execute` awaits `onSettled`
before it dispatches `success` or `error` (`@tanstack/query-core` 5.101.0, `build/modern/mutation.js`,
`onSettled` awaited at lines 137 and 181, then `dispatch` at 144 and 191). So "1" means "only me".

We generalized it:

- `settleOptimistic(queryClient, familyKey, keys)` queued the keys and drained every family that was
  idle apart from the settler (`mutation-helpers.ts:96-128` at `373d8ed9`).
- `beginOptimistic` handed out tokens, and `canRollback` allowed a snapshot restore only if no later
  mutation in the family had started (`:70-89`).
- `createQueryClient` gated mount and reconnect refetches on `isQueryFamilyMutating` (`:136-145`), and
  polling paused through a `useFamilyIdle` hook.
- A contract test scanned the source text (strings and comments masked by hand) to check that every
  `onMutate:` had a `mutationKey` and a `settleOptimistic(` call in the same object.

The concurrent-delete spec passed 6/6 and the full unit suite passed (1932 passed, 1 skipped). Then an
independent review found five Blockers:

| # | Finding | Root cause |
|---|---|---|
| B1 | Two mutations that settle in the same microtask wave each see `isMutating === 2`. Both defer, and nobody drains. | Counting **inside a callback** cannot see a sibling that is also inside its callback. |
| B2 | A server-confirmed mutation that settled only in `onSuccess` never drained the family's queue when it failed. | Draining depended on **which callbacks** a hook happened to implement. |
| B3 | Task hooks and project hooks were two families that both write `workTracker`, so they did not coordinate. | A family is a **name**; the overlap is in the **cache keys**. |
| B4 | Christmas Tree: two failures in a row kept the failed move with no refetch; an older full snapshot could overwrite a newer write. | Tokens answer "did a later mutation start?", not "is anything still owed?". |
| B5 | Realtime handlers still invalidated immediately during a pending mutation. | Non-mutation writers were outside the scheme. |

Each one could be patched. But B1 and B2 share a cause, which is that the drain was triggered from
inside callbacks. B3 and B5 share another: the scheme coordinated names, not keys, and only
mutations. Patching each would have kept both causes. We redesigned instead.

## Approach 2: the mutation coordinator (shipped)

Illustrative (not from the repo):
```mermaid
flowchart TD
    M["useMutation({ meta: { affects: [keys] } })"] -->|pending| MC[("MutationCache")]
    S["onSettled / onError"] -->|requestInvalidate| RI{"pending mutation whose<br/>affects overlaps key?"}
    RT["realtime handler"] -->|requestInvalidate| RI
    QC["refetchOnMount / OnReconnect"] -->|isQueryKeyBusy| RI
    RI -->|no| IO["invalidateOnce: dedupe, skip covered keys"]
    RI -->|yes| D[("deferred keys, by hash")]
    MC -->|"any mutation leaves pending<br/>(success / error / removed)"| DR["drain: release keys with<br/>no overlapping pending mutation"]
    D --> DR
    DR --> IO
    IO --> IQ["queryClient.invalidateQueries"]
    E["onError"] -->|rollbackOrRefetch| W{"only overlapping pending,<br/>nothing deferred?"}
    OS["onSuccess full response"] -->|installOrRefetch| W
    W -->|yes| SET["restore snapshot / setQueryData"]
    W -->|no| RI
```

### The three answers

1. **Which keys?** Each mutation declares `meta: { affects: QueryKey[] }`. Two keys overlap when one
   is a prefix of the other, in either direction. Task and project mutations both declare
   `workTracker.all`, so they coordinate without sharing a name (fixes B3).
2. **When to drain?** One `MutationCache` subscriber per `QueryClient` drains deferred keys whenever
   **any** mutation's status leaves `pending` (`success`, `error` or `removed`). By then the mutation
   no longer counts, so two mutations that settle in the same wave each trigger a drain, and the
   second one finds nothing pending (fixes B1). The drain does not depend on which callbacks a hook
   implements (fixes B2).
3. **One gate.** `requestInvalidate` is the only way settle paths and realtime handlers invalidate
   (fixes B5). `rollbackOrRefetch` and `installOrRefetch` write wholesale only when the caller is the
   only overlapping pending mutation and nothing overlapping is deferred. Otherwise they defer a
   refetch (fixes B4). The `QueryClient` defaults use the same predicate for mount and reconnect.

### Rules that fell out of the design

- **Exact inverses beat snapshot restores.** A failed create removes only its own temporary row. That
  inverse is correct regardless of what else is pending, so it needs no gate. The reviewer called this
  "the right core" of the design.
- **Server-confirmed mutations that write no cache state declare no `affects`** (added in round 2,
  S3). They protect nothing, and a long one (an AI bulk import) would freeze polling and realtime for
  the whole family.
- **`affects` must not depend on props** (round 2, S4). `MutationObserver.setOptions` copies new
  options, `meta` included, onto a pending mutation on every render (`mutationObserver.js:22-35` in
  query-core 5.101.0). Hooks declare stable family prefixes instead.

## Alternatives considered

**A. Approach 1, patched.** Fix B1 with a microtask delay before counting, B2 by requiring
`onSettled`, B3 by merging the families, B5 by adding realtime to the families.
- *Pros:* smaller diff from what existed; it follows the maintainer's published pattern.
- *Cons:* a timing patch for B1 is a guess about scheduling. Merging families until every shared
  cache sits under one name makes them coarse. Realtime still needs a second mechanism.
- *Not chosen:* it treats symptoms of two root causes.

**B. Serialize mutations with `scope`.** TanStack v5 can run mutations with the same `scope.id` one
after another.
- *Pros:* the server sees the requests in order. Very little code.
- *Cons:* it does not remove the race. In query-core 5.101.0 a scoped mutation still runs `onMutate`
  at once and only its `mutationFn` waits (`mutation.js`, `execute`), so B is hidden and pending while
  A settles, and A's settle refetch still returns B. The second request also waits a full round-trip.
  Realtime, polling and mount refetches are not mutations at all. And scope is a string id, so the
  `workTracker` overlap across hooks would still need a shared name.
- *Not chosen:* it orders the requests but leaves every refetch race in place, and costs latency.

**C. Drop settle-time invalidation and trust optimistic patches.** Only refetch on navigation.
- *Pros:* no refetch races at all.
- *Cons:* server-computed fields (progress, counts, ordering, permissions) would go stale. It breaks
  the documented contract in `optimistic-ui.md`.
- *Not chosen.*

**D. Version or timestamp every response and discard older ones.** Keep a per-key "last write" stamp
and drop any fetched response that started before the latest optimistic write.
- *Pros:* precise, and it handles every writer.
- *Cons:* needs a hook into every query function or a custom `structuralSharing`. A dropped response
  still has to be re-requested later. That re-request is the deferral design again, with more moving
  parts.
- *Not chosen.*

### Comparison

Scores run 1–5; higher is better.

| Design | Complexity | Reliability | Cost | Performance | Security | Maintainability |
|---|---|---|---|---|---|---|
| A. Family counter, patched | 3 | 2 | 4 | 4 | 5 | 2 |
| B. Serialize with `scope` | 5 | 1 | 5 | 2 | 5 | 4 |
| C. No settle invalidation | 5 | 2 | 5 | 5 | 4 | 3 |
| D. Versioned responses | 2 | 4 | 3 | 4 | 5 | 2 |
| **Coordinator (chosen)** | **3** | **5** | **4** | **4** | **5** | **4** |

"Cost" here is extra network requests. "Security" is about the same everywhere: the cache never
crosses users (keys that hold user data include the user id), and C loses a point because stale
permission-derived fields would linger. The coordinator scores 4 on cost because it adds one refetch
after a failure that could not roll back, and one after server-confirmed failures (see Risks).

## Implementation steps, in order

1. `apps/web/src/lib/mutation-coordinator.ts`: overlap, `requestInvalidate`, the drain subscriber,
   `rollbackOrRefetch`, `installOrRefetch`, `isQueryKeyBusy`, `useKeysIdle`; `Register` typing for
   `meta`.
2. `createQueryClient`: attach the coordinator; gate `refetchOnMount` and `refetchOnReconnect`.
3. Move every hook with `onMutate` (and every full-response installer) onto `meta.affects` and the
   coordinator; move realtime handlers onto `requestInvalidate`; pause pollers with `useKeysIdle`.
4. Move Volume Points from `useState` to the query cache.
5. Unit tests for every interleaving the review found; a contract test that parses `apps/web/src`
   with the TypeScript compiler; the browser spec for two quick deletes.
6. Document the contract in `docs/apps/web/architecture/optimistic-ui.md`, "Concurrent mutations".
7. Round 2 review, then fix its Should-fix and Nit findings in this PR (`06-results.md`).

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| A hook forgets `meta.affects` or the coordinator | Contract test fails on any `onMutate` without both (`tests/lib/optimistic-mutation-contract.test.ts`). |
| A hook declares the wrong family | Not caught yet (follow-up). Review checks `affects` against every `setQueryData` in the hook. |
| A long pending mutation freezes refetches | Only optimistic mutations and full-response installers declare `affects` (S3); the freeze lasts one request. |
| A skipped mount or reconnect refetch never runs | The gate defers it when the query is stale, so it runs once idle (S2). |
| Direct `invalidateQueries` calls bypass the gate | Allowed for now in files with no optimistic mutation on that key; a lint-style allowlist is follow-up S1. |
| Extra refetch after a server-confirmed failure | Accepted: it picks up partial server writes; one GET. |
| Mutation scope is per `QueryClient` | The coordinator state lives in a `WeakMap` keyed by the client, so test clients and the app client never share deferred keys. |
