# Unified AI Chat Task Tracker

## Current Status

Released 2026-12-04. One star-linked page at `/ai-chat` serves knowledge, Business Second Brain (BSB), and 5% Reflection sources. Answers persist in owner-scoped unified threads, and the history list combines threads with unlinked legacy conversations. A temporary flag (`AI_CHAT_SUPER_ADMIN_ONLY`, default on) limits every chatbot surface to super-admins. The production migration and portal deployment are live; signed-in production use remains user verification.

On 2026-12-07, local navigation and loading improvements passed the production build and real-stack role checks. The server benchmark remains inconclusive; see [optimization.md](optimization.md). This change is pending production release.

See [optimization.md](optimization.md) for the context and security tradeoffs.

## Tasks

### Done

- [x] Improve star navigation and add a role-specific AI Knowledge shortcut - 2026-12-07; `apps/web/src/app/(app)/ai-chat/{page,loading,UnifiedAIChat}.tsx`, `apps/web/src/app/api/ai/unified-chat/conversations/route.ts`, `CHANGELOG.md`; web typecheck and production build passed, route unit tests 11/11, `real-stack` unified chat spec 6/6 with local Supabase and Next production build, and real-stack browser check passed for super-admin at 1440px/390px and employee denial with no page errors. Local 30-sample server timings were inconclusive: `/ai-chat` p50 103.8→106.9 ms, p95 184.3→208.5 ms, while the control route p50 rose 12.9 ms and p95 rose 50.9 ms. An after-only browser trace showed the shell 145–379 ms after the star click in four samples; no before trace used the same click method.

- [x] Inventory chat surfaces, persistence, and access gates - 2026-12-04; read-only review of `apps/web/src/components/layout/AppShell.tsx`, `apps/web/src/app/api/ai/chat/route.ts`, `apps/web/src/app/api/bsb/chat/route.ts`, `apps/web/src/app/api/performance/insights/chat/route.ts`, and related hooks; validated by source inspection and agent cross-review.
- [x] Create the single star-linked chat page and replace duplicate chat launchers - 2026-12-04; `apps/web/src/app/(app)/ai-chat/**`, `apps/web/src/components/layout/AppShell.tsx`, `apps/web/src/components/performance/FivePercentReflectionAdminReview.tsx`, AI Knowledge pages, `packages/ui/src/components/ai-knowledge/AIKnowledgeManager.tsx`; validated `ui-mocked` with `pnpm exec playwright test e2e/performance-reflection-insights.spec.ts e2e/bsb-okf.spec.ts` (10/10 passed, 0 skipped; super_admin and employee; 1440px and 390px; no horizontal overflow; screenshots reviewed).
- [x] Unify authorized context routing and durable threads - 2026-12-04; `apps/web/src/app/api/ai/unified-chat/route.ts`, `apps/web/src/lib/ai/unified-answer.ts`, `apps/web/src/lib/ai/unified-routing.ts`, `supabase/migrations/20261204000002_unified_ai_threads.sql`; validated with `pnpm exec vitest run tests/api/unified-ai-chat-route.test.ts` (11/11) and `rls` via `pnpm exec vitest run -c vitest.rls.config.ts tests/rls/unified-ai-threads.rls.test.ts` (6/6, including the wrong-user and non-admin denials).
- [x] Show saved threads and legacy conversations together, then reload, rename, and delete threads - 2026-12-04; `apps/web/src/app/api/ai/unified-chat/conversations/route.ts`, `apps/web/src/app/api/ai/unified-chat/conversations/[context]/[id]/route.ts`, `apps/web/src/lib/ai/unified-bsb.ts`; reloads rebuild answers with the same composer as live answers and recheck approved-note access before showing a quote. Validated `real-stack` with `pnpm exec playwright test --config playwright.integration.config.ts e2e/integration/unified-ai-chat.spec.ts` (6/6, 0 skipped; super_admin allowed, admin and employee denied).
- [x] Enforce the temporary super-admin-only flag at the page, launcher, new APIs, and legacy chat endpoints - 2026-12-04; `apps/web/src/lib/ai/chat-access.ts`, `apps/web/src/contexts/AIChatAccessContext.tsx`, legacy `/api/ai/*`, `/api/bsb/chat`, and reflection insight routes; validated by `tests/lib/ai-chat-access.test.ts` (2/2), the unit test above, and the real-stack denials above.

