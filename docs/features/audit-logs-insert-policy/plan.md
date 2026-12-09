# audit_logs insert policy: plan

Approved by the user 2026-12-09. Size: Hotfix (security). Branch `fix/audit-logs-insert-policy` from `origin/main` (`fcc48198`).

## Problem

`audit_logs_insert_policy` (last defined in `supabase/migrations/20260218100001_restore_missing_rls_policies.sql:161`) is `FOR INSERT TO authenticated WITH CHECK (true)`. Any signed-in user can insert any row through PostgREST, including a forged `performed_by`, `action`, `metadata` or a backdated `performed_at`. Table grants are also the Supabase defaults: `anon` and `authenticated` hold `INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER` (verified on the local catalog). RLS never governs `TRUNCATE`.

## Impact research (4 Codex `researcher` agents + 1 catalog query)

**Result: 0 of about 240 write sites break under an actor-pinned policy.** The roughly 40 direct writers are in the table below. Round-1 code review found that the first pass missed the shared helper's callers: the api route files that write only through `logActivity` (`apps/web/src/lib/audit.ts`). A second pass with 4 more Codex researchers covered all 199 `logActivity` calls in 119 files: 79 use the RLS user client with `userId` = the same session's `auth.getUser()` id, 120 use the admin client, and 0 break. `logActivity` never sets `performed_at`, so the column default `now()` applies.

| Group | Sites | Client / role | `performed_by` | Verdict |
|---|---|---|---|---|
| RLS user client | `applications/[id]` DELETE, `internships/initialize`, `internships/[id]/extend`, `onboarding/profile/step`, `users/assign-employee`, `users/assign-intern` (x2) | user client, `authenticated` | `user.id` from the same client's `auth.getUser()` = `auth.uid()` | OK |
| Admin client, web API | `ai/chat`, `ai/sources` (+ `upload`, `[id]` PATCH/DELETE, `[id]/versions`), `ai/suggestions/click`, `applications/bulk-import`, `auth/forgot-password`, `bsb/sources`, `cron/uhp-staging-sweep`, `internships/[id]/actions` (x2), `performance/insights` via `logActivity` | `createSupabaseAdminClient`, `service_role` | actor `user.id`, or `NULL` (forgot-password, cron) | OK (bypasses RLS) |
| Background and public | inngest `evaluate-resume`, `process-drive-doc`; `five-percent-summary-delivery` (manual and Inngest); `apps/www` `api/applications` (public); `scripts/drive/ingest-drive-doc.mjs`; `scripts/accounts/reclassify-leadership-account.mjs`; edge functions `generate-embeddings` (x2), `transcribe-recording` (x2), `_shared/audit.ts` (14 callers) | service-role key, `service_role` | mostly `NULL` | OK (bypasses RLS) |
| DB definer functions | `handle_audit_log()` trigger (~30 tables), `disconnect_telegram_account()` RPC, `audit_bsb_auto_approval()` trigger; `purge_directory_user()` UPDATEs audit_logs | `SECURITY DEFINER`, owner `postgres` with `rolbypassrls = t` (verified locally) | `auth.uid()`, `p_user_id` (= `auth.uid()`), `NULL` | OK: the owner bypasses RLS even with `FORCE ROW LEVEL SECURITY` |
| Client-side / server actions | none found | n/a | n/a | n/a |

No call site sets `user_id` (the column does not exist). No `authenticated`-role path sets `performed_at`, or updates or deletes `audit_logs`. `api/audit-logs` is GET-only.

## Decision

New migration `supabase/migrations/20261209000004_restrict_audit_logs_insert.sql`, append-only:

1. `DROP POLICY IF EXISTS audit_logs_insert_policy` and create `audit_logs_insert_own_actor_policy` `FOR INSERT TO authenticated WITH CHECK`:
   - `performed_by = (select auth.uid())`. This rejects a forged actor and a NULL actor.
   - `performed_at` between `now() - 5 minutes` and `now()`. This rejects backdated or future-dated rows; the column default `now()` always passes. The upper bound was tightened from `+5 minutes` after security review round 1: future-dated self rows could crowd the admin feed, which sorts by `performed_at`.
   - `SET LOCAL lock_timeout = '5s'`, so a production push fails fast instead of queueing reads and writes behind the policy lock (security review round 1).
   - `action`, `table_name`, `metadata` etc. stay free-form: a self-attributed row is accountable to its author, and pinning them would need a per-route allowlist the DB can't express cleanly.
2. Privileges, so the audit log is append-only for client roles:
   - `REVOKE ALL ON public.audit_logs FROM anon`. anon has no policy today; the revoke is defense in depth.
   - `REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.audit_logs FROM authenticated`. Keep `SELECT` (admin policies) and `INSERT`.
   - `service_role` and `postgres` are untouched.
3. No application code changes: every non-self writer already uses the admin client or a definer function.

Backward compatible with the live code (no writer depends on the removed permissions). Rollback = revert only the insert policy, atomically, to its prior permissive form. Keep the revokes in place: never re-grant `UPDATE`, `DELETE` or `TRUNCATE` (SQL in the migration header).

## Acceptance criteria

- RLS tests in `tests/rls/audit-logs.rls.test.ts`:
  - an authenticated employee inserting `performed_by = self` succeeds;
  - `performed_by = <other user>` is rejected;
  - `performed_by` NULL or omitted is rejected;
  - backdated `performed_at` is rejected;
  - anon insert is rejected;
  - authenticated UPDATE and DELETE do not change rows.
- `pnpm db:migrate:local` and `pnpm test:rls` pass; `pnpm precheck` passes.
- Existing trigger path still writes: a service-role write to a triggered table produces an audit row with `performed_by` NULL (one test).

## Team

- `implementer` (Opus, RLS) owns the migration and the `CHANGELOG.md` entry.
- `verifier` (Sonnet) owns `tests/rls/audit-logs.rls.test.ts`.
- `code-reviewer` (Codex), then `security-reviewer-2` (Codex). At most 2 rounds.
- The lead stops at the release gate; the user runs the linked dry run, the push and the merge.

## Follow-ups (pre-existing, out of scope)

- Residual risk (accepted): a signed-in user can still write self-attributed rows with free-form `action`, `metadata`, `table_name` and `record_id`. They are attributable to that user. Closing this would mean moving authenticated writers to the admin client or a definer RPC with a per-route action allowlist.

- Several service-role writers fail silently today: they omit NOT NULL `operation` (`evaluate-resume.ts:327`, `apps/www/.../applications/route.ts:229`, edge functions), send a non-existent `changes` column (`generate-embeddings`, `transcribe-recording`), or pass non-UUID `record_id` (`cleanup-soft-deleted`). Those audit rows are lost.
- `apps/web/src/app/api/webhooks/wise/route.ts:197` passes `userId: 'system'` to the uuid `performed_by` column, so every Wise webhook audit row is lost today (admin client; not affected by this change).
- `apps/www/src/app/api/applications/route.ts:47-57` rate-limit query references a missing `created_at` column and returns 0 on error, so the public form's rate limit fails open (inferred; needs confirmation).
