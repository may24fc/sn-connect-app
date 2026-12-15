# 07 · Study guide

This guide covers PR1. Each exercise names the file to read first and uses synthetic material, so
you can do it in a scratch project or a scratch Postgres. It assumes you have read
[01-problem.md](01-problem.md) and [02-design.md](02-design.md).

## Takeaways

1. **A whole-set save needs a whole-state guard.** When one request changes several rows, no
   single column can say "this changed". Derive a token from the rows (here an md5 of
   `id:platform:flags`), send it back with the request, and recompute it under the lock.
2. **Put the check under the lock, and the lock where every writer must take it.** A lock inside
   the function protects the function. A `BEFORE` row trigger that takes the same lock protects the
   table. Ask who else can write the rows, not only who calls your code.
3. **"One transaction" is not "nothing else runs".** In Read Committed, other transactions commit
   between your statements. A migration that reads, decides and writes needs a table lock before
   its first read.
4. **Merge duplicates to the answer the policies already compute.** RLS granted through `EXISTS`,
   so duplicate rows already meant OR. Collapsing them to their OR changes nobody's access, and an
   index can then forbid new ones.
5. **Run the function as the caller.** `SECURITY INVOKER` keeps RLS as the boundary, puts the real
   user in the audit trail, and leaves no service-role path to harden. Add the role check inside
   only to get a clean error.
6. **Separate what happened from what to show.** After a commit, nothing may turn the result into
   a failure. Return the committed receipt; treat the display read as best effort.
7. **Capture what the user saw when they saw it.** An optimistic-concurrency token only protects
   the user if it is the one *they* looked at. Pin edits and confirmations to it.
8. **A deadlock is a conflict.** Accept the rare aborted transaction when the alternative is two
   writers both succeeding. Map it to a retryable response and say so in a comment.
9. **Use keyset paging for any read that must be complete while the data changes.** An offset moves
   when earlier rows disappear; `id > last` does not.
10. **Prove a race by forcing it.** Hold a lock from a third session so both callers are provably
    in flight; assert the safety property, not one outcome; watch the test fail without the fix.
11. **Wait for a signal, not a delay.** When a UI step works on retry, find the event that means
    "ready" and wait for it. A retry loop hides the reason.
12. **Soft versus hard validation.** Block certain mistakes (a new both-off scope); flag possible
    legacy data (an untouched both-off scope) and let it pass unchanged.
13. **Test the rules apart from the screen.** The model's 32 tests run in milliseconds and cover the
    "nothing widens by accident" criterion without a browser.

## Glossary

| Term | Meaning |
|---|---|
| Access manager | The shared `AccessManagerDialog`: people with access, an add-person picker, a scope menu per row |
| Adapter | A feature's configuration of the manager: title, noun, flags, eligibility, and two hooks (`useGrants`, `useSave`) |
| Scope | One thing a person can be granted (here, an ad platform) |
| Flag | A per-scope permission (`canSubmit`, `canViewOverview`) |
| Grant row | A row in `marketing_access_grants`; soft-deleted by setting `deleted_at` |
| Active | `deleted_at IS NULL` |
| Domain | Active rows on active platforms: what the version covers and what a save may change |
| Effective state | The flags of a person's scope after OR-ing duplicate active rows (what RLS enforces) |
| Legacy both-off row | An existing row with both flags off: grants nothing, shown with a "No permissions" note, saved back unchanged |
| Version token | md5 of the person's in-domain rows as `id:platform:flags`, sorted by id in byte order |
| `EMPTY_ACCESS_VERSION` | `md5('')`, the version of a person with no grants |
| `stale` | The RPC's result when the supplied version no longer matches; the route returns 409 |
| Receipt | What a committed `PUT` returns from the RPC (`version`, `grants`), independent of any later read |
| Advisory lock | An application-defined lock taken with `pg_advisory_xact_lock(key)`, released at commit or rollback, re-entrant in one transaction |
| Person lock | The advisory lock keyed `marketing_access_grants:<user id>` |
| Row trigger lock | A `BEFORE ... FOR EACH ROW` trigger that takes the person lock for any writer |
| `SHARE ROW EXCLUSIVE` | A table lock that blocks all writers but allows reads; the migration holds it through the dedupe |
| `40P01` | Postgres's deadlock-detected error; the route maps it, with `23505`, to 409 |
| Keyset paging | Reading in pages by `id > last id seen`, ordered by `id`, instead of by offset |
| Server-confirmed | A mutation that shows pending until the server's state has been refetched; it predicts nothing |
| Pinned edit | An edit carrying the version and loaded state it started from (`RowEdit`) |
| Hydration | React attaching event handlers to server-rendered HTML; a click before it is dropped |