- [x] Release unified chatbot with the temporary super-admin gate — 2026-12-04; changed unified page, chat APIs, access context, `supabase/migrations/20261204000002_unified_ai_threads.sql`, and related tests. Local validation: 11 unified route tests, 6 RLS tests, 6 real-stack checks, 10 UI mocked browser checks, web type check and production build. The migration is present on production; commit `8948c58b` deployed as `dpl_8KizV3U1Bw4EpY7398ouezzN199k`, and signed-out `GET /api/ai/unified-chat/conversations` returned 401. Vercel production has `AI_CHAT_SUPER_ADMIN_ONLY` unset, preserving the default-on super-admin restriction. Signed-in production use has not been independently exercised.

### In Progress

- None.

### Deferred

- [ ] Remove the temporary super-admin-only flag - the user asked for it as a temporary gate; resume when the user approves wider access, then set `AI_CHAT_SUPER_ADMIN_ONLY=false` and recheck each source's original role rules.
- [ ] Gate approved-note reference fields in RLS - `unified_ai_turns_insert_own` gates `bsb_source_id` to admins, but not a bare `bsb_fact_id`. No note text is ever stored, so this has no confidentiality impact; resume if note references gain more fields.

### Skipped

### Blocked

## Session History

- 2026-12-07: The star page now renders a loading shell, uses the layout's verified user rather than repeating page auth, and loads independent history sources concurrently. AI Knowledge appears beside New conversation for admin and super-admin roles, linking to their respective existing pages; the current super-admin-only chat flag still hides the chat page from other roles. Local production build, route unit tests, six real-stack tests, and desktop/mobile browser checks passed. The mocked dev-server UI test was attempted but its star click failed before navigation during hydration; browser verification on the production build passed. Server latency numbers did not prove a speedup. Production release remains to do.

- 2026-12-04 (release): Unified-chat code and migration were pushed to `main` and deployed as `8948c58b` / `dpl_8KizV3U1Bw4EpY7398ouezzN199k`. The production migration list has `20261204000002` on both sides, the signed-out conversations route returned 401, and the super-admin-only flag remains default-on. Reloaded BSB references now rely on the service account rather than each super-admin's Google email. The initial CI run found a stale layout-test assertion and a local-only SFO test eager initialization; both have focused local fixes pending a follow-up CI run. Signed-in production chat still requires user verification.

- 2026-12-04: User paused BSB rollout and requested one star-linked AI chatbot. They confirmed that existing general AI and 5% Reflection conversations should appear together and later requested a temporary super-admin-only flag. Audit found three distinct context engines and four entry points. A first pass exposed a mixed-thread persistence gap; an owner-scoped unified thread model and source rechecks are in progress. Existing authorization and pseudonymization must be preserved. Initial real-stack API auth checks passed 3/3 before the flag and durable-thread changes; they must be rerun afterward.
- 2026-12-04 (continuation): Finished the thread contract the page already expected. Threads now appear in the combined list, with linked legacy conversations hidden so nothing appears twice. A reload rebuilds each answer with the shared composer and rechecks approved notes, showing "Source access changed" when that check fails. Thread rename and delete were added; delete also soft-deletes linked conversations, preserving the reflection 30-day erase. Fixes: renamed the migration from `20261204000001` (already used on `main`) to `20261204000002`. Fast-forwarded the branch to `origin/main` (`b1681c1f`) so the shared local database matches the code. Relaxed the thread UPDATE policy so a soft delete succeeds after linked conversations are removed. Aligned the composer limit with the API's 2000-character limit and made the composer fill its row. Fixed stale spec and test assertions left by the flag. Local-only note: the shared local database also holds unmerged `20261201000001/2` BSB intake migrations from another worktree, so `pnpm db:migrate:local` refuses to run here. This migration was applied directly to local Postgres and recorded in `schema_migrations`. Risk: a live multi-source answer with real Google BSB access is not exercised locally because no approved BSB source exists locally.
