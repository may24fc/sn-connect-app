# 01 · The problem: a deleted item that comes back

> Branch `fix/optimistic-concurrent-mutations`, based on `main` at `b79285cd`. "Before" references are to
> `main` at `b79285cd` and are cited as text. Code excerpts in this study are from the final code.
> Stack: Next.js App Router, React 19, TanStack Query v5 (`@tanstack/query-core` 5.101.0).

## What a user saw

Open the notifications page in the Control Hub. Delete notification A, then delete notification B a
moment later, before A's request has come back. Both rows disappear at once, as optimistic UI promises.
Then, a fraction of a second later, **B reappears**. It stays on screen until B's own request finishes,
and then it disappears again.

Nothing was lost on the server. Both deletes succeeded. But for a moment the screen said "B is still
here", which is exactly the doubt optimistic UI is meant to remove. A user who acts fast clicks delete
on B a second time, gets an error, and wonders whether the first click did anything.

The same flicker existed on every list in `apps/web` that used optimistic updates: tasks, projects,
expenses, onboarding checklists, UHP clients, Christmas Tree ornaments, AI sources, and so on. Two
quick edits on the same list could undo each other on screen.

## Why it happened

The Control Hub's optimistic mutations all followed the five-step recipe in
`docs/apps/web/architecture/optimistic-ui.md` (step 5 at `:21` on `b79285cd`): cancel, snapshot,
patch the cache, roll back on error, and **invalidate in `onSettled`** "to reconcile server-computed
fields, ordering, counts, permissions, and concurrent edits". The shared helper did exactly that
(`apps/web/src/lib/mutation-helpers.ts:123-128` on `b79285cd`): every settle invalidated every key it
touched, unconditionally.

That recipe is correct for one mutation at a time. With two, the timeline looks like this:

```text
t0  delete A starts   onMutate: cancel list fetches, remove A from the cache     screen: B, C
t1  delete B starts   onMutate: cancel list fetches, remove B from the cache     screen: C
t2  A's DELETE returns, A's onSettled invalidates the list -> GET /list starts
t3  GET /list returns [B, C]  (B's DELETE has not committed yet)                screen: B, C   <- B is back
t4  B's DELETE returns, B's onSettled invalidates the list -> GET /list
t5  GET /list returns [C]                                                       screen: C
```

`cancelQueries` in B's `onMutate` (t1) only cancels fetches that are **already in flight**. It cannot
stop a fetch that A's settle starts later (t2). The refetch is a faithful copy of the server at t2, and
at t2 the server still had B.

## The gaps

### Gap 1: settle-time invalidation ignores other pending mutations

- `apps/web/src/lib/mutation-helpers.ts:123-128` (`b79285cd`): `createOptimisticMutation` invalidated
  every key in `onSettled`, with no check for other pending mutations on the same keys.
- `apps/web/src/hooks/useNotifications.ts:213-214` (`b79285cd`): the notification delete did the same
  by hand, `queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all })`. About thirty
  hooks followed the same shape.

### Gap 2: background refetches have the same effect

A refetch does not need a settling mutation to bring B back. Any fetch that starts while B is pending
returns pre-B data:

- **Reconnect and mount.** `apps/web/src/lib/query-client.ts:22` (`b79285cd`) set
  `refetchOnReconnect: true`, and `refetchOnMount` was TanStack's default (`true`). Opening a second
  component that reads the same list during a pending delete refetched it.
- **Polling.** `useUnreadCount` polled every 30 seconds (`apps/web/src/hooks/useNotifications.ts:65`
  on `b79285cd`), whether or not a notification mutation was in flight.
- **Realtime.** Supabase realtime handlers invalidated directly. For example
  `apps/web/src/hooks/useRealtimeApplications.ts:39-54` (`b79285cd`) called `invalidateQueries` on
  the application lists and details for every `postgres_changes` event, and the Christmas Tree did the
  same (`apps/web/src/hooks/useChristmasTree.ts:513-516` on `b79285cd`).

### Gap 3: rollback restores a stale snapshot

Rollback restored the snapshot that `onMutate` took (`mutation-helpers.ts:100-111` on `b79285cd`). If A
failed after B had started, A's snapshot still contained B, so restoring it brought B back as well, this
time until the next refetch. The same applies to any whole-resource write: the Christmas Tree wrote a
mutation's full server snapshot straight into the cache (`cacheLocalMutationSnapshot`,
`useChristmasTree.ts:25-28` on `b79285cd`), so an older response could overwrite a newer optimistic
change.

### Gap 4: an optimistic list outside the cache

The UHP Volume Points page kept its entries and summary in `useState`
(`apps/web/src/components/uhp/UhpVolumePointsPage.tsx:189-190` on `b79285cd`). Each save or delete
kept `previousEntries` and `previousSummary` and put them back on failure (`:274-275`, `:314-315`,
`:327-328`, `:340-341`), then reloaded the whole page on success (`:308`, `:338`). Two quick deletes
had the same race, and no cache-level rule could ever reach it.

## What "done" looks like

1. Deleting A then B quickly never shows B again, in any order of responses, and the list is fetched
   once after the last delete settles, not after each.
2. A refetch from reconnect, mount, polling or realtime that would start during a pending mutation on
   the same data waits until that mutation settles, and still runs afterwards.
3. A failed mutation never restores a snapshot that predates another change; it refetches instead.
   Two failures in a row end in server truth, never in a half-applied state.
4. A full server response is written over the cache only when no other change to that data is pending.
5. The rules are enforced by a test that fails when a new optimistic mutation skips them.
6. Volume Points uses the same rules as every other list.

## Constraints

- **No server change.** The bug is entirely in the client cache. No API route or migration is needed.
- **TanStack Query semantics.** Whatever we build has to work with how v5 runs mutation callbacks,
  which turns out to matter a lot (see `02-design.md`).
- **About thirty hooks.** The fix has to be mechanical to apply and easy to check in review, or the
  next optimistic mutation will reintroduce the bug.
- **`CLAUDE.md`:** "Before changing client mutation or cache behavior, read
  `docs/apps/web/architecture/optimistic-ui.md` and classify the mutation as optimistic or
  server-confirmed." Strict TypeScript, no `any`.

## Assumptions and open questions

- **Which keys overlap?** Several hooks write the same cache from different "families". Task updates
  and project checklist changes both patch the Work Tracker cache. A fix keyed on one family name per
  list would miss that. This turned out to be the first design's undoing.
- **Is one extra refetch acceptable?** Deferring reconciliation means fewer refetches in the common
  case (one after a burst instead of one per mutation). A failed mutation that cannot roll back safely
  needs a refetch it didn't need before. We assumed that trade was fine.
- **Server-confirmed mutations** (no `onMutate`) write no optimistic state. Should they take part in
  coordination at all? The first answer was "yes, they join their family". Review showed it was wrong
  (`06-results.md`, S3).
