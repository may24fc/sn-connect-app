# 07 — Study guide

## Takeaways

1. **`cancelQueries` only cancels the past.** It stops fetches already in flight. It can't stop a
   fetch that another mutation's settle, a realtime event or a reconnect starts later. Concurrency
   safety has to cover future fetches too.
2. **Any write of server state is a refetch in disguise.** Settle-time invalidation, background
   refetches, snapshot rollbacks and full-response installs all put an older picture of the server
   into the cache. Gate all of them, not just the first one you noticed.
3. **Don't count from inside a callback.** In TanStack Query v5 a mutation is still `pending` inside
   its own `onSettled`. Two mutations finishing together each see the other. Trigger "after the last
   one" from the status change instead.
4. **Coordinate on what is touched, not on what it is called.** Declared cache keys with two-way prefix
   overlap found the `workTracker` conflict that family names hid.
5. **Exact inverses beat snapshots.** "Remove the row I added" is right whatever else happened.
   "Restore the list as I saw it" is right only if nothing else happened.
6. **Declarations must be stable.** Anything a re-render can change will be changed on a pending
   mutation. Declare family prefixes, not prop-derived keys.
7. **A passing browser spec isn't proof of a concurrency fix.** Approach 1 passed it. The bugs were in
   orderings the spec didn't produce.

## Glossary

- **Optimistic update:** changing the cache as if the server had already accepted the change, then
  reconciling when it answers.
- **Server-confirmed mutation:** a mutation that changes the screen only after the server answers (no
  `onMutate`).
- **Reconcile / invalidate:** mark cached data stale and refetch it, so server-computed fields catch up.
- **Snapshot rollback:** saving the cache in `onMutate` and restoring it in `onError`.
- **Exact inverse:** undoing only this mutation's own change (remove the temporary row), instead of
  restoring a snapshot.
- **`meta.affects`:** this codebase's declaration of every query key a mutation snapshots, patches or
  invalidates.
- **Overlap:** two query keys where one is a prefix of the other, in either direction.
- **Deferred key:** an invalidation the coordinator has postponed until no overlapping mutation is
  pending.
- **Microtask wave:** promise callbacks that run back to back before the event loop moves on. Two
  mutations whose responses resolve together run their callbacks in the same wave.
- **Family prefix:** a key such as `['tasks', 'proofs']` that covers every per-item key below it.

## Practice exercises

### 1. Reproduce B1 against approach 1

Check out `373d8ed9` in a scratch worktree. Write the test from
`tests/lib/optimistic-concurrency.test.ts:170-184`, adapted to `settleOptimistic` and a shared
`mutationKey`. Does it fail the way the review said? *Hint:* resolve both responses **before** awaiting
either mutation. Awaiting one first lets its whole settle finish and hides the bug.

### 2. Find a wrong family

Pick three hooks with `onMutate` in `apps/web/src/hooks/`. For each, list every key passed to
`setQueryData`, `setQueriesData` or `cancelQueries` in its handlers, and check that each one overlaps
something in its `meta.affects`. *Hint:* `keysOverlap` in `mutation-coordinator.ts:67` is the rule.
Prefix in either direction counts.

### 3. Write the wrong-family contract rule

Extend `tests/lib/optimistic-mutation-contract.test.ts` so it reports a `setQueryData` key that doesn't
overlap the declared `affects`. *Hint:* you can only compare keys you can resolve statically. Start
with `queryKeys.x.y(...)` call chains and report anything else as "unchecked", the way the current test
reports handlers passed by reference.

### 4. Move `UhpClientTrackerPage` onto the cache (N4)

Follow what `UhpVolumePointsPage.tsx` did: one query key family, `meta.affects` on every mutation, an
exact inverse for failed creates, and disabled row actions until a row has a server id. *Hint:* write
the two-quick-deletes interleaving test for the page's list first.

### 5. Break it on purpose

