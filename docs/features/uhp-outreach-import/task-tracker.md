# UHP Outreach Import Task Tracker

## Current Status

Planned. The product owner answered all ten open questions on 2026-12-09, and the plan has been revised to match. PR1 (backend) is in progress on `feat/uhp-outreach-import-pr1`; see plan.md §11 for its contract.

- Implementation plan: [plan.md](plan.md). The decisions are in §0.1 and the phases in §7.
- Related: the Outreach Tracker Email column task is tracked in [../ultimate-health-project/task-tracker.md](../ultimate-health-project/task-tracker.md), not here.

## Tasks

### Done
- [x] Read-only research and implementation plan - 2026-12-09; docs/features/uhp-outreach-import/plan.md; validation: n/a (docs only)
- [x] Record the product owner's answers and revise the plan - 2026-12-09; docs/features/uhp-outreach-import/plan.md, docs/features/uhp-outreach-import/task-tracker.md; validation: n/a (docs only)

### In Progress
- [ ] PR1: migration (`import_batch_id`, `import_source`, `import_row_key`), `apps/web/src/lib/uhp-import.ts` helpers, and the check, commit (create / update / skip) and undo routes, plus regenerated types - started 2026-12-09 on branch `feat/uhp-outreach-import-pr1` with the agent team; contract in plan.md §11. `24FC` in the source dropdown moved to PR2 because it changes UI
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

### Deferred
- [ ] PR2: `UhpContactImportDialog` for screenshots (reuses the existing `extract-contact` and attachment routes), review grid, defaults bar, duplicate actions, undo toast, and the optimistic-ui and API README rate-limit doc updates - depends on PR1 and on the uncommitted `UhpClientTrackerPage.tsx` edits being merged (plan.md §2, §7); resume condition: PR1 merged
- [ ] PR3: CSV/XLSX import through a `parse-sheet` route (column mapping with `apps/web/src/lib/finance/csv.ts` and `exceljs`, no AI) - depends on PR1 and PR2 (plan.md §3.2, §7); resume condition: PR2 merged
- [ ] PR4: cron that deletes `upload-staging` objects older than 24 hours - pre-existing retention gap, independent of PR1-PR3 (plan.md §1.6, §7); resume condition: user approves the cron
- [ ] PR0 (optional): block read-only `workspace_user` grants from writing to UHP clients - the product owner chose to follow the existing Manage access model, so this pre-existing gap is out of the import's scope (plan.md §1.10, §3.5); resume condition: owner approves fixing the read-only write gap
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
