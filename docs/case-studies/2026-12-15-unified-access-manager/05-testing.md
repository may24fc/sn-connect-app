# 05 · Testing

Counts for the five unit-level files come from a vitest run at commit `6cd81fb8` on 2026-12-15:
5 files, 96 tests, all passing. The RLS count (21) comes from the task tracker's record of the
round-1 run and from counting the cases in the file (two `it.each` rows and nineteen `it`
blocks). The Playwright counts (13 ui-mocked tests, 1 real-stack test) are counted from the spec
files. **The two Playwright specs and the RLS suite need a running local Supabase stack and
browser, and were not re-run for this study; the repo records no pass counts for the Playwright
specs.** `pnpm lint` and `pnpm typecheck` were also not part of this write-up. Examples and
fixtures are fictional.

## The layers

| Layer | Where | What it can prove | What it can't |
|---|---|---|---|
| Unit: model | `tests/components/access/access-manager-model.test.ts` (32) | Every state rule: effective OR, toggle, Select all, diff, dirty, legacy both-off, save block, summary, filter | That the screen wires them correctly |
| Unit: route | `tests/api/marketing-access-grants-route.test.ts` (52) | Auth, Zod rejects, RPC-result and SQLSTATE mapping, receipt, UUID casing, no legacy POST/DELETE, log hygiene, token parity with SQL | Real SQL or RLS |
| Unit: people view | `tests/api/marketing-access-people.test.ts` (4) | Paging, keyset cursor, a revoke between pages, DB-side filtering | A real 1,000-row table |
| Unit: hook | `tests/hooks/useMarketingAccess.test.tsx` (5) | The 409 refresh counts only its own fetch; no second people fetch | Browser behaviour |
| Unit: UI primitive | `tests/components/dropdown-menu-checkbox-item.test.tsx` (3) | The indeterminate minus and `aria-checked="mixed"`; existing callers unchanged | — |
| RLS (local Supabase) | `tests/rls/marketing-access-grants-set.rls.test.ts` (21) | Who may call, version and parallel races, the mixed-writer race, no-op, domain, audit, entry policy, dedupe, index | The route or the UI |
| ui-mocked | `e2e/access-manager-ad-spend.spec.ts` (13, `@smoke`) | The screen's behaviour and the exact `PUT` body, with every API stubbed | That the real server agrees |
| Real stack | `e2e/integration/access-manager-ad-spend.spec.ts` (1, `@real-stack`) | One save through the real dialog, route, RPC, RLS and audit; the employee can then submit on exactly those platforms; the employee's `PUT` is 403 | Concurrency (that is the RLS layer's job) |

The split follows the plan's validation table: rules as unit tests, the boundary as RLS tests,
the screen as a stubbed browser spec, and one end-to-end journey on the real stack.

## The RLS suite

This is where the feature's guarantees are proved, because only a real database can show a race.
Fixtures are scratch platforms and users created in the file and removed afterwards; the shared
sample platforms and accounts' grants are never touched.

| Group | What it pins |
|---|---|
| Who may call | An employee and an associate get `42501` with the message "Only admins can manage marketing access", and nothing is written (no rows, no audit). Anon gets `42501` and `has_function_privilege` is `f` for anon, `t` for authenticated. An admin saves. |
| Version and races | A stale version returns `{error:'stale'}` and changes nothing. Two parallel saves with the same version give **exactly one success and one stale**, and only the winner's platform exists. |
| Direct writes and the trigger | A direct revoke racing an RPC save never ends with both succeeding and the grant restored. The trigger exists and is enabled. |
| No-op and legacy rows | An unchanged save writes no grant row and no audit row. A legacy both-off row survives an untouched save even while another row changes. A new both-off platform, and changing a platform to both-off, are refused with `empty_permissions` and write nothing. |
| The domain | Rows on a soft-deleted platform, and NULL-platform rows, are never read or changed. A soft-deleted platform in the request is `unknown_scope`. Malformed bodies are `invalid_request`. `user_not_found` appears only when the save *adds* a platform. |
| Audit | One summary row by the admin, metadata keys exactly `added_platform_ids`, `removed_platform_ids`, `updated`, `duplicates_removed`; every metadata leaf is a UUID, a boolean or an integer; the serialised metadata contains no `@`. |
| Entry policy | A person can submit entries only on platforms saved with `can_submit`; swapping the flags through the RPC swaps the policy's outcome (`42501`, "row-level security"). |
| Dedupe and index | The migration's own `DO` block is extracted from the file and run in a rolled-back transaction: three active rows with flags `10`, `01`, `00` collapse to one row `11`, the others are soft-deleted, a lone row, NULL-platform rows and an already deleted row are left alone. The unique index refuses a second active row with `23505` but allows NULL platforms. |

### Races are tested with the race forced

