# Tickets Task Tracker

## Current Status

Admin and super-admin ticket work now has explicit sidebar navigation. Admin HR handlers use `/admin/tickets`; super-admin intake and dispatch uses the dedicated `/super-admin/tickets` route. The older Task Management tickets tab remains available for bookmarked links, but it is no longer the only discoverable entry point. See [optimization.md](optimization.md).

An AI Ticket Copilot is planned but not yet implemented. It will automatically produce a super-admin-reviewed triage suggestion, a draft reply, and (for IT tickets) a coding-agent prompt for every new ticket. See [ai-ticket-copilot-plan.md](ai-ticket-copilot-plan.md).

## Tasks

### Done

- [x] Add dedicated super-admin ticket navigation - 2026-10-12; changed `packages/ui/src/layout/Sidebar.tsx`, `apps/web/src/app/(app)/(admin)/super-admin/tickets/page.tsx`, `apps/web/src/components/tickets/SuperAdminTicketsPanel.tsx`, and `packages/ui/src/layout/Sidebar.test.tsx`; validation: 13 Sidebar tests passed and the full monorepo production build compiled `/super-admin/tickets` successfully.
- [x] Point new-ticket notifications to the dedicated intake page - 2026-10-12; changed `apps/web/src/app/api/tickets/route.ts`; validation: static route inspection and web type checking.
- [x] Write the AI Ticket Copilot implementation plan - 2026-12-02; added `docs/features/tickets/ai-ticket-copilot-plan.md`; validation: document review against current ticket APIs, Telegram intake, Inngest client, and schema migrations.
- [x] Opt-in Telegram sharing of IT resolution summaries - 2026-12-02. Resolvers can tick "Share resolution summary in the Telegram forum" when resolving an IT ticket; the Resolved feed post then includes the summary, and forum-created tickets also get a reply on the original post. Changed: migration `supabase/migrations/20261202000001_share_ticket_resolution_in_telegram.sql`, `packages/database/src/database.types.ts` (3 tickets lines only), `apps/web/src/lib/telegram-community.ts`, `apps/web/src/lib/schemas/ticket.schema.ts`, `apps/web/src/app/api/tickets/[id]/route.ts`, `apps/web/src/components/tickets/{TicketTelegramShareField,TicketWorkDialog,TicketAssignmentDialog}.tsx`, `tests/lib/telegram-community.test.ts`, `e2e/ticket-resolution-telegram-share.spec.ts`, and docs. Validation:
  - Local Supabase: migration applied via psql, because `migration up` refused while the shared local DB records `20261201000001/2` from the `feat/bsb-auto-intake` worktree. A rollback-only trigger test passed for the opted-in forum ticket, opted-in web ticket, non-opted-in ticket, and HR ticket.
  - Vitest: 10/10 passed. Playwright: super-admin triage dialog passed at desktop and 390 px, with screenshots reviewed. Full `pnpm build` passed.
  - Production: with explicit approval, pushed `068a65ac`; the migration workflow run `46802124311` succeeded, and `migration list --linked` shows `20261202000001`.
- [x] Keep attachment links working in stale tabs - 2026-12-02; the attachments API also returns the stable link as `signed_url` for clients on the previous bundle; `apps/web/src/app/api/tickets/[id]/attachments/route.ts`; web typecheck passed; pushed `6a11309b`.
- [x] Fix expired ticket attachment links (`"exp" claim timestamp check failed`) - 2026-12-02. The list API embedded 10-minute signed Storage URLs that went stale in open dialogs or reopened tabs. Attachments now link to the stable `GET /api/tickets/[id]/attachments/[attachmentId]` route, which re-checks ticket access and redirects to a fresh 60-second signed URL. Changed `apps/web/src/app/api/tickets/_lib.ts`, `apps/web/src/app/api/tickets/[id]/attachments/route.ts`, `apps/web/src/app/api/tickets/[id]/attachments/[attachmentId]/route.ts`, `apps/web/src/hooks/useTickets.ts`, `apps/web/src/components/tickets/TicketDetailsPanel.tsx`, and `e2e/tickets.spec.ts`. Validation: web typecheck passed; the Playwright triage-dialog assertion for the stable `href` passed on mock auth (port 3002); full `pnpm build` passed. Committed as `b6874409` and pushed to `main` for Vercel deployment.

### In Progress

None.

### Deferred