## Practice exercises

### 1. Compute a version token by hand

Read `computeMarketingAccessVersion` in `_people.ts`. Take these three rows and compute the token
by hand, then in code:

| id | platform | submit | overview |
|---|---|---|---|
| `b1` | `p1` | yes | no |
| `a2` | `p2` | no | yes |
| `c3` | `p1` | no | no |

Write the payload string (sorted by id), hash it, then add a fourth row and show the token changes.
What is the token for no rows?

*Hint:* the order is the byte order of the ids, not the platforms', and the empty payload hashes
to `d41d8cd98f00b204e9800998ecf8427e`.

### 2. Why are the ids in the token?

Two people have the same single grant: submit on `p1`. For one, the row's id is `a1`. For the other,
`z9`. In a world where the token covered only platform and flags, would their tokens be equal? Now
describe a duplicate-collapse (two active rows on `p1` become one) and show a case where only a
token that includes ids detects the change.

*Hint:* a flags-only token for `{p1: 10}` is the same before and after a duplicate is soft-deleted
if their OR is unchanged.

### 3. Reproduce the resurrected grant

In a scratch Postgres, create a table `grants(id, user_id, platform_id, active)`. Write
`save(user, wanted_platforms[])` as a function that takes `pg_advisory_xact_lock(hashtext(user))`,
then removes unwanted rows, then **inserts any wanted platform with no active row**. In two `psql`
sessions, run a plain `UPDATE grants SET active = false WHERE id = ...` between the function's lock
and its insert (hold a row lock in a third session to queue them). Show that the revoked platform
comes back.

Illustrative (not from the repo):
```sql
CREATE FUNCTION save(p_user uuid, p_wanted uuid[]) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_user::text));
  UPDATE grants SET active = false
   WHERE user_id = p_user AND active AND platform_id <> ALL (p_wanted);
  INSERT INTO grants (id, user_id, platform_id, active)
  SELECT gen_random_uuid(), p_user, w, true FROM unnest(p_wanted) w
   WHERE NOT EXISTS (SELECT 1 FROM grants g
                     WHERE g.user_id = p_user AND g.platform_id = w AND g.active);
END $$;
```

*Hint:* the INSERT's `NOT EXISTS` runs against a fresh snapshot, after the revoke committed.

### 4. Close it with a trigger, then find the deadlock

Add a `BEFORE INSERT OR UPDATE OR DELETE ... FOR EACH ROW` trigger on `grants` that calls the same
`pg_advisory_xact_lock`. Re-run exercise 3. Then try a *direct update of the same row* while a
`save()` that also updates that row is in flight, and draw the waits: who holds the row lock, who
holds the advisory lock, who wants which?

Read the comment above `trg_marketing_access_grants_person_lock` in the migration and say in one
sentence why a direct `UPDATE` can deadlock but a direct `INSERT` cannot.

*Hint:* an `UPDATE` locks its row before a `BEFORE` row trigger runs; an `INSERT` has no existing
row to lock.

### 5. A dedupe that is not a widening

