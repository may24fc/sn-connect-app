# Plan: silent audit writes + www applications rate limit

Branch `fix/silent-audit-writes` (from `origin/main` @ 79ba5f61). Follow-ups from PR #45. User approved 2026-12-09.
Size: hotfix. Team: `implementer-2` (Sonnet) + `verifier` (Sonnet) + `code-reviewer` (Codex) + `security-reviewer-2` (Codex).

## Schema (confirmed on the local stack, `\d public.audit_logs`)

| column | type | null | default |
|---|---|---|---|
| id | uuid | not null | gen_random_uuid() |
| table_name | text | not null | — |
| record_id | uuid | not null | — |
| operation | text | not null | — (no CHECK) |
| old_values / new_values | jsonb | null | — |
| performed_by | uuid → auth.users(id) | null | — |
| performed_at | timestamptz | not null | now() |
| ip_address | inet | null | — |
| user_agent | text | null | — |
| action | text | null | — |
| metadata | jsonb | null | '{}' |

There is no `changes` column and no `created_at` column. Service-role writes bypass RLS, so a row is rejected only by these constraints. supabase-js returns the rejection in `{ error }`; it doesn't throw. Every site below discarded that error.

## Problem 2 confirmed: the rate limit never applied

`apps/www/src/app/api/applications/route.ts:45-60` counts earlier `audit_logs` rows with `.gte('created_at', …)`. `created_at` doesn't exist, so the query errors, and the code then logs the error and returns `0`: it **fails open**. Separately, the rows it counts are never written, because the insert at `:229` omits `operation`. Either bug alone disables the limit. Both are present.

## Decisions

1. **Rate limiting moves off `audit_logs`** to the existing token-bucket RPC `consume_api_rate_limit` (`20261202000006`; service role only; caller-defined scopes). Subjects are HMAC-hashed with the existing `hashInquiryIdentifier` (`apps/www/src/lib/inquiries/abuse-controls.ts`, keyed by `INQUIRY_ABUSE_SECRET`, already set wherever www runs inquiries). Why: counting audit rows means storing the applicant's email and IP in `audit_logs.metadata` (PII). It's also racy. Unsalted SHA-256 of an email can be guessed by dictionary, so HMAC it. No migration is needed. Limits are unchanged: 3/hour per email and 10/hour per IP (scopes `application_email_hourly`, `application_ip_hourly`).
2. **The limiter fails closed.** An RPC error, an invalid response or a missing secret returns 503 with a generic message. Why: this is a public, unauthenticated endpoint that accepts file uploads and writes to the database, so it's an abuse target. The public inquiry limiter already fails closed (`abuse-controls.ts` throws). The fail-open precedent (`apps/web/src/lib/api/rate-limit.ts`) covers *authenticated* per-user budgets, where an outage shouldn't lock staff out. Availability cost: the RPC runs against the same database that the application insert needs, so an outage that breaks the limiter breaks submissions anyway.
3. **Code fixes only; no migration.** For edge-function events that aren't about a single row (cron runs, batches), `record_id` becomes a per-run `crypto.randomUUID()`. The former label moves to `metadata.run_key`; batch IDs are already in `metadata.ids`. This copies the existing, reviewed convention in `apps/web/src/app/api/cron/uhp-staging-sweep/route.ts:113` (#42). (An earlier draft used the nil UUID; it was dropped so the repo keeps one convention.) Why not make `record_id` nullable: that's a production schema change, it would have to be pushed before the code, and every reader that assumes non-null would need checking.
4. **`writeAuditLog` (edge) keeps `operation = action`** and adds the `action` and `metadata` columns. It keeps writing `new_values` for compatibility. Why: `milestone-announcements/index.ts:204` checks idempotency on `operation`, and `probation-check/index.ts:273` checks on `action` plus `metadata->>employee_id`. Today the probation check never matches, so a same-day rerun re-sends probation emails. Writing both columns makes both readers correct with no reader change.
5. **Make audit-write errors visible without PII.** Every audit write checks `{ error }` and logs `console.error('[audit] write failed', { action, tableName, code })`. It never logs `error.message`, because PostgREST messages echo the rejected value (`invalid input syntax for type uuid: "…"`). Audit failures never throw or change the HTTP status or step result. That matches the current `logActivity` contract.
6. **No new PII in audit metadata.** Writes that start succeeding because of this PR must not store names or emails. Remove `internNames` (intern-eod-reminder, intern-weekly-summary), `employee_name` and `recipients` emails (probation-check), and `employee_name` (milestone-announcements; `employee_id` stays). Remove `email` and `ipAddress` from the www application audit metadata.

## Sites: before → after

