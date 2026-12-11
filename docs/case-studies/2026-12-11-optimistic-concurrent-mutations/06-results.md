# 06 — Results

## Status at time of writing (2026-12-11)

| Part | State |
|---|---|
| Approach 1, family counter (`9a921556`, `373d8ed9`, `93868636`) | Built and reviewed; replaced after round-1 review (5 Blockers) |
| Approach 2, mutation coordinator (`6f15aeb3`, `b05df8cd`, `24feec5d`) | Shipped in this PR |
| Round-2 follow-ups S2, S3, S4, N1, N2, N5 | Fixed in this PR |
| AI chat conversation list onto the coordinator (`80687504`) | Fixed in this PR |
| Seed grant for real-auth Volume Points specs (`e0dbc554`) | In this PR, local seed script only |
| S1, N3, N4 and the items under "Tech debt" | Follow-ups |

No server code, API route or migration changed. The diff touches 52 files, most of them hooks
moving from direct `invalidateQueries` to `meta.affects` plus the coordinator.

## Shipped vs acceptance criteria

| # | Criterion (`01-problem.md`) | Result |
|---|---|---|
| 1 | Two quick deletes never show B again; one list fetch after the last settles | **Met.** Unit: `optimistic-concurrency.test.ts:144` and `:170` assert no reappearance and exactly one fetch. Browser: 6/6 at `a680e02b`, plus "no list GET between the two settles". |
| 2 | Reconnect, mount, polling and realtime refetches wait, then still run | **Met.** Reconnect `:446`, mount `:481` (S2), realtime `:233`; polling pauses through `useKeysIdle`. Focus refetch was already off globally. |
| 3 | No stale snapshot restore; two failures end in server truth | **Met.** `:304`, `:324`, `:345` (B4). |
| 4 | Full responses written only when no overlapping change is pending | **Met.** `:366`; Christmas Tree uses `installOrRefetch` for every full snapshot. |
| 5 | A test fails when a new optimistic mutation skips the rules | **Met, with a limit.** The compiler-based contract checks that `affects` and the coordinator calls exist, not that `affects` names the right family. |
| 6 | Volume Points follows the same rules | **Met.** Its list lives in the query cache; real-auth specs 5/5 at `a680e02b`. |

## Measured impact

- **Reappearances of a deleted item** in the two-delete scenario: the bug's own definition. After the
  fix, 0 in every unit interleaving and in 8 browser runs (6 at `a680e02b`, 2 at `8a1f0861`). Before the fix, we have the reported
  symptom and the code path in `01-problem.md`, not a recorded red run (see `05-testing.md`).
- **List fetches during a burst of N overlapping mutations:** before, one per mutation (N); now one
  after the last settles. In the two-delete test: 2 → 1.
- **Extra fetches added:** one after a failed mutation that couldn't roll back safely, and one after a
  failed server-confirmed mutation (previously none). Both are single GETs on the failure path.
- **Latency:** not measured. We make no speed claim. The coordinator adds an `isMutating` scan over
  pending mutations per requested key. There are rarely more than a handful pending at once, so we
  expect this to be negligible, but no number backs that.

## Behaviour changes users and developers will notice

- **Server-confirmed mutations refetch after a failure too.** A rejected request may have been partly
  applied on the server, so the cache is reconciled either way. One hook test changed its expectation
  to match (`tests/hooks/useProjectLeadership.test.tsx`).
- **Volume Points rows created a moment ago** show disabled Edit and Delete buttons until the server
  answers with their real id.
- **Polling pauses** while a mutation on the same data is pending, and resumes afterwards.
- **New optimistic mutations must declare `meta.affects`** and settle through `requestInvalidate`;
  the contract test enforces it, and `optimistic-ui.md` "Concurrent mutations" explains it.

## What worked

- **An independent review before merging.** Approach 1 passed its own tests and the browser spec. The
  reviewer, who hadn't seen our reasoning, found five ways it failed. B1, B2, B4 and B5 became named
  unit tests; B3 is covered by the two-way overlap test and by the shared `workTracker.all`
  declaration.
- **Redesigning on root causes, not Blockers.** Grouping the five findings by cause (callback-time
  counting; names instead of keys) showed that two changes would close all five. Patching would have
  needed five changes and left both causes in place.
- **Reading the library source.** Two facts drove the design and both came from
  `@tanstack/query-core`'s build output, not its docs: `onSettled` is awaited before `success` is
  dispatched, and `MutationObserver.setOptions` copies new `meta` onto a pending mutation.
