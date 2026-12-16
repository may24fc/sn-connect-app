# 06 · Results

Status as of 2026-12-15. Numbers come from the git history, the commit messages, the task tracker,
the migration, and a vitest run at `6cd81fb8` (see [05-testing.md](05-testing.md) for what was and
was not re-run). Where a number was not recorded, this file says so rather than estimating it.
All people in examples are fictional.

## Delivery status

| Item | Status |
|---|---|
| PR1: shared `AccessManagerDialog`, Ad Spend adapter, marketing RPC and migration (this study) | Implemented on `feat/unified-access-manager`, through review rounds 1 and 2; not merged |
| Migration `20261215100000` | Applied to the **local** database only. Production is a release step after the local gates and a clean `supabase db push --linked --dry-run` that lists only this migration |
| PR2 (ATS, Revenue Forecast, AI Spending) | Implemented on `feat/access-manager-single-scope`, off the merge of PR1 (`389a0255`); see "PR2" below |
| PR3 (UHP and CRM), PR4 (PA Tasks) | Not started |
| Users affected today | None: nothing is deployed |

## What shipped

Across 15 commits from the plan to round 2 (`ce4c67c0..6cd81fb8`): 29 files changed, 5,596 lines
added and 593 removed. Most of that is tests and docs:

| Area | Files | Lines added |
|---|---|---|
| Migration | 1 (`20261215100000_marketing_access_grants_set_rpc.sql`) | 490 |
| Route and people loader | `route.ts` (+149 −204), `_people.ts` (+238) | 387 |
| Shared component and model | 5 files under `components/access/` | 1,154 |
| Ad Spend adapter and hook | adapter (+74 −366), `useMarketingAccess.ts` (+116) | 190 |
| Tests (unit, RLS) | 6 files | 2,011 |
| Browser specs | 2 files | 1,001 |
| Plan, tracker, CHANGELOG, docs, spec map | 5 files | 321 |
| Other (query keys, `PersonSearchSelect`, dashboard render site, generated types, dropdown primitive, hygiene baseline) | 6 files | 42 |

### Before and after

| | Before | After |
|---|---|---|
| Granting one person three platforms | Three passes through the dialog, three `POST`s | One save, one `PUT`, one transaction |
| What the UI could express | One platform, flags always `true, true` | A person's whole set, each platform with its own two flags, mixed and both-off rows shown as stored |
| Concurrent edits to one person | Last writer wins, silently | The second save returns 409, writes nothing, and the dialog says so |
| Duplicate active rows | Possible (no unique index) | Merged by the migration; a partial unique index prevents new ones |
| Actor in the audit trail | NULL (service-role write) | The real admin, via the RLS-scoped client |
| Audit for a save | None from the route | One summary row, ids and booleans, only when something changed |
| Per-platform `POST`/`DELETE`/`GET` | Existed | Deleted; a test asserts the route exports no `POST` or `DELETE` |
| The Ad Spend dialog file | 384 lines of local state and raw `fetch` | A 92-line adapter over a shared component |

The code under `components/access/` is a larger footprint than the dialog it replaced (1,154
lines against 384), because it is the shared piece the other five dialogs are meant to reuse and
because the rules moved into a tested model. Whether the later PRs make the total smaller is not
measured yet; PR2 to PR4 are where that would show.

## Tests, as counted

| Layer | Count | Source |
|---|---|---|
| Model | 32 | vitest at `6cd81fb8` |
| Route | 52 | vitest at `6cd81fb8` |
| People view | 4 | vitest at `6cd81fb8` (3 after round 1, plus the keyset case) |
| Hook | 5 | vitest at `6cd81fb8` |
| `DropdownMenuCheckboxItem` | 3 | vitest at `6cd81fb8` |
| RLS | 21 | task tracker (21 of 21 after round 1) and a count of the file's cases |
| ui-mocked (Playwright) | 13 tests | counted from the spec |
| Real stack (Playwright) | 1 test | counted from the spec |

The five unit-level files total 96 tests and all passed. The pass or fail result of the RLS suite
after round 2 and of the two Playwright specs is not recorded in the repo and was not re-run for
this study.

## Review rounds, in numbers

| Round | What was found | What it became |
|---|---|---|
| Round 1 | **2 Blockers**, both raised independently by both Codex reviewers; 6 should-fix items (S1 to S6); 1 nit | B1: a table lock for the migration's dedupe. B2: a `BEFORE` row trigger taking the RPC's per-person lock, legacy writers removed, a red-green mixed-writer race test, `40P01` mapped to 409. S1 to S6 and the nit: receipt, DB-side filtering and paging, pinned remove version, dialog-level conflict notice, lowercased UUIDs, a stricter RPC shape check, focus after "Add person" |
| Round 2 | Offset paging skips a row when an earlier row is revoked mid-read; a conflict refresh that could count an older background fetch | Keyset paging with a revoke-between-pages test; a 409 path with its own cancel-and-fetch and five hook tests. Severity labels for round 2 are not recorded in the repo |