A race test that depends on timing is a test that passes by luck. Two techniques keep these
deterministic:

- **Hold the lock from a third session.** The parallel-saves test takes the person's advisory
  lock in a separate SQL session, starts both RPC calls, waits until `pg_stat_activity` shows both
  blocked on it (`pg_blocking_pids`), then releases. Both are provably in flight before either
  reads the version, so the outcome is decided by the lock, not by scheduling.
- **Queue writers in a chosen order.** The mixed-writer test holds a row lock on platform A, starts
  the direct revoke (it queues on the row), waits until one lock waiter is visible, then starts the
  RPC (which takes the person lock and passes its version check, then queues on the same row), waits
  for two waiters, and releases. The revoke is first in the queue; the RPC is inside its window.

The assertion is the safety property, not one particular outcome:

Source: tests/rls/marketing-access-grants-set.rls.test.ts:399-410 @ 5de8e4b6
```ts
      // Never: the revoke reported success, the save reported success, and A is active again.
      expect(revokeSucceeded && saveSucceeded && activeA).toBe(false);
      // A failed side failed loudly: a deadlock abort (40P01) or a stale result, nothing else.
      if (!revokeSucceeded) expect(revoked.error?.code).toBe('40P01');
      if (!saveSucceeded) {
        expect(
          saved.error?.code === '40P01' ||
            (saved.result !== null && 'error' in saved.result && saved.result.error === 'stale')
        ).toBe(true);
      }
      // A successful revoke is effective.
      if (revokeSucceeded) expect(activeA).toBe(false);
```

With the trigger installed, either the revoke waits and lands after the save, or Postgres aborts
one side with `40P01`; both are acceptable and both are loud. What can never happen is two
successes and a resurrected grant.

### Red, then green

The mixed-writer test was written against the fix's absence and run in both states. The task
tracker records the red result: with the trigger disabled, both writers succeed and the revoked
grant comes back. With the trigger, the suite passes 21 of 21. The red run's raw output is not
kept in the repo, so this study relies on the tracker's record. The file also reads
`SET_GRANTS_RPC` from the environment so a copy of the function with a deliberate fault can be
pointed at the same tests, which is how a verifier shows a check can fail.

## The route and people-view tests

The route's 52 tests are grouped by what they defend:

- **Authentication and role.** Every handler returns 401 when signed out, before touching data;
  `GET ?view=people` returns the people view for an admin.
- **Request validation.** The `PUT` rejects, with 400 and **without calling the RPC**, a bad
  UUID, a bad version, an extra key, a duplicate platform, and a non-JSON body. An empty `grants`
  array (remove all) and a both-off flag pair are accepted by the route; the RPC decides about the
  latter.
- **Results and errors.** The RPC is called through the RLS-scoped client with the wire format;
  `42501` is 403; `23505` and `40P01` are 409 with `code: 'stale'`; any other database error, an
  unknown RPC error string and the removed `ineligible_user` are a generic 500 that does not echo
  them.
- **The receipt.** It is built from what the RPC committed, not from the re-read, and a failed
  re-read still returns 200 with `person: null`.
- **Casing.** User and platform ids are lowercased, and the same platform in two cases is a
  duplicate.
- **No legacy writes.** The route module exports no `POST` or `DELETE`.
- **Log hygiene.** Five tests assert only a fixed event name and a SQLSTATE reach `console.error`.
- **Token parity.** The empty set is `md5('')`; a four-row set in any order equals a token computed
  on the local database with the migration's expression; changing any flag, platform or row
  changes it.

### The keyset test

The people-view test reproduces round 2's bug with a fake admin client whose table can change
*between* page requests:

Source: tests/api/marketing-access-people.test.ts:176-182 @ 6cd81fb8
```ts
    const rows = grantsAcrossUsers(GRANT_PAGE_SIZE + 3, GRANT_PAGE_SIZE - 1);
    // After page 1 is served, revoke a row that page 1 already returned. With offset
    // paging, page 2 would start one row later and miss the first of Sam's rows.
    const { client } = fakeAdmin(rows, (grants, requestIndex) => {
      const first = grants.find((row) => row.id === grantId(0));
      if (requestIndex === 0 && first) first.deleted_at = '2026-12-15T00:00:00Z';
    });
```

The assertion follows the load:

Source: tests/api/marketing-access-people.test.ts:186-198 @ 6cd81fb8
```ts
    const sam = people.find((person) => person.userId === SAM);
    const samRows = rows.filter((row) => row.user_id === SAM);
    expect(samRows).toHaveLength(4);
    expect(sam?.version).toBe(
      computeMarketingAccessVersion(
        samRows.map((row) => ({
          id: row.id,
          platformId: row.platform_id ?? '',
          canSubmit: row.can_submit,
          canViewOverview: row.can_view_overview,
        }))
      )
    );
```

