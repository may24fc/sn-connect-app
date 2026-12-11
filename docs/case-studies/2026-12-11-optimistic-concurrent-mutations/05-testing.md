# 05 — Testing

> Four layers, each answering a different question. The **interleaving** tests answer "does every
> ordering of responses end in the right cache, without a flicker?" with a real `QueryClient` and a fake
> server. The **hook** test answers "does a real hook keep its declaration stable?". The **contract**
> test answers "does every optimistic mutation in `apps/web/src` follow the rules?". The **browser**
> spec answers "does a user ever see a deleted row again?".

## Tests added

| File | Layer | Tests | What it pins |
|---|---|---|---|
| `tests/lib/optimistic-concurrency.test.ts` | unit, real `QueryClient` | 17 | Every Blocker and round-2 finding as an interleaving (B1, B2, B4, B5, N1, N2, S2), plus overlap, rollback, full-response and reconnect cases |
| `tests/hooks/mutation-affects-stable.test.tsx` | hook (React Testing Library) | 2 | S4: a mid-flight prop change doesn't move what stays busy |
| `tests/lib/optimistic-mutation-contract.test.ts` | static (TypeScript compiler) | 2 | The repo scan, and nine fixtures for the checker itself |
| `e2e/optimistic-concurrent-deletes.spec.ts` | browser, mocked API | 2 (1440 px, 390 px) | Two quick notification deletes never reappear; no list refetch while one is pending |

`tests/hooks/useProjectLeadership.test.tsx` changed one expectation on purpose: a rejected promotion
used to assert that nothing was invalidated, and now asserts that the project detail is reconciled.
That is the accepted behaviour change (`adr.md`): server-confirmed mutations refetch after a failure
too, because the server may have applied part of the request. The seed script (`scripts/accounts/setup-sample-accounts.mjs`) now gives the local associate
sample account a Volume Points grant, so the real-auth Volume Points specs can open the page.

## How the interleaving tests work

Each test builds a real client with `createQueryClient()`, so the coordinator listener and the mount
and reconnect gates are the production ones. A `QueryObserver` watches the list and **records every
value it is notified with**. Each delete gets its own `MutationObserver` (as separate components
would) and a hand-held promise, so the test decides exactly when each server response arrives. A
deleted id that reappears for even one notification fails the test.

**B1, two mutations finishing together.** Both responses are released before either mutation is
awaited, so their callbacks run in the same wave:

Source: tests/lib/optimistic-concurrency.test.ts:170-184 @ 6efd72d4
```ts
  it('reconciles when both mutations settle in the same turn (B1)', async () => {
    const h = await loaded();
    const before = h.fetches();
    const deleteA = h.deleteItem('a');
    const deleteB = h.deleteItem('b');
    await flush();

    // Release both responses before awaiting either mutation.
    h.resolve('a');
    h.resolve('b');
    await Promise.all([deleteA, deleteB]);
    await flush();

    expect(h.fetches()).toBe(before + 1);
    expect(h.notifications.at(-1)).toEqual(['c']);
```

`before + 1` asserts both halves: the list **was** refetched (approach 1 never refetched here) and was
refetched **once** (not once per delete).

**B2, a server-confirmed failure is the last to finish.** The confirmed mutation reconciles only in
`onSuccess`, which never runs:

Source: tests/lib/optimistic-concurrency.test.ts:194-204 @ 6efd72d4
```ts
    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(before);

    // Its onSuccess never runs, but the status transition still drains.
    h.fail('confirm');
    await confirm;
    await flush();
    expect(h.fetches()).toBe(before + 1);
    expect(h.notifications.at(-1)).toEqual(['b', 'c']);
```

**B4, two failures in a row.** The first failure can't restore its snapshot (B is pending), and the
second can't either (a refetch is owed). The result is server truth:

Source: tests/lib/optimistic-concurrency.test.ts:352-361 @ 6efd72d4
```ts
    h.fail('a');
    await deleteA;
    await flush();
    h.fail('b');
    await deleteB;
    await flush();

    // Neither failed delete stays applied: server truth is restored.
    expect(h.fetches()).toBe(before + 1);
    expect(h.notifications.at(-1)).toEqual(['a', 'b', 'c']);
```

