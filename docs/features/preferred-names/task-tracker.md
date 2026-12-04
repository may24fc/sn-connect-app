# Preferred Names Task Tracker

## Current Status

Implemented locally (2026-12-02). People can set a preferred first name in Settings and admins can set it from the Directory edit dialog. Casual references show "<preferred name> <last name>" (e.g. "LJ Santos"); legal, financial, and HR-record contexts keep the legal name. Migration `20261202000002` is applied to local Supabase and to **production** (2026-12-02, verified with `supabase migration list --linked`).

Design decisions (confirmed by the user):

- Format: preferred name replaces the first name ("LJ Santos"); the middle name is omitted when a preferred name is set.
- Scope: casual references only. Payroll, invoices, expenses, contracts, onboarding forms, offboarding/probation records, HR directory export, audit logs, and documents keep the legal name.
- Editing: self-service in Settings plus admins via the Directory edit dialog.

## Tasks

### Done

- [x] Add `employees.preferred_name` (trimmed, 1-60 chars), a trigger that adds its lowercase form to the Telegram intake `nicknames` aliases, and make `employee_directory.full_name` preferred-aware with a new `legal_full_name` column - 2026-12-02; `supabase/migrations/20261202000002_employee_preferred_name.sql`, `packages/database/src/database.types.ts` (5 hand-added lines; regenerating from the local stack would also pull in unmerged BSB tables); validation: applied to local DB with psql, verified trigger, view, and check constraint in a rolled-back transaction.
- [x] Shared helpers `buildPreferredDisplayName`, `resolvePreferredFirstName`, and preferred-aware `resolveUserDisplayName` - 2026-12-02; `apps/web/src/lib/user-display.ts`; validation: `tests/lib/user-display.test.ts`.
- [x] Self-or-admin `preferred_name` on `PATCH /api/employees/[id]` (other fields stay admin-only), syncing `user_metadata.preferred_full_name` for the signed-in shell name; `GET /api/profile/preferred-name` for the caller's own record - 2026-12-02; `apps/web/src/app/api/employees/[id]/route.ts`, `apps/web/src/app/api/profile/preferred-name/route.ts`, `apps/web/src/lib/auth/user-bootstrap.ts`, `apps/web/src/contexts/AuthContext.tsx`; validation: `tests/api/employee-preferred-name.test.ts`.
- [x] Settings "Preferred name" card (server-confirmed save/clear) and Directory edit dialog field (part of the optimistic employee edit) - 2026-12-02; `apps/web/src/components/settings/PreferredNameCard.tsx`, `apps/web/src/components/settings/SettingsPage.tsx`, `apps/web/src/app/(app)/(admin)/admin/directory/page.tsx`, `apps/web/src/hooks/useEmployees.ts`, `apps/web/src/lib/query-keys.ts`, `docs/apps/web/architecture/optimistic-ui.md`; validation: `e2e/preferred-name.spec.ts`.
- [x] Casual name sweep: tickets, notifications, ATS/PA/revenue access lists, PA tasks, announcement comments, Christmas tree, CRM grants, recognition (incl. Telegram posts), milestones, internships/EOD reports, performance OKR/KPI evidence and evaluators, project documentation, task proofs, UHP grants, report pages, ticket handler picker, super-admin tasks, profile headers, `GET /api/employees` (additive field and search) - 2026-12-02; see `git diff` for the full file list; validation: web typecheck.
- [x] Apply migration `20261202000002` to production - 2026-12-02; user-approved; `pnpm exec supabase db push --linked --include-all` with the unrelated, uncommitted SFO migration `20261126000001` temporarily set aside so only this migration was pushed (dry run listed exactly `20261202000002`); verified with `pnpm exec supabase migration list --linked`.
- [x] Directory search also matches the legal name; HR directory export keeps the legal name (`legal_full_name`) - 2026-12-02; `apps/web/src/app/api/directory/route.ts`, `apps/web/src/app/api/directory/export/route.ts`.

### In Progress

### Deferred

- [ ] Backfill preferred names for known nicknames (e.g. LJ for Lolita) - each person can set it themselves and admins can set it from the Directory. Resume if the user wants a seeded list.
- [ ] Real-session check that the signed-in header updates after save - local Playwright uses client-only mock auth, where `refreshUser` is a no-op. Resume with `playwright.integration.config.ts` (real local stack).

### Skipped

- [ ] Pages that read only `employee_directory.full_name` or `loadDirectoryPeople` - no code change needed; the view handles them.

### Blocked

## Session History

- 2026-12-02: Added preferred names end to end. The local migration was applied directly with psql because the local DB contains unmerged BSB migrations (`20261201000001/2`) that block `supabase migration up`; the history row was recorded manually. Validation: `pnpm --filter @hr-portal/web exec tsc --noEmit -p .` passed; `pnpm exec vitest run tests/lib/user-display.test.ts tests/api/employee-preferred-name.test.ts` passed (12 tests); `pnpm exec playwright test --config playwright.local.config.ts e2e/preferred-name.spec.ts` passed (2 tests: Settings at 1440px and 390px as employee, Directory edit dialog as super admin; screenshots reviewed; no console errors). Pre-existing failure noted: `tests/api/employee-detail-termination-reason.test.ts` fails because it does not mock the admin client used by `getActiveUserRole` (unrelated). Risk: casual surfaces outside the sweep that build names from raw `first_name` still show legal names until they use `buildPreferredDisplayName`.
- 2026-12-02: Production deployment approved. `pnpm build` passed. Migration `20261202000002` applied to production (`tccdupkjmwwxcvpqnpeb`) and verified; the backward-compatible migration was applied before the code push.
