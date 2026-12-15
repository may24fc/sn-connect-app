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
| PR2 (ATS, Revenue Forecast, AI Spending), PR3 (UHP and CRM), PR4 (PA Tasks) | Not started; each begins after PR1 merges |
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
- **PR2, PR3, PR4.** PR3 adds a second migration with two RPCs that copy this pattern (token, lock,
  and the same trigger idea for UHP and CRM, where the tables already have unique indexes). CRM's
  server-side Marketing-department rule belongs there, with RLS tests: denied on add for a
  non-Marketing employee, allowed on remove. PA Tasks needs a plan addendum first, because a
  manager can also grant.
- **Case-study excerpts.** After the PR merges, pin the excerpts to the merge commit with
  `node scripts/case-studies/check.mjs docs/case-studies/2026-12-15-unified-access-manager --pin <sha>`.
- **A stale pointer in the migration's header.** Its comment says the token is also computed in
  `.../access-grants/people.ts`; the file is `_people.ts`. A comment-only fix for the implementer
  lane, since this study changes no source or migration.
