# Unified AI Chat Task Tracker

## Current Status

In Progress. One star-linked page at `/ai-chat` serves knowledge, Business Second Brain (BSB), and 5% Reflection sources. Answers persist in owner-scoped unified threads, and the history list combines threads with unlinked legacy conversations. A temporary flag (`AI_CHAT_SUPER_ADMIN_ONLY`, default on) limits every chatbot surface to super-admins. Local validation passes. The work is uncommitted on `feat/unified-ai-chat` and has not been released to production.

See [optimization.md](optimization.md) for the context and security tradeoffs.

## Tasks

### Done

- [x] Inventory chat surfaces, persistence, and access gates - 2026-12-04; read-only review of `apps/web/src/components/layout/AppShell.tsx`, `apps/web/src/app/api/ai/chat/route.ts`, `apps/web/src/app/api/bsb/chat/route.ts`, `apps/web/src/app/api/performance/insights/chat/route.ts`, and related hooks; validated by source inspection and agent cross-review.
- [x] Create the single star-linked chat page and replace duplicate chat launchers - 2026-12-04; `apps/web/src/app/(app)/ai-chat/**`, `apps/web/src/components/layout/AppShell.tsx`, `apps/web/src/components/performance/FivePercentReflectionAdminReview.tsx`, AI Knowledge pages, `packages/ui/src/components/ai-knowledge/AIKnowledgeManager.tsx`; validated `ui-mocked` with `pnpm exec playwright test e2e/performance-reflection-insights.spec.ts e2e/bsb-okf.spec.ts` (10/10 passed, 0 skipped; super_admin and employee; 1440px and 390px; no horizontal overflow; screenshots reviewed).
- [x] Unify authorized context routing and durable threads - 2026-12-04; `apps/web/src/app/api/ai/unified-chat/route.ts`, `apps/web/src/lib/ai/unified-answer.ts`, `apps/web/src/lib/ai/unified-routing.ts`, `supabase/migrations/20261204000002_unified_ai_threads.sql`; validated with `pnpm exec vitest run tests/api/unified-ai-chat-route.test.ts` (11/11) and `rls` via `pnpm exec vitest run -c vitest.rls.config.ts tests/rls/unified-ai-threads.rls.test.ts` (6/6, including the wrong-user and non-admin denials).
- [x] Show saved threads and legacy conversations together, then reload, rename, and delete threads - 2026-12-04; `apps/web/src/app/api/ai/unified-chat/conversations/route.ts`, `apps/web/src/app/api/ai/unified-chat/conversations/[context]/[id]/route.ts`, `apps/web/src/lib/ai/unified-bsb.ts`; reloads rebuild answers with the same composer as live answers and recheck approved-note access before showing a quote. Validated `real-stack` with `pnpm exec playwright test --config playwright.integration.config.ts e2e/integration/unified-ai-chat.spec.ts` (6/6, 0 skipped; super_admin allowed, admin and employee denied).
- [x] Enforce the temporary super-admin-only flag at the page, launcher, new APIs, and legacy chat endpoints - 2026-12-04; `apps/web/src/lib/ai/chat-access.ts`, `apps/web/src/contexts/AIChatAccessContext.tsx`, legacy `/api/ai/*`, `/api/bsb/chat`, and reflection insight routes; validated by `tests/lib/ai-chat-access.test.ts` (2/2), the unit test above, and the real-stack denials above.

### In Progress

- [ ] Assess release gates - local gates pass (see Session History). Next: commit by feature, then apply `20261204000002_unified_ai_threads.sql` to production and deploy with the flag left on (`AI_CHAT_SUPER_ADMIN_ONLY` unset).

### Deferred

- [ ] Remove the temporary super-admin-only flag - the user asked for it as a temporary gate; resume when the user approves wider access, then set `AI_CHAT_SUPER_ADMIN_ONLY=false` and recheck each source's original role rules.
- [ ] Gate approved-note reference fields in RLS - `unified_ai_turns_insert_own` gates `bsb_source_id` to admins, but not a bare `bsb_fact_id`. No note text is ever stored, so this has no confidentiality impact; resume if note references gain more fields.

### Skipped

### Blocked

## Session History

- 2026-12-04: User paused BSB rollout and requested one star-linked AI chatbot. They confirmed that existing general AI and 5% Reflection conversations should appear together and later requested a temporary super-admin-only flag. Audit found three distinct context engines and four entry points. A first pass exposed a mixed-thread persistence gap; an owner-scoped unified thread model and source rechecks are in progress. Existing authorization and pseudonymization must be preserved. Initial real-stack API auth checks passed 3/3 before the flag and durable-thread changes; they must be rerun afterward.
- 2026-12-04 (continuation): Finished the thread contract the page already expected. Threads now appear in the combined list, with linked legacy conversations hidden so nothing appears twice. A reload rebuilds each answer with the shared composer and rechecks approved notes, showing "Source access changed" when that check fails. Thread rename and delete were added; delete also soft-deletes linked conversations, preserving the reflection 30-day erase. Fixes: renamed the migration from `20261204000001` (already used on `main`) to `20261204000002`. Fast-forwarded the branch to `origin/main` (`b1681c1f`) so the shared local database matches the code. Relaxed the thread UPDATE policy so a soft delete succeeds after linked conversations are removed. Aligned the composer limit with the API's 2000-character limit and made the composer fill its row. Fixed stale spec and test assertions left by the flag. Local-only note: the shared local database also holds unmerged `20261201000001/2` BSB intake migrations from another worktree, so `pnpm db:migrate:local` refuses to run here. This migration was applied directly to local Postgres and recorded in `schema_migrations`. Risk: a live multi-source answer with real Google BSB access is not exercised locally because no approved BSB source exists locally.