- [ ] Remove the legacy Tickets tab from super-admin Task Management - retained for backward compatibility with `/super-admin/tasks?tab=tickets`; reconsider after existing bookmarks and notifications have aged out.
- [ ] Update the stale IT-handler steps in `e2e/tickets.spec.ts` - the test still clicks a "Manage IT Handlers" button on `/admin/employee-management`, but the UI now links to `?tab=it-handlers`, so the test times out after the triage assertions pass; unrelated to the 2026-12-02 attachment fix. Resume when the IT-handlers tab flow is next touched.
- [ ] AI Ticket Copilot phase 1 (foundation): add the `ticket_ai_suggestions` migration, the Inngest event and function, `packages/ai` ticket triage, redaction, the feature-area code map, and creation triggers behind `TICKET_AI_ENABLED` - awaiting plan approval; resume when the plan is approved.
- [ ] AI Ticket Copilot phase 2 (review UI): add the super-admin suggestion APIs, the suggestion card with Copy prompt, Apply, Regenerate, and Dismiss, the list badge, and the optimistic-UI doc rows - depends on phase 1.
- [ ] AI Ticket Copilot phase 3 (duplicates and similar resolved tickets via full-text search) - depends on phase 1.
- [ ] AI Ticket Copilot later options (screenshot vision, embeddings, HR policy RAG, posting the reply as a comment, Telegram DM, GitHub issue or Copilot coding agent handoff) - out of v1 scope by product-owner choice on 2026-12-02 (panel-only delivery, suggest-only autonomy); reconsider after the v1 pilot.

### Skipped

None.

### Blocked

None.

## Session History

- 2026-12-02: Production verification (`verify-production` skill; live deployment `dpl_BZ9MJGnUt6yUSxfW5JSWAF4U8Dh1` = `b13e8111`), with owner-approved writes:
  - Resolved the "Feature Request: Ad Spend" (`aa63f8b4`) and "Feature Request: Marketing Report" (`1e9a4490`) tickets with shared resolution summaries via service-role PATCH guarded on `status=in_progress`, and inserted the submitter "Your ticket was updated" in-app notifications. No email/Telegram DM notification was sent, and no `logActivity` entry was written; the `handle_audit_log` trigger captured the change.
  - The trigger queued `resolved` outbox events with `resolutionSummary`. The direct Inngest send returned 401 with the local event key, so the 10-minute sweep delivered both posts to Ticket Progress Feed (`sent`, 1 attempt, 03:50 UTC). Neither ticket was forum-created, so no `resolution_reply` was expected.
  - The `/api/tickets/[id]/attachments/[attachmentId]` probe returned 401 (route deployed).
  - Production has no LinkedIn/TikTok `marketing_platforms` rows yet; they are created on the first Ad Spend page load.
  - Follow-up: refresh `INNGEST_EVENT_KEY` in `apps/web/.env.local.prodops`.
- 2026-12-02: Added opt-in Telegram sharing of IT resolution summaries, replacing the earlier "never posts resolution_summary" behaviour only for opted-in resolutions. Production migration `20261202000001` was applied with explicit approval (workflow run `46802124311`). Added a stale-tab compatibility alias for attachment links. Next: the "Feature Request: Marketing Report" ticket (LinkedIn, TikTok, and SEO report types) is waiting on the attached framework PDF/PNG, which only exists in production Storage.
- 2026-12-02: Fixed expired attachment links (stable redirect route) and delivered the "Feature Request: Ad Spend" ticket (LinkedIn and TikTok manual-entry tabs, commit `b8e6d7aa`). Full `pnpm build` passed, and the focused Playwright specs passed except the pre-existing stale IT-handler steps. There were no migrations. Confirmed that the Telegram Ticket Progress Feed posts only the reference, title, category, area, and time for IT status milestones, never `resolution_summary`.
- 2026-12-02: Mapped the current ticket lifecycle: web form and Telegram `/ticket` intake, super-admin notification, Telegram outbox, and manual triage in `/super-admin/tickets`. Confirmed that n8n has no ticket workflow and that no AI is applied to tickets. With the product owner, chose IT and HR scope (HR redacted, no coding prompt for HR), panel-only delivery, and suggest-only autonomy. Wrote `ai-ticket-copilot-plan.md` with an Inngest-triggered design. No code or database changes. Open risk: company approval for sending redacted HR text to OpenAI.

- 2026-10-12: Found that admin already had a Tickets sidebar entry, while super-admin could reach intake only through a tab under Task Management. Added a dedicated super-admin route and sidebar entry, kept the legacy tab compatible, and updated notification links. Validation passed with 13 focused Sidebar tests and `pnpm build`; the generated route manifest includes `/super-admin/tickets`. The migration gate found no migration changes, so no database environment was touched.
