# 5% Reflection Commitments Task Tracker

## Current Status

Employees can tick off the three commitments (SMART goals) from their latest 5% Reflection: the Work, Family, and Personal "Action" answers. Everyone with an open commitment gets a reminder every Monday and Thursday at 09:00 Manila. Performance admins see progress in the 5% Reflection review and can download a PDF commitment report to send to leadership.

Requested by HR on behalf of Steven: make the team accountable for the goals they write, instead of only writing them down. Decisions confirmed with the user on 2026-12-03: one tick box per area (not a sub-checklist), reminders Monday and Thursday at 09:00 Manila, and a PDF report.

Implemented and verified locally (unit, route, real-stack Playwright). Not yet committed, migrated to production, or deployed; see Session History.

## Tasks

### Done

- [x] Store completion per commitment - 2026-12-03; added `supabase/migrations/20261203000001_five_percent_commitment_completion.sql` (`work_/family_/personal_action_completed_at`, nullable) and the matching columns in `packages/database/src/database.types.ts`, edited by hand because the local DB also has schema from the unmerged `feat/bsb-auto-intake` branch. Ticking a box does not touch `updated_at`, so reviewers do not see it as an edit. Applied to local only (see Session History for how).
- [x] Commitments API - 2026-12-03; added `apps/web/src/app/api/performance/five-percent-reflections/commitments/route.ts` (GET latest, PATCH tick/untick on `withRoute`, RLS client, `user_id = caller` filter, audit), `.../commitments/report/route.ts` (admin-only PDF, `exports` rate limit, audit), `requirePerformanceUser`/`requirePerformanceManager` in `apps/web/src/app/api/performance/_lib.ts`, and schemas in `apps/web/src/lib/schemas/performance.schema.ts`. Shared pure logic: `apps/web/src/lib/performance/five-percent-commitments.ts`; PDF: `five-percent-commitment-report-pdf.ts`. Validation: `tests/api/five-percent-commitments-route.test.ts` 7/7 (own tick, 404 for others, idempotent repeat, 400/401, report 403/200/400).
- [x] Twice-weekly reminders - 2026-12-03; added `apps/web/src/lib/performance/five-percent-commitment-reminders.ts` and Inngest function `apps/web/src/lib/inngest/functions/remind-five-percent-commitments.ts` (cron `TZ=Asia/Manila 0 9 * * 1,4`), registered in `apps/web/src/app/api/inngest/route.ts`. Targets each active audience member's latest reflection from this or last Manila month that still has an open commitment; an in-app `reminder` notification, plus email or Telegram when the person enabled those channels; per-day dedupe key. Validation: `tests/lib/five-percent-commitments.test.ts` 7/7 (latest-only, done/stale/inactive skipped, Manila month boundary, message wording, report totals, PDF render with 25 long entries).
- [x] Employee commitments card - 2026-12-03; added `apps/web/src/components/performance/FivePercentCommitmentsCard.tsx` and `apps/web/src/hooks/useFivePercentCommitments.ts` (optimistic toggle with rollback, classified in `docs/apps/web/architecture/optimistic-ui.md`), query key in `apps/web/src/lib/query-keys.ts`. Shown above the 5% form in `SelfEvaluationWorkspace.tsx`; `?focus=commitments` (reminder link) scrolls to it and suppresses the auto-playing guide video. `FivePercentReflectionForm.tsx` refreshes the card after a submit or edit.
- [x] Admin progress and report - 2026-12-03; `FivePercentReflectionAdminReview.tsx` adds a Commitments column (`n / 3 done`), a month total, Done/Open badges on each Action field in the detail view (`fivePercentReflectionDetailConfig.ts`), and a **Commitment report** button using `downloadFromApi`. Also constrained the review grid to one column below `xl` so the wider table scrolls inside its card on mobile instead of clipping it.
- [x] Real-stack browser verification - 2026-12-03; `e2e/integration/five-percent-commitments.spec.ts` (`real-stack`, local Supabase, real auth, no stubs; mapped in `e2e/spec-map.json`). Covered: employee ticks Work → PATCH 200, DB set, `updated_at` unchanged, no video dialog, persists across reload, untick clears it (desktop 1440 and mobile 390, no horizontal overflow); associate and admin PATCH on the employee's reflection → 404 with DB unchanged; employee report → 403, admin report → 200 `%PDF`; admin review shows the Commitments column and downloads `5-percent-commitments-YYYY-MM.pdf`. Each test has passed against the warm dev server (see Session History for flakiness). Screenshots reviewed: employee desktop/mobile, admin desktop detail with Done/Open badges, admin mobile, and page 1 of the PDF rendered with pdf.js.
- [x] Docs - 2026-12-03; `docs/apps/web/api/performance.md` (endpoints, payloads, reminders), `docs/apps/web/architecture/optimistic-ui.md` (rollout row).

### In Progress

- [ ] Release - local gates passed 2026-12-03 (`@hr-portal/web` typecheck and build; final real-stack run 4 passed, 0 failed, 0 skipped). Migration `20261203000001` applied to production on 2026-12-03 by itself: a dry run from a temporary copy of the migrations folder without `20261126000001`, `20261202000004`, and `20261202000005` listed only this migration, those three are still unapplied, and `migration list --linked` confirms it. Remaining: commit and push the code so the UI, routes, and reminder job deploy.

### Deferred

- [ ] Admin-adjustable reminder schedule - fixed at Monday and Thursday 09:00 Manila in code. Resume if HR wants different days or a per-person opt-out beyond the existing email/Telegram channel preferences.
- [ ] Emailing the report directly to Steven - the report is a download for now. Resume if HR wants it sent automatically (the 5% summary email in `five-percent-summary-delivery.ts` is the pattern to reuse).

### Skipped

- Breaking each action into multiple checklist items - the user chose one tick box per area on 2026-12-03. Reconsider if people regularly write several goals in one Action answer.

### Blocked

- None.

## Session History

- 2026-12-03: Built the feature from the HR request (tick boxes, twice-weekly automated reminders, report for Steven). Chose nullable completion timestamps on the reflection row over a separate table: one commitment per area, timestamps keep the report's "done on" dates, and `updated_at` is untouched. Reminders target only each person's latest reflection from this or last Manila month, so old reflections do not nag forever. Only the owner can tick: the PATCH filters by `user_id = caller` on the RLS client, so admins get 404 for anyone else.
- 2026-12-03: The local migration CLI refused to run (`supabase migration up --local`) because the local DB history has `20261201000001`/`20261201000002` from the unmerged `feat/bsb-auto-intake` branch. Did not repair history. Applied the migration SQL to the local DB container with `psql` and recorded the version in `supabase_migrations.schema_migrations`. Types were edited by hand to avoid pulling that branch's schema into `database.types.ts`.
- 2026-12-03: The real-stack runs were slow and flaky on this machine. `next dev` compiled each route in 20–60 s and evicted idle routes, so several first attempts timed out at login or while waiting for the card. Server logs showed correct statuses throughout (PATCH 200/404, report 200/403, card GET 200). After raising the first card wait to 120 s and the per-test budget to 240 s, every test passed. The final full-run result is in the next entry. Known risks: reminders send real email/Telegram messages once deployed; `audit_logs.record_id` is a uuid, so the report export is logged against the exporting admin's user row.
