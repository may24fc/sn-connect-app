# Unified Access Manager Task Tracker

## Current Status

PR1 (shared `AccessManagerDialog`, Ad Spend, the marketing set RPC and migration) is implemented on `feat/unified-access-manager` and applied to the local database. Verifier tests, reviews, and the production migration are still to come. PR2 (single-scope features), PR3 (UHP and CRM) and PR4 (PA Tasks) have not started. See [plan.md](./plan.md).

## Tasks

### Done
- [x] Migration and RPC - 2026-12-15; `supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql`: dedupe of active duplicate grants (newest row takes the OR'd flags, the rest soft-deleted, `RAISE NOTICE` with counts), partial unique index `uq_marketing_access_grants_active_user_platform`, and `set_marketing_access_grants(uuid, text, jsonb)` (SECURITY INVOKER, `search_path = public, pg_temp`, admin check raising `42501`, per-person advisory lock, md5 version token, add-only eligibility, one summary `audit_logs` row with ids and booleans only, executable by `authenticated` only). Types regenerated in `packages/database/src/database.types.ts`. Validation: `pnpm db:migrate:local` applied it; a psql smoke test in a rolled-back transaction covered stale, empty permissions, add, no-op (same version, one audit row), clear-all, employee `42501` and anon denied; the TypeScript version token matched the SQL one for 2 of 2 seeded users (also rolled back).
- [x] Route - 2026-12-15; `apps/web/src/app/api/marketing/access-grants/route.ts` (GET `?view=people`, PUT with a strict Zod body calling the RPC through the RLS-scoped client, POST `23505` → 409, GET errors logged by code only) and `apps/web/src/app/api/marketing/access-grants/_people.ts` (people loader, `computeMarketingAccessVersion`). Validation: web typecheck.
- [x] Shared component and Ad Spend adapter - 2026-12-15; `apps/web/src/components/access/` (`AccessManagerDialog`, `AccessPersonRow`, `AccessScopeMenu`, `AccessScopeFlags`, `access-manager-model.ts`), `apps/web/src/hooks/useMarketingAccess.ts`, `queryKeys.marketing.adSpend.accessGrants()`, `PersonSearchSelect` `filters` and `onSelectEntry` props, `MarketingAdSpendAccessManagerDialog` as a thin adapter wrapper, and the dashboard render site without the `platforms` prop. Docs: `docs/apps/web/architecture/optimistic-ui.md` (server-confirmed row), `CHANGELOG.md`.

- [x] Review round 1 fixes - 2026-12-15; B1: the migration takes `LOCK TABLE ... IN SHARE ROW EXCLUSIVE MODE` before the dedupe and holds it through the unique index. B2: trigger `trg_marketing_access_grants_person_lock` (BEFORE INSERT/UPDATE/DELETE, per row) takes the RPC's per-person advisory lock, so every writer serialises per person; the unused per-platform POST and DELETE (and the per-platform GET list) were removed; a deadlock with a direct write (40P01) maps to 409. S1: PUT returns `receipt` (the RPC's committed version and grants) and a best-effort `person`. S2: the people view filters active rows on active platforms in the database and pages by `id`. S3: the remove confirmation pins the person and version shown when it opened. S4: a 409 shows a dialog-level notice, with Reload when the refetch failed. S5: UUIDs lowercased in Zod. S6: the RPC rejects unknown keys and non-object elements, and checks the array type before its length. Nit: after "Add person", focus moves to the new row's platform menu (the picker's toggle otherwise). The unreleased migration was edited in place and re-applied locally with psql. Validation: `tests/rls/marketing-access-grants-set.rls.test.ts` 21/21, including a new mixed-writer race that fails with the trigger disabled (both writers succeed and the revoked grant comes back) and passes with it; route tests 52/52; new `tests/api/marketing-access-people.test.ts` 3/3 (page boundary).

### In Progress
- [ ] Verifier tests for PR1 - the model, route and RLS unit tests, and the ui-mocked and real-stack Playwright specs listed in the plan.
- [ ] `e2e/spec-map.json` rule for the access manager - waits for the verifier's spec files, because `e2e:hygiene` fails on a mapped spec that does not exist.
- [ ] Code review, security review, case study, and the production migration (release step after the gates).

### Deferred
- [ ] PR2, PR3, PR4 - per the plan's PR split; each starts after PR1 merges.

## Session History

### 2026-12-15
- Built PR1's source. Deviations from the plan, all deliberate: the RPC also refuses a new or changed platform with both permissions off (`empty_permissions`, 400), the server twin of the UI rule; a no-op save writes no audit row; marketing eligibility stays "any account that is not soft-deleted" (as in POST); a soft-deleted target returns `user_not_found` (404), because the SECURITY INVOKER RPC cannot see it through admin RLS on `public.users`, so the marketing RPC and route have no `ineligible_user`/422 (owner decision: no SECURITY DEFINER lookup; PR3 keeps `ineligible_user` for role- and department-based eligibility). The unreleased migration was edited in place and re-applied locally with psql (every statement is idempotent), rather than a shared `db reset`; the PUT maps `23505` (a concurrent POST winning the index) to the same 409 as a stale version.
- After the migration, duplicates cannot be inserted, so the RLS "duplicates collapse" case has to bypass the index inside a rolled-back transaction, or test the migration's dedupe block.
- Each row edit is pinned to the version and loaded state it started from, so a list refetch caused by another row's save cannot change what that row sends.