The assertion is on the **version token**, the thing that matters downstream: Sam's token must
equal the token of all four of Sam's rows. With offset paging, page 2 would start one row late,
Sam's first row would be missing and the tokens would differ. The suite also checks the first page asks for no cursor and the second for `id >` the last
id of the first, and that every request is ordered and limited to the page size.

## The hook test

`tests/hooks/useMarketingAccess.test.tsx` covers round 2's other finding. It drives the real hook
with a fake `fetch` and a React Query client, and asserts that a 409 rejects with
`refreshed = true` when the refetch it started succeeds; with `refreshed = false` when that
refetch fails *despite recently fetched data* (the case the older check got wrong); and that the
people view is not fetched a second time after the conflict refresh.

## The model tests

The 32 model tests are the plan's "nothing widened or narrowed by accident" criterion made
executable. The ones that matter most:

| Rule | Test |
|---|---|
| A duplicate's flags are OR-ed | "ORs the flags of duplicate entries for one scope" |
| Inactive scopes are never shown or sent | "leaves out grants on inactive scopes" |
| Re-ticking restores the loaded flags, never the defaults | "re-ticking a loaded scope restores its LOADED flags"; "re-ticking a loaded both-off scope restores both-off" |
| An untick then a retick is not dirty | "an untick followed by a retick is not dirty" |
| An untouched legacy both-off scope does not block | "flagged 'No permissions' and does not block the save" |
| A new or edited both-off scope blocks | "a NEW scope with every flag off is blocked with the scope name"; "an EDITED scope turned both-off is blocked" |
| Removing everything is valid only for an existing person | "an existing person who unticks everything is valid: it becomes a 'remove all'" |

## The ui-mocked spec

Thirteen tests, tagged `@smoke`, with the directory, the people view and the `PUT` stubbed so the
spec can assert the **exact request body**. They cover: Select all then untick one (the other five
platforms saved with their flags); a mixed-flags row saving its loaded values unchanged; a
legacy both-off platform marked and saved unchanged; the 409 notice and the follow-up save
carrying the new version; a failed refresh offering Reload, which recovers; any other error
keeping the row dirty with an alert; Save disabled with its reason; the discard and remove
confirmations; the remove prompt sending the version from when it opened even if the list
refreshes; unticking everything being a confirmed removal; and a 390px layout with an axe scan
that finds no serious violations.

One of those is the pinned-version test from [04-patterns.md](04-patterns.md) lesson 4: it holds a
different row's save open, opens the remove prompt, lets the list refresh underneath it with
Sam's version changed by "another admin", confirms, and asserts the `PUT` carries Sam's *old*
version.

## The real-stack spec, and the hydration failure

The single real-stack test is the journey from the plan: an admin gives a fictional employee,
Alex Rivera, two platforms **in one save** through the dialog. It then checks the `PUT` body, that
two active rows exist, that there is exactly one summary audit row with the admin as
`performed_by`, that the people view now lists Alex with both platforms, that Alex in their own
session can submit on those two platforms and no others, and that Alex's `PUT` and people-view
`GET` are both 403 with nothing written. Teardown is scoped to the fixture and fails on error. The
spec declares the two 403s it expects (`allowedResponses`) so that any *other* console or network
error fails the run.

Its first run failed on the first click, and the cause was not the product:

- **Symptom.** `Grant Access` was visible and clicked, but the dialog never opened.
- **Cause.** The page is server-rendered. The button is on screen before React hydrates, and a
  click before hydration is dropped. The spec's own comment records the measurement: the dialog
  stays closed for 120 seconds.
- **Not the fix.** A loop that retried the click until it worked (a draft; it never reached a
  commit).
- **The fix.** Wait for the dashboard's own data fetch, which only runs after hydration, then click
  once (the excerpt in [04-patterns.md](04-patterns.md) lesson 5). Commit messages for both specs
  say so: "Waits for the page's post-hydration fetch before clicking" / "before opening the
  dialog".

## The lane split

| Lane | What it did |
|---|---|
| Implementer (Opus) | The migration, RPC, route, shared component, adapter, hook, dropdown change, and the round-1 and round-2 fixes. Source commits carry an Opus co-author trailer |
| Verifier (Sonnet) | The RLS, route, model and Playwright tests, the spec-map rule, and the round-1 test additions. Test commits carry a Sonnet co-author trailer |
| Code review and security review (Codex) | Two independent reviewers, each over the whole diff |

As in earlier studies, the implementer and the verifier are different lanes, so the tests are not
written by the author of the code they check.

## Review round 1

Round 1 found **two Blockers**, raised **independently by both Codex reviewers**, plus six
should-fix items and a nit. Each was fixed as a rule and has a test:

| Finding | What the review found | Fixed by | Guarded by |
|---|---|---|---|
| **B1** | The migration's dedupe merges flags and soft-deletes duplicates in separate statements. A write between them could soft-delete a row whose flags were not yet merged (someone loses submit access) or create a duplicate the index build then rejects | `LOCK TABLE ... SHARE ROW EXCLUSIVE MODE` first, held through the index and trigger | The dedupe tests run the migration's own block; **no automated race test forces a write between the two statements**. The guard is the lock plus the migration's comment. See "What is not covered" |
| **B2** | The lock lived only in the RPC. A direct writer (PostgREST, maintenance code) could commit between the version check and the writes, and the RPC then re-inserted the revoked grant | A `BEFORE` row trigger takes the same lock; the legacy per-platform `POST`/`DELETE` and `GET` were deleted; `40P01` maps to 409 | The mixed-writer RLS test (red with the trigger disabled); "exports no POST or DELETE"; the 40P01 route test; the trigger-installed check |
| S1 | A failed profile re-read after a committed save turned into a 500 | `PUT` returns `receipt` (what the RPC committed) and a best-effort `person` | Two route receipt tests |
| S2 | The people view could silently stop at the 1,000-row limit | Filter active rows on active platforms in the database; page by `id` | The paging and filter cases in `marketing-access-people.test.ts` (3 at the time) |
| S3 | The remove confirmation read the live version when confirmed | It pins the person and version shown when it opened | The ui-mocked pinned-version test |
| S4 | A 409 notice inside the row vanished when the row reloaded | A dialog-level notice; Reload when the refetch failed | The ui-mocked 409 and failed-refresh tests |
| S5 | UUID casing could defeat the duplicate check | Lowercase UUIDs in Zod | Two route casing tests |
| S6 | The RPC accepted unknown keys and non-object elements and could run a length check on a non-array | Reject both; check the array type first, in separate statements | `refuses malformed bodies with invalid_request` |
| Nit | After "Add person", focus stayed on the picker | Focus moves to the new row's platform menu | The ui-mocked focus case |

Both Blockers were found by both reviewers working separately, which is part of why they were
treated as real rather than as one reviewer's taste.

## Review round 2

Round 2 found two further issues, both fixed in `6cd81fb8`:

- **Offset paging shifts when an earlier row is revoked.** Fixed with keyset paging, and the
  revoke-between-pages test above.
- **A conflict refresh that could count an older fetch.** After a 409 the dialog claimed it had
  refreshed if the people query's `dataUpdatedAt` was recent, which a background fetch that began
  before the conflict could satisfy. Fixed by giving the 409 path its own cancel-and-fetch, and the
  five hook tests above.

The same commit also removed three specs from `e2e/hygiene-baseline.json`, a list of specs
known to be failing, because they now pass.

## What is not covered

- **B1 has no race test.** The dedupe is tested single-threaded, and the lock is verified by
  reading and by the migration applying locally. Forcing a write between two statements of a
  migration's `DO` block needs a session holding a lock mid-block, which the file does not do.
- **The deadlock is mapped, not forced.** The route test proves `40P01` becomes a 409, and the
  mixed-writer test accepts either outcome, but no test forces the deadlock deterministically.
- **Paging at real scale.** The keyset logic is tested against a fake client. No test runs the
  real query against a table with more than 1,000 grants.
- **Other features.** UHP, CRM, ATS, Revenue Forecast, AI Spending and PA Tasks are not in this PR.
- **The Revenue Forecast 403s on the Ad Spend page.** Observed while running the specs; not
  caused or changed by this PR and not tested. See [06-results.md](06-results.md).
- **Production.** The migration has been applied only to the local database. The release steps
  (a clean `supabase db push --linked --dry-run` listing only this migration, then the push) are
  still ahead.
- **Latency.** Nothing here makes a speed claim and nothing was measured.

## How to run

```bash
pnpm exec vitest run tests/api/marketing-access-grants-route.test.ts tests/api/marketing-access-people.test.ts tests/components/access/access-manager-model.test.ts tests/components/dropdown-menu-checkbox-item.test.tsx tests/hooks/useMarketingAccess.test.tsx
pnpm supabase:start:lean && pnpm db:migrate:local && pnpm e2e:seed   # local stack; never `pnpm db:migrate`
pnpm test:rls                                                        # includes marketing-access-grants-set.rls.test.ts
pnpm e2e:affected                                                    # the specs and layers for the change set
pnpm exec playwright test e2e/access-manager-ad-spend.spec.ts        # ui-mocked, no stack needed
```

The real-stack spec runs under `playwright.integration.config.ts` against local Supabase and needs
`PLAYWRIGHT_MOCK_AUTH=false`. `pnpm db:migrate` pushes to production and is a release step only.