- **Narrow round-2 review.** Round 2 checked that the round-1 Blockers were closed and reviewed the
  redesign. It found no Blockers, and its Should-fix items were small enough to fix in the same PR.

## What was harder than expected

- **The published pattern was the trap.** `isMutating() === 1` in `onSettled` is the recommended
  recipe for concurrent optimistic updates, and it works for the case it describes. Generalizing it to
  thirty hooks, failures and realtime exposed the same-wave and callback-shape gaps.
- **Prop-derived `affects` (S4).** It looked natural to declare `tasks.proofs(taskId)`. Nothing in the
  types warns that a re-render re-targets the pending mutation.
- **Server-confirmed mutations (S3).** "Join the family" sounded safe. In practice a long AI bulk import
  froze polling, realtime refreshes and rollbacks for every application while it ran, and protected
  nothing.
- **A key that matched nothing (N5).** `clientMetrics()` with no arguments builds
  `['uhp','client-metrics','','']`. It looks like a family key and isn't one. Only reading the key
  factory showed it.
- **A parallel PR shipped the old design.** While this work was in review, a PR on `main` added a local
  copy of the counter design for the AI chat conversation list. It had to be moved onto the
  coordinator after rebasing (`80687504`).
- **Spec drift in unrelated specs.** Six mocked Work Tracker and project specs fail on `main` too.
  Proving that took a second run on `main`, which we had to do before we could trust our own result.

## What we would change next time

- Run the new interleaving tests against the old code and keep the red output, so "fixed" is measured,
  not argued.
- Put "two settle in the same microtask" and "the last pending mutation fails" in the first test list,
  before review. They are the two cases any counter-based design should be tested against.
- Write a check for wrong families alongside the contract, not after it.

## Tech debt

### S1 — Forbid direct invalidation outside the coordinator (medium)

Nothing yet stops a new hook from calling `invalidateQueries` or `refetchQueries` directly on a key
that optimistic mutations touch, which would bypass the gate. The follow-up adds a contract rule that
forbids direct calls, with an allowlist for the places that still make them today: `useCreateTask`,
`useCrossDepartmentWorkRequests`, `useProjectPool`, `ManageProjectDepartmentsDialog`, announcements,
reports, `useExpenseImport`, `admin/resources` and `tickets/page`.

### Contract: catch wrong or empty families (medium)

For example, `TASK_AFFECTS` without `workTracker.all` would pass today. One option: compare every
`setQueryData` and `setQueriesData` key in a mutation's handlers against its `affects`.

### N3 — Christmas Tree light-creation decorations (low)

A round-2 nit about how light creation updates the tree's decorations. Left for a separate change.

### N4 — `UhpClientTrackerPage` still keeps a list in `useState` (low)

Same shape as the old Volume Points page (rule 8 in `optimistic-ui.md`). Move it onto the query cache.

### Smaller items

- `useInsightChat` list refresh should go through `requestInvalidate`.
- Revenue Forecast keys need year-level prefixes so `affects` can be a stable family.
- `useExpenses` formatting cleanup.

## Follow-ups (shipped after `6efd72d4`)

The follow-up PR closed every item in "Tech debt" above:

- **S1.** Every direct `invalidateQueries` in `apps/web/src` now goes through `requestInvalidate`, or
  `invalidateAndWait` where the caller awaits the refetch (`apps/web/src/lib/mutation-coordinator.ts`).
  The contract test fails on any direct `invalidateQueries` or `refetchQueries` outside a three-entry
  allowlist with exact counts.
- **Wrong or empty families.** The contract compares every key a mutation writes against its
  `meta.affects`; removing `workTracker.all` from `TASK_AFFECTS` now fails the test.
- **N3.** A failed light creation removes its own strand and restores decorations only through
  `rollbackOrRefetch` (`apps/web/src/hooks/useChristmasTree.ts`), covered by
  `tests/hooks/useSaveChristmasStrand.test.tsx`.
- **N4.** The Outreach Tracker list is a query under `queryKeys.uhp.clientsAll()`; create, delete
  and row edits are coordinated mutations (`apps/web/src/components/uhp/UhpClientTrackerPage.tsx`).
- **Smaller items.** `useInsightChat` refreshes through `invalidateAndWait`, keeping its handoff;
  Revenue Forecast has `entriesAll()` and `goalsAll()` prefixes. The 6 stale mocked Work Tracker
  and project specs were updated to the current UI.