Given active rows for one person on one platform with flags `10`, `01`, `00` (oldest to newest),
write the window query that keeps the newest row with the OR of the flags and soft-deletes the rest.
What are the survivor's flags? Argue why that is not a widening of the person's access, using the
RLS `EXISTS` rule.

*Hint:* the survivor is `11`, which is what the three rows already granted together.

### 6. Offset versus keyset, on paper

You have rows with ids `1..7` and a page size of 3. Page 1 returns `1,2,3`. Before page 2 is
requested, row `2` is revoked. List what page 2 returns with an offset of 3 and with `id > 3`.
Then write both loops and a fake data source that lets a callback change the data between
requests.

*Hint:* after row 2 disappears the table is `1,3,4,5,6,7`, so an offset of 3 starts at `5`.

### 7. A receipt that cannot fail

Take a handler that calls a stored function, then re-reads a profile and returns both. Restructure
it so a failure in the re-read still returns the committed result with `person: null`, and so the
failure is logged with only an event name and an error code. Write the two tests: one proving the
receipt is built from the function's own result, one proving the re-read failure keeps a 200.

*Hint:* decide first which values must come from the commit and which may be missing.

### 8. Pin the edit

In a small reducer-based component, store for each edited row `{ draft, baseVersion, baseLoaded }`.
Simulate a list refetch that changes a person's version while their edit is open. Show that a
version read from the live list at save time would send a stale token for a state the user never
saw, and that the pinned version sends the one they loaded and gets a 409 from the server instead
of overwriting.

*Hint:* the 409 is the feature; a silent send of the new version would defeat it.

### 9. Wait for readiness

You have a server-rendered page whose button is visible before the framework attaches handlers.
Write a Playwright snippet that waits for an API response that is only requested after hydration,
then clicks once. Explain why `page.waitForTimeout(2000)` and a retry loop are both worse. What
would you do if no such request existed?

Illustrative (not from the repo):
```ts
const ready = page.waitForResponse(
  (res) => res.url().includes('/api/dashboard?period=') && res.status() === 200
);
await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
await ready;
await page.getByRole('button', { name: 'Open' }).click();
```

*Hint:* if the app has no such signal, add one on purpose (a `data-hydrated` attribute set in an
effect) rather than guessing a delay.

### 10. Soft or hard?

Classify each case as a hard block, a soft flag, or allowed, and say where it is enforced:

| Case | Answer |
|---|---|
| A newly ticked platform with both flags off | ? |
| An untouched existing platform with both flags off | ? |
| An existing platform edited to both flags off | ? |
| A new person with nothing ticked | ? |
| An existing person with everything unticked | ? |

Then check your answers against `saveBlockReason` and `legacyEmptyScopes` in the model and
`empty_permissions` in the RPC.

*Hint:* ask whether the admin *created* the odd state in this session.

### 11. Force a race deterministically

Design, without writing sleeps, a test in which two saves with the same version both reach the
function before either reads the version. What do you hold, from where, and how do you know both
are waiting? What is the assertion, and why is it "exactly one success and one stale" and not "the
first one wins"?

*Hint:* read the parallel-saves test: a third session holds the advisory lock, and
`pg_blocking_pids` tells you both are queued.

## Where to look next

- `docs/features/unified-access-manager/plan.md`: the plan, its PR split and the owner's decisions.
- [adr.md](adr.md): every decision with the options it beat.
- The [pattern catalog](../patterns/README.md): the two new pages from this study,
  [serialise every writer with a row-trigger lock](../patterns/serialise-every-writer-with-a-row-trigger-lock.md)
  and [keyset paging for stable reads](../patterns/keyset-paging-for-stable-reads.md), plus
  [compare-and-set](../patterns/compare-and-set-update.md) and
  [lock, then re-check](../patterns/lock-then-recheck.md).
- `tests/rls/marketing-access-grants-set.rls.test.ts`: the race tests, read with the lock-holding
  helpers at the top.
- `docs/apps/web/architecture/optimistic-ui.md`: the "Access managers" row, and why this feature
  is server-confirmed.