| # | Site | Before | After |
|---|---|---|---|
| W1 | `apps/web/src/lib/inngest/functions/evaluate-resume.ts:327` | direct insert, no `operation`, error ignored | `operation: 'UPDATE'`, `{ error }` checked and logged without PII |
| W2 | `apps/web/src/app/api/webhooks/wise/route.ts:197` | `logActivity` with `userId: 'system'` (fails both the uuid cast and the FK) | `userId: null` and `metadata.actor: 'wise_webhook'` |
| W3 | `apps/web/src/lib/audit.ts` `logActivity` | `userId: string`; logs `error.message` | `userId: string \| null`; logs `{ action, tableName, code }` |
| A1 | `apps/www/src/app/api/applications/route.ts:45-60,128-155` | counts `audit_logs` on missing `created_at`; fails open | `consume_api_rate_limit` + HMAC subjects; 429 with `Retry-After`; fails closed (503) |
| A2 | same file `:229` | insert with no `operation`; email and IP in metadata; error ignored | `operation: 'INSERT'`; metadata `{ jobPostingId, hasResume }`; error logged without PII |
| E0 | `supabase/functions/_shared/audit.ts` | writes `operation` and `new_values` only; logs `error.message` | also writes `action` and `metadata`; logs `{ action, tableName, code }` |
| E1 | `generate-embeddings/index.ts:433,462` | inline insert, no `operation`, `changes` column, error ignored | `writeAuditLog`; `changes` → `metadata` |
| E2 | `transcribe-recording/index.ts:203,221` | same | same |
| E3 | cleanup-old-notifications:98, cleanup-soft-deleted:96, check-late-reports:314, evaluation-cadence-reminders:847, intern-eod-reminder:129, intern-weekly-summary:213, payroll-reminder:130 | label `record_id` (not a uuid) | `crypto.randomUUID()` + `metadata.run_key` = the old label |
| E4 | announcements-lifecycle:73,108, resources-lifecycle:72,107 | `ids.join(',')` (a uuid only when exactly 1 id) | `crypto.randomUUID()`; `metadata.ids` already present |
| W4 | `apps/web`: `lib/inngest/functions/process-drive-doc.ts:214`, `api/users/assign-intern/route.ts:189,255`, `api/users/assign-employee/route.ts:162`, `api/ai/sources/upload/route.ts:250`, `api/onboarding/profile/step/route.ts:193`, `api/internships/[id]/actions/route.ts:153,270` | valid shape, `{ error }` ignored | `{ error }` checked and logged without PII; response unchanged |
| E5 | probation-check:374, milestone-announcements:269, intern-* | names and emails in metadata | removed (decision 6) |

Follow-ups (pre-existing, not silent writes): non-audit logs that emit raw error messages or filenames (`apps/www/src/app/api/applications/route.ts` upload and insert error logs, `transcribe-recording/index.ts:173,282`, `generate-embeddings/index.ts:529`); document titles and filenames in knowledge-source audit metadata. Also: `api/onboarding/profile/step/route.ts:193` stores `payment_bank_name` in audit `new_values`/`metadata`. That's bank data, but this PR doesn't change it.

Out of scope: `transcribe-recording/index.ts:115` `max_tokens_to_sample` (CLAUDE.md Known Risk). It sits on the Anthropic request, not near the audit lines (203/221), so it stays a follow-up.

## Accepted risks (security review r1)

- **Email-bucket quota abuse:** a third party who knows an applicant's email can use up that email's hourly bucket, and the generic 429 shows the bucket is full. Accepted. The original design already had a per-email limit, the inquiry limiter has the same property, the 429 text is identical for the IP and email limits, and the window is short (an hour). Verifying email ownership before submission is out of scope.

## Acceptance criteria

1. Every site above writes a row that the local `audit_logs` accepts. Evidence: each payload inserted with the service role on the local stack inside a rolled-back transaction.
2. No changed audit-write path discards `{ error }` or lets a thrown or rejected write escape: both forms are caught at the write and never change the caller's result. None logs `error.message` or PII. No write that starts succeeding persists model free text derived from a résumé (counts only).
3. www applications: a burst of 4 submissions from one email returns 429 with `Retry-After` on the 4th; a burst of 11 from one IP returns 429 on the 11th. An RPC error, an invalid RPC response or an admin-client initialisation failure returns 503 and inserts nothing. The limiter is the shared token bucket: it refills continuously (3 or 10 tokens per hour), so it is not a strict rolling-hour count. That's accepted (security review r1), because it's the repo's standard limiter semantics.
4. No migration. `pnpm precheck` passes, and so do the focused typechecks and tests.

## Tests (verifier)

- `apps/www/src/app/api/applications/route.test.ts` (new; mirror `apps/www/src/app/api/inquiries/route.test.ts` mocks): 429 for email, 429 for IP, 503 on RPC error, the audit insert shape (has `operation`, no `email` or `ipAddress`), and an audit insert error doesn't change the 201.
- `apps/web`: `logActivity` with `userId: null`, plus an error log without the message. The Wise webhook audit call passes a null actor. The `evaluate-resume` audit payload includes `operation`. Use existing tests where present.
- Edge helper: there's no Deno test runner. A vitest test of `writeAuditLog` if the file imports cleanly (its supabase import is type-only); otherwise local-DB shape evidence only, with the gap reported.
- No `tests/rls/` changes (no migration).

## Lanes

- **implementer-2** owns: `apps/web/src/lib/audit.ts`, `apps/web/src/app/api/webhooks/wise/route.ts`, `apps/web/src/lib/inngest/functions/evaluate-resume.ts`, the W4 files, `apps/www/src/app/api/applications/route.ts`, any new `apps/www/src/lib/applications/*.ts`, `supabase/functions/**`, `CHANGELOG.md`.
- **verifier** owns: new or changed `*.test.ts` files for the above, and the local-DB shape evidence.
- Admin-client note: the lane changes payloads and error handling on *existing* service-role writes. It adds no new admin-client access, so this doesn't trigger implementer-2's escalation rule.