In a scratch branch, change `coordinatorFor` (`mutation-coordinator.ts:87-93`) to drain only on
`success`. Which tests in `optimistic-concurrency.test.ts` fail? Explain each one in a sentence.
*Hint:* look for tests where the last mutation to finish is a failure.

## Self-check questions

1. Why didn't `cancelQueries` in B's `onMutate` stop the refetch that brought B back?
2. Inside a mutation's `onSettled`, what does `isMutating()` count, and why does that matter?
3. Why does `keysOverlap` call `partialMatchKey` in both directions?
4. In `rollbackOrRefetch`, why is `pendingOverlapping <= 1` the right threshold, not `=== 0`?
5. A delete succeeded and is owed a refetch; then an earlier overlapping delete fails while nothing
   else is pending. Why must it not restore its snapshot?
6. Why did server-confirmed mutations stop declaring `affects` (S3), and which ones still declare it?
7. What goes wrong if `affects` is `[queryKeys.tasks.proofs(taskId)]` and `taskId` is a prop?
8. Why does `unlessKeyBusy` queue a refetch only when the query is stale?

<details>
<summary>Answers</summary>

1. `cancelQueries` cancels fetches in flight **at that moment**. A's settle started a new fetch later,
   after B's `onMutate` had run.
2. It counts mutations whose status is `pending`, and that includes the settling mutation itself,
   because `success` or `error` is dispatched only after `onSettled` returns. A sibling finishing in
   the same wave is also still pending, so both read 2.
3. A pending mutation on a child key must block invalidating the parent (the parent's refetch
   includes the child), and a pending mutation on the parent must block invalidating a child (the
   child's data is part of what the parent mutation changed).
4. The caller is still pending inside its own `onError`, so it counts itself. `<= 1` means "only me".
5. Its snapshot was taken before the later delete, so it still contains the deleted item. The owed
   refetch will produce the right list; restoring would show the deleted item until then (B4).
6. They write no optimistic state, so blocking others protected nothing, and a long one froze polling,
   realtime and rollbacks for its whole family. Server-confirmed mutations that install a full response
   through `installOrRefetch` still declare it, because that write must be gated.
7. `useMutation` copies new options onto the pending mutation on re-render. After `taskId` changes,
   the in-flight delete for the old task declares the new task, so the old task looks idle and can be
   refetched mid-delete.
8. Fresh data would not have been refetched on mount anyway. Queuing it would add a fetch that the
   default behaviour never made.

</details>

## Further reading

- TanStack Query, [Optimistic Updates](https://tanstack.com/query/v5/docs/framework/react/guides/optimistic-updates)
- TanStack Query, [Query Invalidation](https://tanstack.com/query/v5/docs/framework/react/guides/query-invalidation)
- TanStack Query, [useMutation reference](https://tanstack.com/query/v5/docs/framework/react/reference/useMutation)
  (`meta`, `scope`, callback order)
- TanStack Query, [QueryClient reference](https://tanstack.com/query/v5/docs/reference/QueryClient)
  (`isMutating`, `invalidateQueries`, `cancelQueries`)
- TanStack Query, [MutationCache reference](https://tanstack.com/query/v5/docs/reference/MutationCache)
  (`subscribe`)
- TanStack Query maintainer's blog, [Concurrent Optimistic Updates in React Query](https://tkdodo.eu/blog/concurrent-optimistic-updates-in-react-query):
  the `isMutating() === 1` pattern that approach 1 generalized, and a good statement of the problem.
- MDN, [Using microtasks in JavaScript](https://developer.mozilla.org/en-US/docs/Web/API/HTML_DOM_API/Microtask_guide)
- MDN, [WeakMap](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/WeakMap)
- TypeScript wiki, [Using the Compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API)
- In this repo: `docs/apps/web/architecture/optimistic-ui.md`, "Concurrent mutations"; pattern catalog
  [Compare-and-set update](../patterns/compare-and-set-update.md).
