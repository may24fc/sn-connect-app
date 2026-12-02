# Tickets Task Tracker

## Current Status

Admin and super-admin ticket work now has explicit sidebar navigation. Admin HR handlers use `/admin/tickets`; super-admin intake and dispatch uses the dedicated `/super-admin/tickets` route. The older Task Management tickets tab remains available for bookmarked links, but it is no longer the only discoverable entry point. See [optimization.md](optimization.md).

An AI Ticket Copilot is planned but not yet implemented. It will automatically produce a super-admin-reviewed triage suggestion, a draft reply, and (for IT tickets) a coding-agent prompt for every new ticket. See [ai-ticket-copilot-plan.md](ai-ticket-copilot-plan.md).

## Tasks

### Done

- [x] Add dedicated super-admin ticket navigation - 2026-10-12; changed `packages/ui/src/layout/Sidebar.tsx`, `apps/web/src/app/(app)/(admin)/super-admin/tickets/page.tsx`, `apps/web/src/components/tickets/SuperAdminTicketsPanel.tsx`, and `packages/ui/src/layout/Sidebar.test.tsx`; validation: 13 Sidebar tests passed and the full monorepo production build compiled `/super-admin/tickets` successfully.
- [x] Point new-ticket notifications to the dedicated intake page - 2026-10-12; changed `apps/web/src/app/api/tickets/route.ts`; validation: static route inspection and web type checking.
- [x] Write the AI Ticket Copilot implementation plan - 2026-12-02; added `docs/features/tickets/ai-ticket-copilot-plan.md`; validation: document review against current ticket APIs, Telegram intake, Inngest client, and schema migrations.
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

- 2026-12-02: Fixed expired attachment links (stable redirect route) and delivered the "Feature Request: Ad Spend" ticket (LinkedIn and TikTok manual-entry tabs, commit `b8e6d7aa`). Full `pnpm build` passed, and the focused Playwright specs passed except the pre-existing stale IT-handler steps. There were no migrations. Confirmed that the Telegram Ticket Progress Feed posts only the reference, title, category, area, and time for IT status milestones, never `resolution_summary`.
- 2026-12-02: Mapped the current ticket lifecycle: web form and Telegram `/ticket` intake, super-admin notification, Telegram outbox, and manual triage in `/super-admin/tickets`. Confirmed that n8n has no ticket workflow and that no AI is applied to tickets. With the product owner, chose IT and HR scope (HR redacted, no coding prompt for HR), panel-only delivery, and suggest-only autonomy. Wrote `ai-ticket-copilot-plan.md` with an Inngest-triggered design. No code or database changes. Open risk: company approval for sending redacted HR text to OpenAI.

- 2026-10-12: Found that admin already had a Tickets sidebar entry, while super-admin could reach intake only through a tab under Task Management. Added a dedicated super-admin route and sidebar entry, kept the legacy tab compatible, and updated notification links. Validation passed with 13 focused Sidebar tests and `pnpm build`; the generated route manifest includes `/super-admin/tickets`. The migration gate found no migration changes, so no database environment was touched.
