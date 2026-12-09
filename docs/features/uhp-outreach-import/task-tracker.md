# UHP Outreach Import Task Tracker

## Current Status

Planned. The product owner answered all ten open questions on 2026-12-09, and the plan has been revised to match. PR1 (backend import API) shipped to production on 2026-12-09 (PR #34). PR0 (block writes by read-only workspace users) shipped 2026-12-09 (PR #36). PR2 (screenshot import UI) shipped 2026-12-09 (PR #38). PR3 (CSV import; XLSX dropped by user decision) is in review and release on `feat/uhp-outreach-import-pr3`.

- Implementation plan: [plan.md](plan.md). The decisions are in §0.1 and the phases in §7.
- Related: the Outreach Tracker Email column task is tracked in [../ultimate-health-project/task-tracker.md](../ultimate-health-project/task-tracker.md), not here.

## Tasks

### Done
- [x] Read-only research and implementation plan - 2026-12-09; docs/features/uhp-outreach-import/plan.md; validation: n/a (docs only)
- [x] Record the product owner's answers and revise the plan - 2026-12-09; docs/features/uhp-outreach-import/plan.md, docs/features/uhp-outreach-import/task-tracker.md; validation: n/a (docs only)
- [x] PR1: migration (`import_batch_id`, `import_source`, `import_row_key`), `apps/web/src/lib/uhp-import.ts` helpers, and the check, commit (create / update / skip) and undo routes, plus regenerated types - shipped 2026-12-09 (PR #34, squash `f4aa0d97`, pinned to head `bc0acd90`); built on branch `feat/uhp-outreach-import-pr1` with the agent team; contract in plan.md §11. `24FC` in the source dropdown moved to PR2 because it changes UI
  - Validation 2026-12-09 on `1c87629b` (code `ede52419`), all against local Supabase:
    - unit and mocked API: `pnpm exec vitest run tests/lib/uhp-import.test.ts tests/lib/uhp-duplicates.test.ts tests/api/uhp-client-import-route.test.ts`, 75 passed, 0 failed, 0 skipped
    - rls: `pnpm test:rls`, 32 passed, 0 failed, 0 skipped (`tests/rls/uhp-clients.rls.test.ts` is 12 of them)
    - real-stack: `pnpm test:e2e:integration e2e/integration/uhp-contact-import.spec.ts`, 2 passed, 0 failed, 0 skipped (the first attempt timed out on a cold compile; the warm rerun passed)
    - web typecheck passed
    - Denied roles: no `client_tracker` grant gets 403, a read-only `workspace_user` gets 403 on all three routes, and the seeded employee gets 403 in real-stack. RLS denies an ungranted employee and anon.
    - Migration `20261209000001` applied locally only.
    - Biome: complexity warnings only on the commit and undo handlers and the test fake. CRLF-only format differences are normalized by git.
    - Not run: the full integration suite, and any production command. No latency claim, since no existing path changed.
    - Round 1 review on `7df191b4`: code-reviewer found 3 Blockers (import provenance writable by users, an undo race, the 1,000-row cap on the duplicate lookup) and 2 Should-fix; security-reviewer found no Blockers, 2 Should-fix and 1 Nit. Fixes are recorded in plan.md §11.9: migration `20261209000002` adds a provenance trigger and a locking undo function callable only by the service role, the duplicate lookup is paged, inserts run before fills with `update_failed`, reusing another user's batch gets a 409, and undo writes an audit entry per attachment.
    - Round 1 fixes (`51009935` code, `2eb43e1c` tests), local Supabase:
      - unit and mocked API: vitest, 94 passed, 0 failed, 0 skipped
      - rls: `pnpm test:rls`, 46 passed, 0 failed, 0 skipped. It denies direct provenance writes and RPC execution to `authenticated` and `anon`, and runs the real undo function scenarios.
      - real-stack: `pnpm test:e2e:integration e2e/integration/uhp-contact-import.spec.ts`, 3 passed, 0 failed, 0 skipped. Undo keeps a client that has another user's attachment.
    - Round 2 review on `bdac03da`: security-reviewer found no Blockers and confirmed every round-1 item fixed. code-reviewer confirmed the round-1 fixes but found 1 new Blocker: a note, activity or attachment insert that waits on undo's lock still succeeds on the archived client. It also found 1 Should-fix: two users submitting a fresh batch at the same moment. Merged `origin/main` at `b832aa6e`. The fix is in plan.md §11.10.
    - Round-2 fix (`8075954e` code, `c36cd6a8` test), local Supabase:
      - Migration `20261209000003` adds `BEFORE INSERT` triggers that require a live client under a `FOR SHARE` lock, and replaces the undo function to lock in `ORDER BY id`.
      - two-session SQL: `tests/sql/uhp-child-row-race.sql`, 6 of 6 passed (activities, attachments and notes, in both lock orders)
      - unit and mocked API: vitest, 94 passed, 0 failed, 0 skipped
      - rls: `pnpm test:rls`, 46 passed, 0 failed, 0 skipped
      - real-stack: `pnpm test:e2e:integration e2e/integration/uhp-contact-import.spec.ts`, 3 passed, 0 failed, 0 skipped
    - Confirmation pass on `be66dc9f` (fix delta `b832aa6e..be66dc9f`), a third review pass authorized under the parent's "fix it" instruction: code-reviewer and security-reviewer both found **no Blockers**. The review gate passed.
    - Follow-ups for the PR description (not blocking):
      - code-review round 2 Should-fix: two users submitting a fresh `batchId` at the same moment can produce a batch with mixed owners. Batch ids are random and unseen before the first commit.
      - code-review confirmation Should-fix: `tests/sql/uhp-child-row-race.sql` cleans up by the `sql-race-%` name pattern instead of tracking the ids it created.
      - security confirmation Nit: the child-row trigger covers INSERT only. A direct `UPDATE` of `client_id` onto an archived client is possible, but the same user could already un-archive the client.
      - security round 2 Nit (pre-existing): `uhp_client_attachments` provenance can be rewritten directly through PostgREST. A protection trigger like the one on `uhp_clients` is the fix.
  - Production release, 2026-12-09, run from the parent session:
    - The linked dry run listed only `20261209000001`, `000002` and `000003`. Those migrations were applied to production before the merge, and the linked migration list shows them in both columns.
    - Portal deployment `dpl_2GbnfY92C9UpoakfVNtncWX4nFR6` is LIVE.
    - Production probe: an unauthenticated GET to `/api/uhp/clients/import`, `/import/check` and `/import/<uuid>` returns 405, so the routes are deployed.
    - GitGuardian flagged the published local-stack default login in `tests/sql/uhp-child-row-race.sql`; the user accepted it as a false positive. Gate evidence is in the PR #34 comment.
    - Evidence level: deployed, with the routes probed in production. The import flow itself is verified locally only, because there is no UI yet (PR2).

- [x] PR0: block read-only `workspace_user` grants from creating or editing UHP clients, activities, notes and attachments (8 write handlers return 403 through `canWriteUhp`), and hide or disable the write controls in the tracker and detail dialog - shipped 2026-12-09 (PR #36, squash `53d12530`, pinned to head `04f244fd`); approved by the user 2026-12-09, built on branch `fix/uhp-read-only-writes` from `origin/main`; merged `origin/main` at `e1c41dce` (PR1 and ui:guard #35), and the duplicate `canWriteUhp` resolved itself. Real workspace JWTs were already blocked by middleware ("This workspace is read-only"), so this adds a second layer of defense. Also covers the follow-up: `tests/sql/uhp-child-row-race.sql` reads the password from `PGPASSWORD` and limits cleanup to the clients it created
  - Validation before the merge (implementer `5540aa84`, verifier `13021998`), local:
    - vitest `tests/api/uhp-*`: 101 passed, 0 failed, 0 skipped
    - real-stack `e2e/integration/uhp-read-only-writes.spec.ts`: 9 passed, 0 failed, 0 skipped (read-only, write-level and admin users, at 1440x900 and 390x844, with inspected screenshots and no console errors)
    - `pnpm test:rls`: 20 passed
    - `pnpm ui:guard` passed after the merge
  - After the merge (`e1c41dce`; implementer standards check needed no changes; verifier `a650b644`), local:
    - vitest `tests/api/uhp-*` and `tests/lib/uhp-*`: 222 passed, 0 failed, 0 skipped
    - `pnpm test:rls`: 46 passed
    - real-stack `uhp-read-only-writes.spec.ts`: 9 passed
    - real-stack `uhp-contact-import.spec.ts` (PR1): 3 passed when run alone; the first run timed out at login on a cold compile, which also caused 2 skips
    - race SQL with `PGPASSWORD`: 6 of 6 passed
    - web typecheck and `pnpm ui:guard` passed
    - Every touched control uses its standard primitive's `disabled` state. The legacy `Input type="file"` pickers were only wrapped in a `canWrite` check and not refactored
  - Review round 1 on `65437c19`:
    - security-reviewer found no Blockers. Two optional Nits: the `canWrite` prop defaults to `true` (the server still enforces), and the race-script password appeared on the command line.
    - code-reviewer found that the UI matches the standards table. Its Blocker was the missing CHANGELOG entry, which the releaser adds before the PR opens. It also raised 2 Should-fix: the race-script `PGPASSWORD` expansion, and real-stack coverage of 5 of the 8 handlers.
  - Round 1 fixes (`8fa29e50`, tests only):
    - The race script reads `PGPASSWORD` with `\getenv` and backslash-escapes it for libpq: 6 of 6 passed.
    - Real-stack `uhp-read-only-writes.spec.ts` covers all 8 handlers: 9 passed, 0 skipped.
  - Review round 2 on `6eaa4d95`: code-reviewer found **no Blockers** and confirmed both fixes. Security review needed no round 2, since round 1 had no Blockers and the delta is tests only. **The review gate passed.**
  - Follow-ups for the PR description:
    - code-review round 2 Should-fix: the spec teardown doesn't remove Storage objects if an upload unexpectedly succeeds
    - security Nits: `canWrite` defaults to `true`; the race-script password appears on the command line (now fixed by `\getenv`)
    - out-of-scope gaps for read-only users: `send-telegram` and `volume-points` writes
  - CI fix (`04f244fd`): the read-only denial unit tests timed out in CI on multipart parsing; they now use a prebuilt form (55 of 55, about 2.6 s). CI on `04f244fd` was green except GitGuardian.
  - Production release, 2026-12-09, run from the parent session:
    - GitGuardian: reviewed as non-secrets (`e1c41dce` carries PR1's local default, `a650b644` is a placeholder); the note is on #36
    - merged with `--match-head-commit`; portal deployment `dpl_Dy41gfeEFyQGaWKfgvVqoNuAy1Gq` is LIVE
    - unauthenticated probes: `GET /api/uhp/clients` returns 401, and `/uhp/clients` returns 307 to login
    - Evidence level: the read-only 403 behaviour is deployed and verified locally (real-stack 9 of 9). The production check with a real read-only user is left to the user.

- [x] PR2: screenshot import UI (`UhpContactImportDialog`, review grid, defaults bar, duplicate actions, confirm, attaching screenshots, undo panel, `24FC` source default) - shipped 2026-12-09 (PR #38, squash `96a78788`, pinned to head `a21b0440`); started 2026-12-09 on branch `feat/uhp-outreach-import-pr2` from `origin/main` `53d12530`; contract in plan.md §12
  - Built on the branch: `edb0b953`, `7fd6ea62`, `851aca87`, `f0c4a3c3`, `72fa2cc1`, `0b51ea08`, `5d41b903` and `f3c0a5ac` (app code); `893ecefa`, `dae60c36` and `e2fe92aa` (specs); `origin/main` merged at `b15208bf` (#37). Changed paths:
    - `apps/web/src/components/uhp/UhpContactImportDialog.tsx` and `components/uhp/import/*`
    - `apps/web/src/lib/uhp-import-client.ts`
    - `UhpClientTrackerPage.tsx` and `UhpClientDetailDialog.tsx` (an optional `onCloseAutoFocus` prop)
    - `apps/web/src/lib/uhp.ts` (`24FC` default)
    - `packages/ui/src/primitives/file-drop-zone.tsx` (an optional `onFilesRejected` callback; existing callers behave as before)
    - `docs/apps/web/architecture/optimistic-ui.md` (import commit and undo are server-confirmed) and `CHANGELOG.md`
  - Validation on `f3c0a5ac`:
    - **Unit tests:** 66 passed (`tests/lib/uhp-import-client`, `uhp-client-source`, `uhp-import`). `pnpm ui:guard`, typecheck, Biome and `pnpm e2e:hygiene` pass.
    - **Playwright, real local login, port 3021, local Supabase:**
      - ui-mocked `e2e/uhp-import-ui.spec.ts`: 23 passed. Import APIs are stubbed and login is real.
      - real-stack `e2e/integration/uhp-import-ui.spec.ts`: 4 passed, no stubs. Read-only versus write workspace users, at 1440x900 and 390x844.
      - Regression: PR1 `uhp-contact-import` 3 passed, PR0 `uhp-read-only-writes` 9 passed.
    - **Manual audit at 1440 and 390:** 93 of 97 checks passed, and the 4 failures were 2 issues seen at both widths, since fixed. A script that stubs only `extract-contact` drove the real check, commit and undo through the UI: 1 created, 1 updated, 1 skipped, and undo returned `{deleted:1, kept:0}`. Console and network were clean, focus was trapped, and nothing was written to local or session storage.
  - Reviews:
    - **Security:** round 1 on `f0c4a3c3` found no Blockers, and a narrow pass on `f0c4a3c3..0b51ea08` found none either.
    - **Code review (Codex):** round 1 found 3 Blockers: Confirm and Undo racing, a stale "Add as new" confirmation surviving edits, and a re-check redirecting the update target. Round 2 left Blocker 3 partly fixed. Narrow round 3 found an edit bypass of Blocker 3. Narrow round 4 on `0b51ea08..f3c0a5ac` found no Blockers. Rounds 3 and 4 were narrow re-checks of a Blocker fix, as the user's rule allows.
  - Changes after review, browser-verified but not code-reviewed (the narrow-round rule covers only Blocker fixes): UI-only display fixes from the verifier's final pass.
    - **`988f3eaf`:** at 390px, after Confirm, the result panel scrolls into view and its heading takes focus. Held rows are left out of the footer counts and shown as "N contacts need a decision". The reason for a held row now sits in the row's card.
    - **`bdba1f90`:** only the dialog body scrolls, so the dialog frame no longer shifts.
    - **Verified on `bdba1f90`:** ui-mocked spec 27 passed, real-stack 4 passed, `e2e:hygiene` passed. At 390px the dialog frame's `scrollTop` stays 0, the title is visible, there is no gap under the footer, and the result heading is in view with focus. Specs committed in `f78771a7` and `5bb4ecb7`.
  - Test layering: the real-stack spec has no stubs, because `pnpm e2e:hygiene` bans them, so the screenshot extractor stub lives in the ui-mocked spec. Users the specs create get a random password each run, so no credential literal is committed.
  - Production release, 2026-12-09, run from the parent session:
    - PR #38 opened at 07:44:01Z and merged at 07:51:30Z. CI ran from 07:44:06 to 07:47:14Z, all green except GitGuardian.
    - GitGuardian flagged the per-run `randomUUID` password in `e2fe92aa`; the parent reviewed it as a false positive. The parent also reviewed the post-review UI-only commits `988f3eaf` and `bdba1f90` and left notes on #38.
    - Portal deployment `dpl_GQ5B7HwvkaHgziyjaudQjB5voL7A` is LIVE.
    - Unauthenticated probes: `/uhp/clients` returns 307 to login, and `/api/uhp/clients/import` returns 405 to GET.
    - No migration and no production database step. The merge and verify-production ran from the parent session.

### In Progress
- [ ] PR3: CSV import through `POST /api/uhp/clients/import/parse-sheet` (column mapping without AI), a Spreadsheet (CSV) tab in the import dialog, and PR2 follow-ups 1-3 - started 2026-12-09 on branch `feat/uhp-outreach-import-pr3` from `origin/main` `96a78788`; contract in plan.md §13. **XLSX was dropped by user decision on 2026-12-09** (plan.md §13.8): after two review rounds, the hardened XLSX reader still had Blockers, so PR3 ships CSV only and no XLSX follow-up is planned.
  - **Commits:**
    - app code: `ec482f40`, `e077cdaa`, `15169119`, `4f38fd3f` (XLSX removed), `fb15824f` (post-review fixes)
    - tests: `52e22817`, `bc566ec4`, `4bb404e1`, `95a63383`
  - **Changed paths:**
    - `apps/web/src/app/api/uhp/clients/import/parse-sheet/route.ts` (new)
    - `apps/web/src/lib/uhp-import-sheet.server.ts` (new, a bounded incremental CSV reader)
    - `apps/web/src/lib/uhp-import.ts` and `uhp-import-client.ts`
    - `UhpContactImportDialog.tsx` and `components/uhp/import/*`, including the new `UhpImportSheetPanel.tsx`, `useUhpImportSheet.ts` and `useClientDetailFocus.tsx`
    - `UhpClientTrackerPage.tsx` (only the newest list or metrics response applies)
    - `lib/uhp-screenshots.ts` (empty screenshots are refused in the browser)
    - `docs/apps/web/api/README.md` (Bulk imports row)
  - **Route behavior:**
    - order: `client_tracker` access, then `canWriteUhp`, then the `bulkImports` rate limit (shared, so one CSV import uses two tokens)
    - the raw multipart must hold one entry before any Storage read
    - CSV only (extension, MIME and content: not a zip, fatal UTF-8), 1 byte to 5 MB
    - an incremental parse that stops at the 51st contact; control and bidi characters are cleaned
    - logs carry `error.name` only
  - **Validation**, final on `95a63383` (app code `fb15824f`), local Supabase, real local login:
    - unit + route: `tests/lib/uhp-import-sheet.test.ts`, `tests/api/uhp-client-import-parse-sheet-route.test.ts`; 77 passed, 0 failed, 0 skipped
    - ui-mocked `e2e/uhp-import-ui.spec.ts` (61 tests):
      - The final full run had 55 passed and 6 failed. All 6 failures were test-side: multi-element `test.use` arrays crashed the page guard.
      - After that fix, the 13 affected tests passed.
      - An earlier run was cut short by an unrelated 500 from `/api/hub-usage/heartbeat`.
    - real-stack, against local Supabase (`uhp-import-ui`, PR1 `uhp-contact-import`, PR0 `uhp-read-only-writes`): 15 passed, 1 failed on a cold `/login`, which then passed warm (3/3)
    - `pnpm e2e:hygiene`, web typecheck and `pnpm ui:guard` pass
    - **Manual audit at 1440x900 and 390x844:**
      - Every CSV state passed: idle, reading, parsed with ignored columns, wrong type, too large, over 50, no name column, 429, 500, conflicts, saved, undone.
      - No overflow. Focus stays in the dialog and returns on close. Nothing is written to web storage.
      - The tabs unlock after every rejection or failure. Saved rows carry `import_source = 'spreadsheet'`. The screenshot flow still works end to end.
      - Inspected by eye: the desktop idle, reading, 429, 500, parsed, conflicts, saved and undone screenshots, and the mobile parsed, conflicts, 429 and undone ones. The other states were checked by the script only.
      - The over-50, no-name-column, 429 and 500 states used stubs, because the local 20-per-hour `bulkImports` budget was used up.
  - **Reviews:**
    - **Security design check** (Opus, before any code): 2 Blockers in the design, folded into §13.6.
    - **Round 1** on `52e22817` (Codex code and Codex security): the same 4 Blockers in both, all differences between the preflight and how `exceljs` reads files. The fix replaced `exceljs` with a single bounded reader (§13.7).
    - **Round 2** on `bc566ec4` (Codex): every round-1 Blocker closed. It found 3 Blockers in the custom XLSX reader. It also found 1 pre-existing staging Blocker, in `resolveStagedFormData` path canonicalization, which the parent is handling as a separate hotfix. The reader Blockers went to the user, who dropped XLSX.
    - **Narrow re-check** of `bc566ec4..4bb404e1`, run on Opus after Codex ran out of credits: **no Blockers** in either lane. Security had 1 Nit; code review had 2 Should-fixes and 3 Nits.
    - **The review gate passed.**
  - **Changed after review, browser-verified but not code-reviewed:** `fb15824f`, client only:
    - empty screenshots are refused in the browser, and every server or network extraction failure can be retried again
    - staging's own error text is shown
    - a refresh replaced by a newer one is not reported as failed
  - **Follow-ups for the PR description:**
    - The bidi cleaner skips U+200E, U+200F and U+061C (security Nit).
    - The result panel still says "Import saved" after Undo (PR2 behavior).
    - If the metrics period changes during an import refresh, the dialog can briefly say "could not be refreshed".
    - e2e console-error identification: one unidentified console error was allowed in the error-state tests.

- [ ] PR4: daily cron that deletes **only UHP's** abandoned `upload-staging` objects older than 24 hours. New UHP screenshot uploads are staged under a `<user id>/uhp/` marker; other features' staged files are never touched. No migration. Started 2026-12-09 on branch `feat/uhp-staging-sweep-pr4` from `origin/main` `96a78788`; approved by the user 2026-12-09; contract in plan.md §14
  - Validation (verifier, code SHA `0e54ad22`): `pnpm exec vitest run tests/lib/uhp-staging-sweep.test.ts tests/api/uhp-staging-sweep-route.test.ts tests/api/uploads-staging-route.test.ts tests/lib/upload-staging.test.ts` passed, 4 files and 81 tests, 0 failed, 0 skipped.
  - Validation (verifier, `rls` layer, local Supabase at 127.0.0.1): `pnpm test:rls` passed, 7 files and 49 tests, 0 skipped, including `tests/rls/uhp-staging-sweep.rls.test.ts`. With `now` +25 h the UHP object is deleted and the unscoped object remains; with the real `now` nothing is deleted.
  - Validation (verifier): the new test files pass `biome check`. No source defects found. Round-1 fix tests cover resume across capped runs, the per-folder cap, deadline during pagination, hung list/remove/audit calls, the cursor read, and a local-stack test whose root listing is scoped to the test's own uid (absence asserted by listing `<uid>/uhp`). Round-2 tests add the storage cursor (invalid, missing, hung, never read from `audit_logs`), the `maxPagesPerFolder` cap, a slow folder that doesn't pin the cursor, `indeterminate` vs `failed` removes, and a local-stack test that an ordinary authenticated user can't write `_uhp-sweep/cursor.json`.
  - Reviews (Codex for both; clean worktrees pinned to each candidate):
    - Round 1 on `b7aa45ee`: security found no Blockers and 2 Should-fix (deadline per page, fairness). Code review found 2 Blockers (capped runs starving later folders, the deadline not bounding paging or in-flight calls) and 2 Should-fix (scope binding, declined in plan.md §14.6; local-stack test isolation). Fixes in `d54c5158` and `c88d2d80`.
    - Round 2 on `c88d2d80`: both reviewers found the resume cursor forgeable, because it was read from `audit_logs` and any signed-in user can insert there. Code review also found that a slow folder could pin the cursor. Fixes in `0e54ad22` and `1ce16b24` (plan.md §14.7): the cursor moved to service-role-only Storage, with a per-folder budget and `indeterminate` removes.
    - Narrow re-check of the Blocker-fix delta `c88d2d80..1ce16b24`: both reviewers confirmed the fixes, with **no new Blockers**. **The review gate passed.**
  - Follow-ups for the PR description:
    - declined: binding `scope: 'uhp'` to UHP destinations (a caller can only mark its own staged file);
    - code-review round 2 Should-fix: a timed-out remove isn't cancelled server-side, so it is reported as `indeterminate`;
    - pre-existing: `audit_logs_insert_policy` lets any authenticated user insert audit rows;
    - UHP objects staged before PR4 deploys have no marker and are never swept.
  - Production config: no new env var. `CRON_SECRET` is required by `packages/config/src/env.ts` and already used by the live portal crons; the parent confirms it in Vercel at release.

### Deferred
- [ ] PR2 follow-ups, from code review and the verifier (non-blocking): resume condition, the user prioritises them. The first three are being folded into PR3 (plan.md §13.4); the last two stay deferred: the existence endpoint is screenshot-only and adds an API, and the spec password defaults are test infrastructure outside this feature.
  - After a lost commit response, a retry that returns only `unchanged` should refresh the tracker and use a heading that admits it can't be sure.
  - When a re-check removes the Open existing button while client details are open, focus needs a fallback when details close.
  - The desktop review grid should have table semantics for screen readers.
  - Checking whether an already-imported client still exists loads the full client detail (with signed URLs); add a light existence endpoint.
  - Older specs, `e2e/fixtures/index.ts` and `e2e/integration/global-setup.ts` still have the `?? 'password'` default.
- [ ] Process follow-ups from the 2026-12-09 retro (`docs/agents/retros.md`): the parent owns a pre-push credential-literal check, and real-stack runs should warm `/login` before the first test. Resume condition: after PR2 ships.
- [ ] Follow-ups from PR1 review (non-blocking): a concurrent fresh-`batchId` claim by two users; an UPDATE of `client_id` onto an archived client getting past the INSERT-only trigger; `uhp_client_attachments` provenance being writable through PostgREST (pre-existing) - recorded in the PR #34 description; resume condition: user prioritises hardening
- [ ] `volume-points` write routes also lack `canWriteUhp`. This predates PR0, isn't client data, and middleware blocks real workspace sessions; found by the PR0 security review. Resume condition: user approves extending the read-only block
- [ ] Read-only users can still see the Send Telegram report button, and `/api/uhp/clients/send-telegram` has no `canWriteUhp` check. Middleware blocks real workspace sessions. Found by the PR0 verifier, outside PR0's approved scope; resume condition: user approves extending the read-only block to outbound sends
- [ ] Later: background extraction and staging table, indexed `phone_key`, batched attachment endpoint - not needed at 20-50 contacts a day (plan.md §7); resume condition: batches regularly exceed 50 files, extraction times out, `uhp_clients` exceeds about 10k rows, or `uploads` returns 429

### Skipped
- [ ] Multi-contact and handle/profile-URL extraction - the product owner wants only name, phone and email, one contact per screenshot (plan.md §0.1, decision 1); reconsider when screenshots of lists with many contacts need importing
- [ ] PDF/DOCX import - the product owner uses CSV/XLSX only (plan.md §0.1, decision 2); reconsider when PDF or DOCX sources are requested

### Blocked

## Session History
- 2026-12-09: Read-only research on the request to import outreach contacts from screenshots and documents. Found the existing single-screenshot path, which uses OpenAI `gpt-4o-mini` vision, upload staging that deletes files after reading, and name/email/phone duplicate matching. The Anthropic SDK is not used in `apps/web`. Recommended per-file synchronous extraction with the review state kept in browser memory (no server-side staging table), plus one append-only migration for `import_batch_id`/`import_source`. Wrote [plan.md](plan.md). No code, migrations or tests were changed; validation n/a (docs only). Remaining: product-owner answers to the open questions, then PR0-PR5. Risks: model accuracy on dense list screenshots; outreach metrics inflated by imported rows; read-only workspace users can create clients through the existing `POST /api/uhp/clients` (pre-existing); orphaned staged uploads are never deleted (pre-existing).
- 2026-12-09 (product-owner answers): Recorded the decisions:
  - Extract only name, phone and email, one contact per social-profile or chat-header screenshot.
  - Spreadsheets are CSV/XLSX.
  - Imported rows default to Prospect, no client type, no lead owner, source `24FC`, outreach on.
  - Existing contacts are skipped or updated.
  - Screenshots are kept on the client.
  - Bulk OpenAI processing is approved with no consent step.
  - Access follows the existing Manage access model.
  - 20 files or 50 rows per batch; 24-hour undo.

  Revised the plan:
  - Screenshots reuse the existing `extract-contact` and attachment routes, so no new AI code is needed.
  - Spreadsheets use the existing `parseCsv` and `exceljs` helpers.
  - Updates fill blank phone and email fields only.
  - Name-only matches also offer Add as new.
  - Updated rows get no outreach activity.
  - Undo removes created rows and their screenshots, but doesn't reverse updates.
  - Phases renumbered to PR0-PR4.

  Validation n/a (docs only). Risks: default-on outreach adds imported new rows to today's metrics and digest; read-only workspace users can still write through Add client and import until PR0; the `uploads` and shared extraction budgets are near capacity at 50 screenshots in one hour.
- 2026-12-09 (PR1 shipped, PR0 started): PR1 passed two review rounds plus a narrow, user-approved confirmation pass on the round-2 Blocker fix (no Blockers remained). The parent session applied the three migrations to production after a clean linked dry run, then merged #34 and probed the routes. PR0 is branched from `origin/main` with the identical `canWriteUhp` helper; implementation and real-stack and browser verification passed before merging main in. Remaining: PR0 standards check against the new UI table, re-runs, review, release; then PR2. Risks: the Send Telegram button for read-only users (deferred); the PR1 hardening follow-ups.
- 2026-12-09 (PR0 shipped, PR2 started): PR0 shipped after code review rounds 1 and 2 and security round 1, all with no Blockers left, plus a CI test-infrastructure fix. The parent session ran the merge and the probes. PR2 started from `origin/main` `53d12530` with the UI contract in plan.md §12 (lazy-loaded dialog, server-confirmed commit, undo in a result panel because toasts have no actions). Risks: the default-on outreach counting for imported rows (decision 4); model accuracy on screenshots.
- 2026-12-09 (PR2 reviews and verification done): the code review needed 2 rounds plus 2 narrow passes on Blocker 3. Every fix reached the reviewers as a pinned commit in a separate clean worktree, because the shared one stopped round 1 when the verifier left it dirty. The verifier's final pass found a 390px result-panel visibility bug and two small label issues, fixed after review (see the PR). PR0 and PR1 retro entries were added to `docs/agents/retros.md` after #37 merged. Remaining: the releaser opens the PR, and the parent runs the merge and the production check.
- 2026-12-09 (PR2 shipped): the four PR2 agents (plus the releaser) were archived. The retro is in `docs/agents/retros.md`.
- 2026-12-09 (PR3 started): a new lead took over PR3 in `feat/uhp-outreach-import-pr3` from `origin/main` `96a78788`. The contract is plan.md §13: a server-only parser with a zip-bomb and XML-entity preflight before `exceljs`, no new dependency, source tabs locked per batch, and PR2 follow-ups 1-3 folded in. PR4 runs in parallel in another workspace; whichever PR merges second resolves the tracker conflict.
- 2026-12-09 (PR3 reviews done): round 1 replaced the `exceljs` preflight with a single bounded reader. Round 2 found Blockers in that reader, so the user dropped XLSX and PR3 ships CSV only. A narrow re-check, run on Opus after Codex ran out of credits, found no Blockers. The full browser pass ran once after the review gate. Remaining: release (the releaser), then the merge and production check by the parent. Risks: the pre-existing staging-resolver canonicalization (separate hotfix) and the shared `bulkImports` budget (two tokens per CSV import).