Each finding was fixed as a rule with a test, with one honest exception: B1 has no race test
([05-testing.md](05-testing.md), "What is not covered").

The plan required a security review for this PR (migration, RPC, changed route, authorization
data), and it ran as two independent reviewers. Both were Codex, per the project's team layout.

## What each decision cost

| Decision | Cost |
|---|---|
| Whole-set save with a version token | A reviewer or admin who loses a race gets a 409 and must re-review. The cost is rare and visible; the alternative was silent overwrite |
| `SECURITY INVOKER`, not `SECURITY DEFINER` | The function cannot see soft-deleted accounts through admin RLS, so the planned `ineligible_user` branch was unreachable and was dropped; a soft-deleted target is `user_not_found` |
| A `BEFORE` row trigger on every write | Every write to the grants table now takes an advisory lock; a direct write and a save on the same row can deadlock, and one is aborted (`40P01`, shown as a conflict). Accepted and documented |
| `SHARE ROW EXCLUSIVE` in the migration | Writers wait (up to the 5-second `lock_timeout`) while the dedupe runs; reads continue |
| Deleting the per-platform `POST`/`DELETE`/`GET` | Nothing else in the repo calls this route (a search of the repo outside the new hook, specs and tests finds only the spec-map and query-key comments), so nothing in-repo breaks. A caller outside the repo cannot be ruled out from here |
| Server-confirmed saves | The row waits for the refetch before it leaves pending, so a save feels slower than an optimistic one. Intentional: access is authorization data |
| One row, one save | No cross-person atomicity: ten people are ten saves, and one can fail while another succeeds |
| Version token over row ids | Any change to a person's rows moves the token, including ones that do not change effective access (a duplicate collapsing), so such a save is conservative rather than clever |

## PR2: single-scope adapters (2026-12-16)

PR2 moves ATS, Revenue Forecast and AI Spending onto the same `AccessManagerDialog`, with no
migration and no route change. Counts are from the working tree at the time of writing; the
PR is not merged, and the browser checks are written and run by the verifier lane afterwards, so
no browser result is claimed here.

| File | Before | After |
|---|---|---|
| `AtsAccessManagerDialog.tsx` | 273 lines | 76 |
| `RevenueForecastAccessManagerDialog.tsx` | 296 lines | 91 |
| `AiSpendingAccessManagerPanel.tsx` | 292 lines | 93 |
| `components/access/single-scope-access.ts` (new, shared by the three) | n/a | 150 |

The three old dialogs held 861 lines of near-identical list, search and grant markup. The three
adapters plus the one shared helper are 410. The shared component gained one optional field
(`inlineSubject`), and Ad Spend is unchanged.

What changed for the person using it:

- The same layout as Ad Spend: a "People with access" list with a filter, an "Add person" picker
  that already excludes people who have access, and an actions menu with "Remove access" behind a
  confirmation. Closing with an ungranted draft asks "Discard unsaved changes?".
- A grant or revoke keeps the row pending until the list has refetched. Any failure also refetches,
  so a revoke of a grant that no longer exists (a 500 on ATS and AI Spending) ends with the person
  gone from the list instead of a stale row.
- A "already granted" 409 shows the shared "Someone else changed ... Review it and save again."
  notice.
- The picker's eligibility is unchanged: ATS employee and associate; Revenue Forecast employee and
  associate in Marketing or Finance (still super-admin only); AI Spending employee and associate
  with status active. The server rules are untouched. Revenue Forecast's department rule is one
  function (`lib/revenue-forecast-access.ts`) used by both the route and the picker, which reads
  every page of the directory so nobody eligible is cut off.

Tests added in `tests/components/access/single-scope-access.test.ts`: 13 unit tests of the mapping,
the grant, revoke and 409 paths, the "rethrow other errors" path, the single-scope row rules and the
subject wording. The browser spec (`e2e/access-manager-single-scope.spec.ts`) is the verifier's.

## Open items

- **Audit-action reservation (system-wide, deferred).** The summary row's `action` is
  `set_marketing_access_grants`, but nothing reserves that name. The actor-pinned `audit_logs`
  insert policy (`20261209000004`) forces `performed_by = auth.uid()` and a recent timestamp, and
  its header names the residual risk: a signed-in user can still write a self-attributed row with a
  free-form `action`, `table_name` and `metadata`. The row is attributable, not forgeable as
  someone else, but a reader filtering the audit log by this action cannot be sure every such row
  came from the function. Reserving action names would need per-writer allowlists across every
  audit writer, so it is out of scope for this PR.
- **Revenue Forecast 403s on the Ad Spend page.** Requests to Revenue Forecast access endpoints
  return 403 on the Ad Spend page for users who are not super admins. They were observed while
  running the browser specs, existed before this PR and were left alone. The plan and tracker do
  not describe them, so the detail here is as reported by the implementer lane.