**N1, one invalidation per batch.** A spy on `invalidateQueries` checks the call, not just the fetch
count:

Source: tests/lib/optimistic-concurrency.test.ts:260-269 @ 6efd72d4
```ts
  it('invalidates a batch once, skipping duplicates and keys a broader key covers (N1)', async () => {
    const h = await loaded();
    const invalidate = vi.spyOn(h.queryClient, 'invalidateQueries');
    const before = h.fetches();
    requestInvalidate(h.queryClient, [LIST_KEY, ROOT, LIST_KEY]);
    await flush();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ROOT });
    expect(h.fetches()).toBe(before + 1);
  });
```

The other cases: a pending child key blocks a parent invalidation and the reverse (`:207`); a realtime
request during a pending delete is deferred (`:233`) and runs at once when idle (`:252`);
`cancelRefetch: false` survives deferral and merging (`:271`); an older full response is not installed
over a newer pending write (`:366`); reconnect is skipped while busy and runs when idle (`:446`); a
skipped stale mount refetch runs once idle (`:481`), and a fresh one queues nothing (`:510`).

## The hook test (S4)

Source: tests/hooks/mutation-affects-stable.test.tsx:56-61 @ 6efd72d4
```tsx
    expect(isQueryKeyBusy(client, queryKeys.tasks.proofs('task-a'))).toBe(true);

    rerender({ taskId: 'task-b' });
    expect(isQueryKeyBusy(client, queryKeys.tasks.proofs('task-a'))).toBe(true);
    // Unrelated families are never blocked by the proof delete.
    expect(isQueryKeyBusy(client, queryKeys.tasks.comments('task-a'))).toBe(false);
```

With `affects` built from `taskId`, the rerender would have moved the pending delete onto `task-b`,
and `task-a` would have become "idle" while its delete was still in flight.

## The contract test

The checker's core, for any object literal with `onMutate`:

Source: tests/lib/optimistic-mutation-contract.test.ts:140-147 @ 6efd72d4
```ts
      if (onMutate) {
        const missing: Array<string> = [];
        if (!declaresAffects(node)) missing.push('meta.affects');
        const settled = callsCoordinator(handlerBody(findMember(node, 'onSettled')));
        const both =
          callsCoordinator(handlerBody(findMember(node, 'onSuccess'))) &&
          callsCoordinator(handlerBody(findMember(node, 'onError')));
        if (!settled && !both) missing.push(`${COORDINATOR_SETTLE} on success and failure`);
```

