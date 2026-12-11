# 04 — Patterns

Each pattern has two parts. **In general** links to the shared
[pattern catalog](../patterns/README.md) when a page fits. No catalog page covers client-side mutation
coordination, so patterns 1–5 are explained here in full: what the pattern is, when not to use it, and
an official reference. **In this feature** ties each one to the code on
`fix/optimistic-concurrent-mutations`.

---

## 1. Declare effects, derive conflicts

#### In general

Each operation states **which resources it touches**, and a central component decides from those
declarations which operations conflict. Nothing compares operation names or types. It is the same idea
as a database lock manager working from the rows a transaction touches, applied to a client cache. With
hierarchical keys, "touches" is a prefix relation, and conflict is a prefix match in either direction
(a parent lock blocks its children and the other way round).

- **Why:** names drift from data. Two hooks written months apart can patch the same cache under
  different names; their keys still overlap.
- **When not to use it:** when there is only one writer per cache, a declaration adds ceremony with
  nothing to coordinate. And when keys are not hierarchical, prefix overlap means nothing.
- **Reference:** TanStack Query, [Query Keys](https://tanstack.com/query/v5/docs/framework/react/guides/query-keys)
  (hierarchical keys) and [TypeScript: registering `mutationMeta`](https://tanstack.com/query/v5/docs/framework/react/typescript).

#### In this feature

- **Where:** `meta.affects` typed at `apps/web/src/lib/mutation-coordinator.ts:34-43`; overlap at
  `:66-69`; `TASK_AFFECTS` at `apps/web/src/hooks/useUpdateTask.ts:18-23`.
- **Why it fits:** task and project mutations both patch `workTracker` (B3). Declaring
  `workTracker.all` on both lets the coordinator see the conflict without a shared family name.
- **What breaks without it:** approach 1 keyed on a `mutationKey` per family, and a task update
  refetched the Work Tracker while a checklist change was pending.
- **Corollary (S4):** a declaration must be stable for the mutation's lifetime, because
  `useMutation` copies new options onto a pending mutation on every render. Declare family prefixes
  such as `queryKeys.tasks.proofsAll()` (`useTaskProofs.ts:9`), never keys built from props.

---

## 2. React to state transitions, not to callbacks

#### In general

When work must run "after the last of several concurrent operations finishes", trigger it from an
**observable state change** (an operation leaving `pending`) rather than from inside each operation's
completion callback. Inside a callback the operation is still in flight, so a count taken there
cannot distinguish "I am last" from "we are finishing together".

- **Why:** callbacks run in an order you don't control and may not all exist (a hook may implement only
  `onSuccess`). A status event happens exactly once per operation.
- **When not to use it:** for a single operation, the callback is simpler and correct. And if the
  library gives you no event after the state change, you can't use this pattern; you would have to
  poll.
- **Reference:** TanStack Query, [MutationCache](https://tanstack.com/query/v5/docs/reference/MutationCache)
  (`subscribe`) and [QueryClient](https://tanstack.com/query/v5/docs/reference/QueryClient)
  (`isMutating`).

#### In this feature

- **Where:** the subscriber at `mutation-coordinator.ts:87-93` drains on `success`, `error` or
  `removed`.
- **Why it fits:** TanStack awaits `onSettled` before dispatching `success` or `error`, so the settling
  mutation still counts as pending inside its own callbacks.
- **What breaks without it:** B1 (two deletes finishing together both see `isMutating === 2`, and the
  list is never refetched) and B2 (a server-confirmed mutation that settles only in `onSuccess` never
  drains on failure). Both are tested at `tests/lib/optimistic-concurrency.test.ts:170` and `:187`.

---

## 3. One gate for every writer (deferred invalidation)

#### In general

When many paths can write the same shared state, route them all through **one function** that decides
"now or later", and keep a deduplicated set of the "later" requests. Callers don't need to know about
each other. Here the writers are mutation settles, realtime events, polling, mount and reconnect.

- **Why:** a rule enforced in thirty places is a rule broken in one of them. A single gate is also one
  place to add deduplication (N1) and per-request options (`cancelRefetch`, N2).
- **When not to use it:** when writers never overlap in time, or when the gate would need context only
  the caller has. Don't push domain decisions into it.
- **Reference:** TanStack Query, [Query Invalidation](https://tanstack.com/query/v5/docs/framework/react/guides/query-invalidation).

#### In this feature

- **Where:** `requestInvalidate` at `mutation-coordinator.ts:148-169`; realtime at
  `useRealtimeApplications.ts:40-49` and `useChristmasTree.ts:578`; mount and reconnect at
  `query-client.ts:28-42`; polling via `useKeysIdle` at `useNotifications.ts:64`.
- **What breaks without it:** B5. A realtime event during a pending delete refetched the list and
  brought the item back.
- **Limit:** direct `invalidateQueries` calls are still possible. A lint-style allowlist is follow-up
  S1 (`06-results.md`).

---

## 4. Exact inverse over snapshot restore

#### In general

To undo a failed optimistic change, prefer applying **its exact inverse** (remove the row you added,
subtract the amount you added) over restoring a snapshot of the whole collection. An inverse touches
only what this operation changed, so it is correct whatever else changed meanwhile. A snapshot is
correct only if nothing else changed since it was taken.

- **Why:** concurrent operations make snapshots stale. Inverses commute with other operations on
  different rows.
- **When not to use it:** when the inverse is not computable on the client. An edit's previous values
  may have been changed by a server-side rule, and a server-computed field can't be reversed locally.
  Fall back to a guarded snapshot restore or a refetch.
- **Reference:** TanStack Query, [Optimistic Updates](https://tanstack.com/query/v5/docs/framework/react/guides/optimistic-updates).

#### In this feature

- **Where:** a failed Volume Points create removes only its temporary row
  (`UhpVolumePointsPage.tsx:318-331`); the AI chat conversation list restores only the affected row by
  stable order (`conversationListMutations.ts:182-190`).
- **Why it fits:** creates and deletes on lists are the common case, and their inverses are trivial.
- **What breaks without it:** restoring A's snapshot while B is pending brings B back (`01-problem.md`,
  gap 3).

---

## 5. Guarded wholesale write (client-side compare-and-set)

#### In general

See the catalog: [Compare-and-set update](../patterns/compare-and-set-update.md). The catalog page
describes the database form: write only if the row still holds what you read. The client analogue
writes a snapshot or a full server response only if **nothing newer is pending or owed** for that key,
and otherwise turns the write into a refetch. The refetch plays the part of "zero rows updated:
reconcile".

#### In this feature

- **Where:** `rollbackOrRefetch` and `installOrRefetch` at `mutation-coordinator.ts:195-224`, both
  gated by `canWriteWholesale` (`:183-187`); the Christmas Tree wrappers at
  `useChristmasTree.ts:34-49`.
- **Why it fits:** many tree endpoints return the whole tree, and several tree mutations can be in
  flight at once.
- **What breaks without it:** B4. Two failed moves in a row left the first failure applied with no
  refetch, and an older full response could overwrite a newer write.
- **Cost:** a refetch instead of an instant restore when not alone. One extra GET.

---

## 6. Machine-checked contracts (parse, don't grep)

#### In general

When a codebase-wide rule can't be expressed in types, check it with a test that parses the source with
the **compiler's own parser** and walks the syntax tree. Text scans have to re-implement comment and
string handling, and they miss syntax variants such as method shorthand.

- **When not to use it:** if a type or a lint rule can express the rule, prefer that. A parser test is
  slower to write and only checks what you encode.
- **Reference:** [Using the Compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API)
  (TypeScript wiki).

#### In this feature

- **Where:** `tests/lib/optimistic-mutation-contract.test.ts:120-158`. Every object literal with
  `onMutate` must declare `meta.affects` and call `requestInvalidate` on success and failure. A
  server-confirmed mutation may declare `affects` only if it calls `installOrRefetch`, directly or
  through a same-file wrapper (S3).
- **What it replaced:** approach 1's scanner masked strings and comments by hand, then searched for
  the text `onMutate:` and for `settleOptimistic(` anywhere in the enclosing braces
  (`tests/lib/optimistic-mutation-contract.test.ts` at `373d8ed9`). It never saw `onMutate() { … }`
  method syntax, and a call in `onSuccess` alone satisfied it, which is the shape behind B2. The
  parser version checks each handler separately.
- **Honest limit:** it checks that `affects` exists, not that it names the right family. A hook that
  patches `workTracker` but omits it from `affects` still passes (follow-up).