- **Release.** After merge: the local gates, then `supabase db push --linked --dry-run` listing
  only this migration, then the push. Never `pnpm db:migrate` for local work.
- **PR3, PR4.** PR3 adds a second migration with two RPCs that copy this pattern (token, lock,
  and the same trigger idea for UHP and CRM, where the tables already have unique indexes). CRM's
  server-side Marketing-department rule belongs there, with RLS tests: denied on add for a
  non-Marketing employee, allowed on remove. PA Tasks needs a plan addendum first, because a
  manager can also grant.
- **Case-study excerpts.** Pinned to PR1's merge commit (`389a0255`) with
  `node scripts/case-studies/check.mjs docs/case-studies/2026-12-15-unified-access-manager --pin 389a0255`.
  The earlier pins named branch commits that are not in main's history. One "before" snippet (the
  round-1 offset paging) is no longer in the file, so it is marked illustrative.
- **A stale pointer in the migration's header.** Its comment says the token is also computed in
  `.../access-grants/people.ts`; the file is `_people.ts`. A comment-only fix for the implementer
  lane, since this study changes no source or migration.

## PR3: UHP and CRM

Status as of 2026-12-16: implemented on `feat/access-manager-uhp-crm` and applied to the **local**
database only. Reviews, the verifier's browser specs and the production migration are still to come.

| | Before | After |
|---|---|---|
| UHP access | Three dialogs, one per module page, each granting one module per click; revoke was optimistic | One dialog with all three modules; a save sets the person's whole set in one transaction; server-confirmed |
| CRM access | Three per-tracker dialogs; the buttons showed for grant holders, whose request was refused | One "Manage CRM access" dialog on every tab, admins only |
| CRM department rule | In the picker only | Enforced by `set_crm_access_grants` and the CRM `POST` when access is added (422); removal always works |
| Concurrent edits | Last writer wins (UHP had no 409 at all) | Version token and per-person lock; the second save returns 409 and writes nothing |
| Direct writers | Unsynchronised | A `BEFORE` row trigger on both tables takes the same per-person lock |
| Audit for a save | One row per grant or revoke from the route, through the service role | One summary row by the real admin, scope keys only, only when something changed |

Tests added in PR3, all run on 2026-12-16:

| Layer | File | Count | Result |
|---|---|---|---|
| RLS | `tests/rls/uhp-crm-access-grants-set.rls.test.ts` | 41 | 41 passed after the migration; 41 of 41 failed before it |
| RLS, mixed-writer race | the two "direct revoke racing an RPC save" cases | 2 | fail with the two new triggers disabled (both writers succeed and the revoked grant comes back); pass with them on |
| Route | `tests/api/uhp-crm-access-grants-route.test.ts` | 89 | passed |
| People view and token | `tests/api/scope-access-people.test.ts` | 6 | passed |

The non-Marketing cases are in the RLS suite: an employee outside Marketing, or with no department,
is refused on add (`ineligible_user`, nothing written, no audit row), and an admin can still remove
that person's existing tracker or save it unchanged.

### PR3 review round 1

The security review blocked the first PR3 commit on three points, all fixed in one round:

| Finding | Fix | Evidence |
|---|---|---|
| B1: an admin could bypass the CRM Marketing rule by writing the table directly | A `BEFORE INSERT OR UPDATE` trigger enforces eligibility for every writer | RLS cases for a direct admin insert, a service-role insert and an unknown account; soft-deletes and deletes of legacy grants still work |
| B2: a department transfer could commit between the check and the insert | The trigger reads the person under `FOR SHARE` row locks | Two race tests (transfer during a grant, grant during a transfer), both red with the locks removed |
| B3: two copies of the department rule | One SQL function; the owner then chose a substring match (2026-12-16) | Function cases for accepted and rejected names |

After the round: RLS 70 tests (from 41), route 103 (from 89), people view 9 (from 6).

### PR3 review round 2

| Finding | Fix | Evidence |
|---|---|---|
| Blocker: an anonymous caller could learn whether an account exists and is eligible (`UA404`/`UA422` from a `BEFORE` trigger) | Both triggers refuse untrusted writers with `42501` before any lock or read; anon loses write and `TRUNCATE` privileges | Identical errors for a real account and a random id (anon over PostgREST, and trigger-level probes); the round-1 function answered `UA422` |
| B2: a new internship or employee row could commit between the check and the grant | Eligibility is decided only from locking reads of the base tables; `FOR UPDATE` on the account and employee rows blocks new HR rows that reference them | Two internship race tests, red on the round-1 function |
| B1 hardening | Only a revoke may update a grant row | Six refused updates, one allowed revoke |
| Blocker: a grant holder past the 500 cap could not be revoked | No cap on holders; a safety bound throws instead | 601 holders, the last one present with a valid version |

After the round: RLS 83 tests (from 70), route 112 (from 103), people view 9 (three cap tests replaced).