The second test runs the checker on nine small fixtures, including method syntax, a commented-out call,
a handler passed by reference (reported, since it can't be checked), and a server-confirmed mutation
that declares `affects` without `installOrRefetch` (S3). A guard asserts that the scan sees more than
20 files with `onMutate`, so a broken path can't make the test pass by finding nothing.

## The browser spec

The spec holds both `DELETE` responses in `page.route`, releases A, then B, and records which deleted
titles are rendered **after every DOM change** with a `MutationObserver` in the page. Two assertions
carry it:

Source: e2e/optimistic-concurrent-deletes.spec.ts:136-140 @ 6efd72d4
```ts
    const between = events.slice(
      events.indexOf('delete-done:notification-a'),
      events.indexOf('delete-done:notification-b')
    );
    expect(between, 'no list refetch while a delete is still pending').not.toContain('list-get');
```

Source: e2e/optimistic-concurrent-deletes.spec.ts:145-151 @ 6efd72d4
```ts
    for (const [index, item] of notifications.slice(0, 2).entries()) {
      const firstGone = presence.findIndex((row) => !row[index]);
      expect(firstGone, `${item.title} was removed`).toBeGreaterThanOrEqual(0);
      expect(
        presence.slice(firstGone).some((row) => row[index]),
        `${item.title} reappeared after it was deleted`
      ).toBe(false);
```

A `toHaveCount(0)` check alone would miss a reappearance that lasts one frame. The DOM recording
doesn't.

## How to run

```bash
# Interleavings, hook, contract and AI chat list tests
pnpm exec vitest run tests/lib tests/hooks "apps/web/src/app/(app)/ai-chat"

# Types
cd apps/web && npx tsc --noEmit

# Browser (mocked auth). Use your own port so another worktree's server isn't tested.
PLAYWRIGHT_WEB_PORT=3012 pnpm exec playwright test e2e/optimistic-concurrent-deletes.spec.ts --repeat-each 3

# Real-auth Volume Points specs (local Supabase, after pnpm e2e:seed)
PLAYWRIGHT_MOCK_AUTH=false pnpm exec playwright test e2e/uhp-volume-points-quarter.spec.ts \
  e2e/uhp-vp-standards.spec.ts e2e/uhp-vp-monthly-chart.spec.ts
```

## Results

| Check | Code under test | Result |
|---|---|---|
| `pnpm exec vitest run tests/lib tests/hooks "apps/web/src/app/(app)/ai-chat"` | final (`80687504`) | 98 files, 1024 tests passed (re-run while writing this study, at `8a1f0861`, which adds only a CHANGELOG commit: same) |
| `cd apps/web && npx tsc --noEmit` | final (`80687504`) | exit 0 |
| `pnpm exec biome check --formatter-enabled=false --diagnostic-level=error <changed files>` | final | 2 errors, both pre-existing on `main` (see below) |
| `optimistic-concurrent-deletes.spec.ts --repeat-each 3` | coordinator + seed (`a680e02b`) | 6/6 passed (1440 px and 390 px) |
| Real-auth Volume Points specs (3 files) | `a680e02b` | 5/5 passed |
| Mocked Work Tracker and project specs (5 files) | `a680e02b` | 13 passed, 6 failed; the same 6 fail on `main` at `b79285cd` |
| `optimistic-concurrent-deletes.spec.ts`, 3 repeats | approach 1 (`0a12fa6c`) | 6/6 passed |
| `pnpm test` (full unit suite) | approach 1 (`0a12fa6c`) | 1932 passed, 1 skipped |
| `optimistic-concurrent-deletes.spec.ts` | final (`8a1f0861`) | 2/2 passed (1440 px and 390 px) |

Browser runs used `PLAYWRIGHT_WEB_PORT=3012`, and the server answering on that port was confirmed to be
this worktree's.

**The two Biome errors** are `useTemplate` in `OffboardingChecklistDialog.tsx` and
`useKeyWithClickEvents` in `admin/directory/page.tsx`. Both files were touched by this PR, and both
errors exist on `main` unchanged.

**The six mocked failures** come from `work-tracker-kanban`, `work-tracker-experience`,
`department-lead-work-tracker`, `project-contributors-dialog` and `project-co-leads`. They assert text
that no longer exists anywhere in `apps/web/src` (for example "Contributors can participate without
lead management access"), or expect a combobox where the page now shows a read-only status badge. They
fail identically on `main` at `b79285cd`, so this is existing spec drift, not a regression. We counted
them as failing, not as passing.

## What these tests do not prove

- **Approach 1 passed the browser spec too.** The spec catches the original bug, but none of the five
  Blockers: two settles in the same wave, failures, cross-family overlap and realtime need the unit
  interleavings. A green browser run is necessary, not sufficient.
- **Only two red runs were recorded.** With its fix reverted, the S2 mount test
  (`runs a skipped stale mount refetch…`) failed, and so did the S4 task-proof test, run against the
  prop-derived `useTaskProofs`. Both pass with the fix. The Blocker tests (B1–B5) were not run against
  approach 1, so "would have failed before" is argued from the code for those, not measured.
- **The contract can't see a wrong family.** `affects: [queryKeys.tasks.all]` on a hook that also
  patches `workTracker` passes. Review is the only check today.
- **The concurrent-deletes spec mocks the API.** It proves the client never renders a stale list. It
  doesn't exercise real Supabase timing.
