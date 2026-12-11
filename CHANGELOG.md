# Changelog

All notable changes to the Control Hub HR Portal are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

---

## [Unreleased]

### Added

- **Unified RAG assistant: retrieval index and answer store (schema only)** — Two migrations add the database side of the unified AI assistant; no route uses them yet. Meeting notes get a server-only chunk index (`bsb_note_chunks`, `bsb_note_index_state`) with a `content_revision` per note, and knowledge chunks get a full-text index. `match_unified_chunks` fuses vector and full-text search (reciprocal rank fusion) across both, and two catalog functions list note titles and resolve them for summaries; all are service-role only. Answers live in tables no role can read directly: they are written through `persist_unified_turn_answer`, which locks the notes it used and stores a redaction marker if any changed, and read through `read_unified_turn_answers`, which redacts answers whose notes are no longer eligible. A note that is revoked, edited, deleted or expires has its chunks deleted and its answers purged (triggers plus `sweep_ineligible_bsb_content`), answers in threads deleted more than 7 days ago are purged by `purge_deleted_thread_answers`, and turns that used meeting notes are visible to their owner only while they hold an admin role. Migrations `20261211000002`, `20261211000003`

- **UHP import: doubtful emails no longer block the import** — In the *Import contacts* dialog, an email that fails the strict check is now a warning instead of a blocker. New rows get their email cleaned first (`mailto:`, `<>` and quotes removed, only the first address kept, domain lower-cased). A flagged email shows *Check the email address* and a *Keep this email* toggle: off (the default) saves the contact without an email, on saves it as typed. Editing the email or flipping the toggle resets the row's duplicate check, which always judges the email that would actually be saved. *Import* stays enabled while emails are flagged and asks once with a summary ("N contacts will be saved without an email; M approved emails will be saved as typed"); the dialog's paste and drop are off while that prompt is open. The footer says why *Import* is disabled (for example "1 row needs attention: Add a name") or how many emails need a look, with a *Show* button that focuses the control that fixes it. A commit result now only changes the rows that were submitted. `POST /api/uhp/clients/import` accepts `emailApproved` per row, which swaps the strict email check for a relaxed one: 3–320 printable ASCII characters, one `@`, none of `<>"'`. No migration

- **UHP Outreach Tracker spreadsheet import** — The *Import contacts* dialog has a Spreadsheet tab that imports up to 50 contacts from one CSV file (5 MB maximum, no AI). Columns are mapped by their headers, and columns the importer does not use are listed as ignored. Rows then go through the same review grid, duplicate check, confirm and *Undo import* as screenshots, and saved rows are recorded with source `spreadsheet`. The tabs lock while a batch is in progress and unlock after any rejection or failure. `POST /api/uhp/clients/import/parse-sheet` reads the file on the server and shares the `bulk imports` rate limit (20/hour), so one CSV import uses two tokens. Import-dialog fixes: empty screenshots are refused in the browser, every server or network extraction failure can be retried, staging's own error text is shown, a client-detail panel that closes returns focus sensibly, an import refresh replaced by a newer one is no longer reported as failed, and the tracker list applies only the newest response. No migration
- **UHP staged-upload cleanup** — A daily cron, `/api/cron/uhp-staging-sweep`, deletes UHP screenshot uploads that were abandoned in `upload-staging` for more than 24 hours. New UHP uploads are staged under `<user id>/uhp/`, and only objects under that marker are ever deleted; other features' staged files are never touched. The route needs the `CRON_SECRET` bearer token, each run is capped, and the response, logs and audit row carry counts only. No migration and no new environment variable

- **UHP Outreach Tracker screenshot import** — Users who can add clients now see an *Import contacts* button on `/uhp/clients`. It opens a dialog where they drop or paste up to 20 chat or profile screenshots. Each screenshot is read by the existing contact extractor, three at a time, and shows its own status with Retry. Files that are too large, of an unsupported type or over the limit are listed with the reason. The rows are then reviewed in a grid: fields can be edited, low-confidence values are flagged with an icon and text, and each row is matched against existing clients. Every row gets an action (Create, Skip, Update existing, or Add as new for a same-name match), and *Open existing* opens the matched client. Batch defaults (status, client type, lead owner, source `24FC`, "Already reached out") apply to new clients. Confirm saves through the bulk import API with one batch id per dialog session, so a retry never saves a row twice. Rows the server refuses stay in the grid with the reason. Screenshots are attached to created and updated clients, including rows an earlier attempt saved before its response was lost. Rows an earlier attempt saved whose client has since been archived get no screenshot, and the panel names them. An update with nothing to fill leaves the client unchanged and attaches no screenshot; the result panel lists those contacts with the reason. The panel also shows which fields an update kept because the client already had a value, and warns when "Already reached out" was on but no outreach was logged. Editing a row's name, phone or email resets its action, and Add as new or Update must then be chosen again against the latest matches; an update never picks its target client automatically. Confirm, the screenshot attach and *Undo import* never run at the same time. *Undo import* is available for 24 hours. Review data stays in memory only; closing the dialog or tab with unconfirmed rows asks first. On close, focus returns to the *Import contacts* button. `24FC` is now a default Source option. The dialog is lazy-loaded, so the tracker's first load is unchanged

- **UHP Outreach Tracker bulk import API (backend only)** — Three routes let a user with Manage access to the Outreach Tracker import up to 50 contacts at a time: `POST /api/uhp/clients/import/check` flags rows that match existing clients (strong phone/email matches, and name-only matches that also offer *Add as new*), `POST /api/uhp/clients/import` creates, updates, or skips each row, and `DELETE /api/uhp/clients/import/[batchId]` undoes a batch within 24 hours. New rows default to Prospect with source `24FC` and outreach on; updates fill only blank phone and email fields and log no outreach activity. Undo archives the batch's created clients and removes their screenshots (not other users' attachments or field updates) and writes an audit entry per removed attachment. Commits share the `bulk imports` rate limit (20/hour). Import provenance (`import_batch_id`, `import_source`, `import_row_key` on `uhp_clients`) cannot be written directly by users, undo is a service-role-only locking function, and notes, activities and attachments cannot be added to an archived client (`20261209000001` through `20261209000003`, all additive). There is no UI yet; the import dialog follows in a separate release

- **AI assistant navigation and loading** — Admins and super admins have an AI Knowledge link beside New conversation. The star destination shows a loading shell while its route opens, and conversation history loads its independent sources concurrently.

- **BSB automatic intake and approval** — The daily scan covers two configured Google Drive folder trees, including subfolders. Eligible Docs are imported and approved after folder, exact-version, source-owner, and direct service-account access checks. The private register records automatic approval without inventing a human reviewer and shows code-only failures. Revoked Docs stay revoked. Manual import remains available; a super-admin can manage a Doc using only the service-account grant.
- **Unified AI assistant** — The header star opens one `/ai-chat` page for authorized knowledge, approved BSB notes, and 5% Reflections. Owner-scoped threads combine current and legacy conversations; approved-note passages are rechecked through the service account before being shown from history. Chatbot access defaults to super-admins only until `AI_CHAT_SUPER_ADMIN_ONLY=false` is set.
- **Shared API route wrapper and structured request logs** — `withRoute` (`apps/web/src/lib/api/route.ts`) applies the API conventions in one place: domain auth helper, Zod validation of route params, query and JSON body (400, including bodies that are not valid JSON), `HttpError` mapping, a generic logged 500, an `X-Request-Id` header (echoing a valid incoming `x-request-id`), a `Server-Timing` metric, and one JSON `api_request` log line per request (`logEvent` in `apps/web/src/lib/observability/logger.ts`). The whole tickets domain (`/api/tickets`, `[id]`, comments, attachments, assignees) runs on it; these routes select explicit columns, reject unknown `team`, `status`, `priority`, or `scope` filters with `400`, and no longer return attachments' internal storage `file_path`
- **Per-user rate limiting on costly API routes** — AI chat (60/hour), AI suggestions (30/hour; over budget, non-AI suggestions are returned instead), document extraction for expense receipts and UHP screenshots (100/hour), knowledge-source uploads (50/hour), user and reviewer invitations (100/hour), directory, expense, finance, and 5% reflection PDF exports (30 per 10 minutes), bulk imports of applications, expenses, and ad spend (20/hour), announcement reminders and UHP Telegram sends (30/hour), and upload staging (120/hour) now return `429` with a `Retry-After` header when a user exceeds their budget. Budgets are Postgres token buckets in the service-role-only `api_rate_limit_buckets` table, consumed atomically by `consume_api_rate_limit` (`20261202000006`), and store a SHA-256 digest of the user ID. The route helper is `enforceRateLimit` in `apps/web/src/lib/api/rate-limit.ts`; it allows the request if the limiter itself fails. See `docs/apps/web/api/README.md#rate-limiting`
- **Preferred names** — People can set a preferred first name (e.g. "LJ") in *Settings*, and admins can set it from the Directory's *Edit Employee Details* dialog. Casual references (directory, tickets, PA/ATS/revenue access lists, notifications, the signed-in header, and other work views) show "LJ Santos"; payroll, invoices, expenses, contracts, onboarding forms, HR exports, and audit records keep the legal name. Stored in `employees.preferred_name`, which `employee_directory.full_name` now uses (`legal_full_name` keeps the legal name) and which a trigger adds to the Telegram intake `nicknames` aliases (`20261202000002`). `GET /api/profile/preferred-name`; `PATCH /api/employees/[id]` accepts `preferred_name` from the employee themselves or an admin and syncs `user_metadata.preferred_full_name`
- **Business Second Brain (BSB)** — Admins import Google Docs by link into the *BSB Approval Register* on the AI Knowledge page (`/admin/ai-knowledge`, `/super-admin/ai-knowledge`). Each Doc is stored as a private verbatim draft and approved separately with a classification, retention rule, OpenAI as processor, and an explicit reader email list; approvals can be revoked. Approved readers (admins only) switch the chatbot to *Ask BSB* and get answers that are always an exact, cited passage from the Doc. Every question rechecks the Doc's live version and the reader's direct Drive permission; edited, deleted, revoked, unapproved or unlisted sources return a generic 404 before any model call. Docs must be shared with the BSB service account as Editor. `GET/POST/PATCH /api/bsb/sources`, `POST /api/bsb/chat`; private `bsb_okf_sources` table with no client policies and a per-user chat rate limit (`20261124000001` through `20261124000004`)
- **Termination comment** — Admins and super admins can record why a staff member or associate left (e.g. Resigned, Terminated, AWOL): an optional comment when terminating, and add, edit, or clear it later from *Edit Termination Details* on the Directory's Former tab (which now also edits the termination date). Quick-fill chips cover the common reasons. It appears as a *Reason* column on the Former tab and on the person's detail page, is cleared when they are restored or permanently deleted, and is stored in `employees.termination_reason` (`20261009000001`, `20261009000002`). It is HR-sensitive, so it is not part of the `employee_directory` view, is returned only by the admin-only directory routes, and is never written to the audit log
- **Former Employees: edit termination date and delete permanently** — Admins can correct a former employee's termination date (`PATCH /api/users/[id]` with `date_terminated`; rejects future dates and dates before the start date) and permanently delete a terminated account from the Directory's Former tab (typed `DELETE` confirmation; only a super admin can delete an admin). `DELETE /api/users/[id]/permanent` disables the login (ban + placeholder email) and calls `purge_directory_user` (`20261006000002`), which deletes personal data (contact, bank/payroll, personal documents, self-evaluations, access grants, notifications), keeps shared work such as tasks, tickets, reports, invoices and expenses attributed by name, hides a name-only stub from the directory, and clears `audit_logs` row snapshots for the purged rows. Linked records no longer block the delete. Storage objects (avatars, uploads) are not removed
- **UHP Outreach Tracker: Replied column** — A toggleable checkbox per client in the Outreach Tracker table, stored in `uhp_clients.replied` (`20261006000001`). It is a manual flag and does not feed the Replies / response-rate metrics
- **5% Reflection summary email** — The month's 5% Reflection AI summary is emailed to `FIVE_PERCENT_SUMMARY_RECIPIENTS` as soon as every expected member has submitted. If people are still missing by the month's last working day, it is sent at 18:00 Manila with whatever was submitted and a list of who is pending. Runs as the Inngest function `performance-five-percent-summary-email` (triggered by the new `performance/five-percent.submitted` event plus a daily cron), reuses the existing summary engine, and is sent once per month (tracked by the new `emailed_at` column, `20261001000001`). Admins can also send or resend it from the 5% Reflection review page (*Email Summary* button, `GET/POST /api/performance/five-percent-reflections/summary-email`); the confirmation shows who is still pending, and a manual send counts as the month's email. Preview it with `pnpm performance:preview-five-percent-email`; samples are in `docs/samples/five-percent-summary-email/`
- **UHP Outreach Tracker screenshots and weekly summary** — Upload or paste a chat screenshot in *Add client* to fill in the name and number (vision extraction via `extractContactFromImage` in `@hr-portal/ai`, sharing the receipt extractor's new `extractJsonFromImage` helper; `POST /api/uhp/clients/extract-contact`). Screenshots are stored in the private `uhp-client-attachments` bucket and can be attached to a client or a logged communication (`POST /api/uhp/clients/[id]/attachments`, signed URLs in client detail). n8n workflow `[Control Hub] UHP Outreach Weekly Summary` posts a Friday people-based summary (reached out, replied, response rate, declined, no response) from `GET/POST /api/uhp/clients/digest` (`20260930000001`)
- **EOD attachment previews for admins** — The admin EOD report modal shows image attachments as thumbnails that open in a click-to-enlarge lightbox (arrow keys / buttons step through images and PDFs); PDFs preview inline and other files open in a new tab. Backed by `GET /api/internships/[id]/logs/[logId]/attachments`, which returns freshly signed URLs
- **Marketing performance reporting** — Marketing spend tracking, organic-content reporting, ad-platform filters, report calendars, image uploads, and audit coverage; supporting schema and storage migrations (`20260812000001`, `20260814000001`, `20260909000001` through `20260916000001`)
- **PA task tracker** — Personal-assistant task workspace with access grants, lookup tables, due dates, sorting, pagination, attachments, and protected storage (`20260813000001` through `20260814232637`)
- **AI spending controls** — Provider-level spend tracking, all-time spend visibility, role-gated access, and legacy-constraint repairs (`20260828000001` through `20260828000004`)
- **Virtual Christmas tree** — Shared wish-tree experience with ornament submission, hardened role policies, realtime updates, and recursion-safe update policies (`20260911000002`, `20260912000001`, `20260915000001` through `20260915000003`)
- **Migration deployment workflow** — GitHub Actions workflow deploys migrations to staging from `dev` and production from `main`, shows pending migrations before and after deployment, and defaults manual runs to dry-run mode
- **Ticketing system** — `tickets`, `ticket_handlers`, `ticket_comments` tables; `ticket_team`, `ticket_priority`, `ticket_status` enums; `GET/POST /api/tickets`, `GET/PATCH /api/tickets/[id]`, `GET /api/tickets/assignees`, `GET/POST/DELETE /api/ticket-handlers`, `GET /api/ticket-handlers/me`; `TicketListTable`, `TicketWorkDialog`, `TicketAssignmentDialog`, `ManageTicketHandlersDialog`, `SuperAdminTicketsPanel`, ticket-badges components; `/tickets`, `/tickets/[id]` employee pages; `/admin/tickets`, `/super-admin/tickets` admin pages (`20260329000006`)
- **Checklist templates** — `checklist_templates` table; `checklist_template_flow`, `checklist_template_scope` enums; `GET/PUT /api/checklist-templates`; `ChecklistsDashboardPage`, `ChecklistManagementDialog` components; `/admin/checklists`, `/super-admin/checklists` pages (`20260329000005`)
- **AI conversation history** — `GET/POST /api/ai/conversations`, `PATCH/DELETE /api/ai/conversations/[id]`, `GET /api/ai/conversations/[id]/messages`; users can save, name, and revisit AI chat sessions
- **AI chatbot suggestions** — `GET /api/ai/suggestions`, `POST /api/ai/suggestions/click`; surfaced prompt suggestions with Google Docs live sync
- **Internship end/hire actions** — `POST /api/internships/[id]/actions`; admins can end an internship or convert associate to employee via hire action (`20260329000001`, `20260329000002`)
- **Admin banking tools** — `GET /api/admin/banking-info-status` to check payment info completion across employees; `POST /api/admin/backfill-wise-recipients` for Super Admins to backfill missing Wise recipient IDs
- **Company Pulse pages** — `/admin/company-pulse` and `/super-admin/company-pulse` pages with live company activity feed and health metrics
- **Recruitment pipeline** — `/admin/recruitment` page for job requisitions and candidate pipeline tracking (`20260329000001`, `20260329000002`)
- **Report analytics** — `/admin/reports/analytics` and `/admin/reports/compare` pages; six analytics chart components: `WeeklyTrendsChart`, `StatusBreakdownChart`, `SpendByCategoryChart`, `ROIByDepartmentChart`, `ReportMetricsChart`, `ExpenditureVsResultsChart`
- **Admin activity log** — `/admin/activity` page with role-scoped activity feed; `scope` query param added to `GET /api/audit-logs`
- **Admin onboarding detail** — `/admin/onboarding/[id]` page for per-employee onboarding profile review
- **CountBadge primitive** — `count-badge.tsx` in `packages/ui/src/primitives/`; numeric badge for unread counts with size variants; exported from `@hr-portal/ui`
- **Probation state machine** — Live API data binding on probation tracker; enhanced state machine with notification triggers (`20260327000001`)
- **Onboarding task submissions** — `submission_*` fields on `onboarding_tasks` for proof-of-completion uploads (`20260329000004`)
- **Submission notification types** — `task_submission_received`, `task_submission_reviewed` added to `notification_type` enum (`20260327000001`)
- **Offboarding tables repair** — Missing offboarding-related tables restored (`20260329000003`)
- **Offboarding API** — `GET /api/offboarding`, `PATCH/POST/PUT/DELETE /api/offboarding/[id]/tasks`; offboarding record and task management endpoints
- **Applications hire** — `POST /api/applications/[id]/hire`; convert applicant to employee via hire action
- **Health check endpoint** — `GET /api/health` for monitoring and deployment probes
- **Inngest integration** — `GET/POST/PUT /api/inngest` for background job processing via Inngest SDK
- **Cron probation check** — `GET /api/cron/probation-check` scheduled endpoint for automated probation status updates

### Changed

- **AI models moved off deprecated ids** — OpenAI shuts down `gpt-4o` and `gpt-4o-mini` on 2027-01-14, `whisper-1` on 2027-02-26, and, for `gpt-5.4-mini`, EU data residency with `fast`/`priority` service on 2027-01-11 (the repo avoids the whole `gpt-5.4`/`gpt-5.2` families as policy, a broader rule than OpenAI's cutoff), so every call now uses models with no announced deprecation: `gpt-6-luna` (classification, extraction, suggestions, short answers), `gpt-6.2-sol` (long answers, summaries, synthesis), `gpt-transcribe` for voice and call transcription, and `text-embedding-3-small` unchanged (`dimensions: 1536`). The ids live only in `AI_MODELS` (`packages/ai/src/models.ts`); scripts, Edge Functions and n8n workflows keep one local constant each, and `tests/lib/ai-model-ids.test.ts` fails on a deprecated id, a stray id, or a constant that drifts. Requests follow each model's rules: the fast model runs with `reasoning_effort: "none"` and keeps its temperature, the strong model runs at `low` reasoning and is sent no temperature, and BSB chat uses `max_completion_tokens` instead of `max_tokens`. Output caps for the strong model are raised to leave room for reasoning tokens (chat, resume evaluation and Ask AI insights, evaluation summaries). `transcribe-recording` reads and validates the JSON `text` field; a failed or malformed response is logged as a fixed code and HTTP status only and recorded as a failure, so error text is no longer saved as a transcript (and an unset `OPENAI_API_KEY` now fails the run instead of saving a placeholder). A failed summary keeps the transcript and stores no summary (`NULL`) instead of the provider's error text, with only a fixed code logged and audited (`summary_error_code`, plus `summary_http_status` when the failure had an HTTP response); the stand-up summary now uses Claude Haiku 5.5 (`claude-haiku-5-5`, the current Haiku, replacing Haiku 4.5) with `effort: "low"` and `max_tokens: 2048`, and the Messages API's `max_tokens` instead of the rejected `max_tokens_to_sample`. The summary parser joins all text blocks and accepts text only when the model finished normally (`end_turn`): a refused, cut-off (`max_tokens`, partial text discarded, so a cut-off reply stores `NULL`) or otherwise unexpected response stores no summary and logs only a fixed code. The three n8n digest workflows now name `gpt-6-luna`; the live n8n instance changes only when they are re-imported. Rotation steps: "Models" in `docs/apps/web/api/ai.md`. No migration
- **UHP Outreach Tracker: Email and Phone columns** — The client table's combined Contact column is now separate Email and Phone columns after Owner. Long emails truncate with the full address on hover. Display only; no API or database change.
- **BSB Approval Register** — Source entries now use compact responsive cards with pagination, removing the wide table scroll. Intake failures show specific parser length or passage-limit details when available.
- **BSB source privacy** — The approval register lists source metadata without note text. Draft passages load only after the reviewing admin's current direct Google Doc permission and source version are checked. Import and approval also require that admin's direct Doc access.

- **Compact filter toolbar** — The PA Task Tracker, expense ledger, expense analytics, and the four performance review screens (Monthly Self-Evaluation, Quarterly Temperature Check, Monthly Call Feedback, 5% Reflection) replace labelled filter cards with a single toolbar: filters read as their name when unset and `Name: Value` (highlighted) when set, with a Clear button only while filters are active. Shared controls live in `components/data-display/FilterControls.tsx`. Expense Export CSV / XLSX / Monthly Report are now one Export menu; expense analytics Week/Month is a toggle
- **PA Task Tracker quick add** — The 8-field Quick Add card is now a one-line composer (title, assignee, due date; Enter to add) with status and priority defaulted and Date Given set to today's local date. "Add with full details" opens the full form, managers get an "Add person…" shortcut to Grant Access in the assignee list, and the header "New Task" button was removed
- **Tour system** — Replaced TourGuideJS dependency with a custom modal-based onboarding tour system (no external dependency)
- **EmptyState consolidation** — `EmptyState` component moved to `packages/ui/src/components/empty-state.tsx`; now accepts `ReactElement` for the `icon` prop; exported from `@hr-portal/ui`
- **Auth root redirect** — Smart root (`/`) redirect consolidated to resolve correctly for all roles without intermediate flickers
- **RLS: checklist templates** — Narrowed to `admin` and `super_admin` only (previously broader)
- **RLS: admin roles simplified** — Admin-facing RLS policies streamlined across multiple tables

- **Navy & Gold design system** — Full rebrand from Titanium & Indigo to Navy & Gold (zinc palette); font changed from Inter to Source Sans 3 (body) + Lexend (headings)
- **Wise payment gateway** — `wise_payments` and `wise_payment_events` tables; `GET /api/webhooks/wise` receiver; full payment lifecycle tracking (`20260324000001`)
- **Task proofs** — `task_proofs` table; employees can upload evidence files when completing a task; Super Admins can review proofs from task detail; `GET/POST/DELETE /api/tasks/[id]/proofs` (`20260322000001`)
- **KPI scale rating** — `scale_min`/`scale_max` columns on `okr_targets` + `scale_to_okr_targets` migration; new `Scale` metric type on OKR targets with `ScaleRatingInput` UI component (`20260322000002`, `20260322000003`)
- **KPI evidence attachments** — `kpi_evidence` table; `GET/POST /api/performance/kpis/[id]/evidence`; employees upload files to support KPI measurements (`20260322000002`)
- **Announcement starring** — `announcement_stars` table with RLS; `POST /api/announcements/[id]/star` toggle; `GET /api/announcements/starred`; star counts in analytics dashboard; starred page at `/announcements/starred` (`20260321000001`)
- **Announcement archive/restore** — `POST /api/announcements/[id]/restore` restores archived announcements; admin filter by Archived status
- **Jobs archive/restore** — `GET /api/jobs/archived`; `POST /api/jobs/[id]/restore`; archived jobs page at `/admin/jobs/archived`
- **Resources archive/restore** — `POST /api/resources/[id]/restore`; archived resources page at `/admin/resources/archived`
- **CompanyPulse widget** — Dashboard widget showing live company activity feed for all users
- **Milestone banner** — `MilestoneBanner` component on employee/associate dashboards highlighting tenure and work anniversaries; `GET /api/milestones`
- **Help Center** — `/help`, `/help/invoices`, `/help/reports`, `/help/performance-reviews` pages; `HelpLink` + `SectionTooltip` components for contextual guidance throughout the app
- **Team performance view** — `/admin/performance/team` with multi-select dept/role/status filters; `GET /api/performance/team`
- **Activity/audit log** — `/super-admin/activity` page showing paginated audit trail; `GET /api/audit-logs` (super_admin only)
- **AI chat citations** — `CitationBadge`, `CitationPanel`, `CitedContent`, `TextShimmer` components; RAG responses now cite knowledge source titles; `return_source_title_from_embeddings` function (`20260319000001`)
- **Associate daily log draft/submit** — `status` column on `internship_daily_logs` (`draft`/`submitted`); interns can save drafts before submitting (`20260317000001`)
- **Forgot password flow** — `/forgot-password` page; `POST /api/auth/forgot-password`
- **Google Drive webhook** — `GET /api/webhooks/drive` receiver for real-time document sync events
- **Edge Function security hardening** — Auth validation and CORS enforcement on all 3 Supabase Edge Functions
- **Custom SMTP** — Email delivery via custom SMTP relay instead of Supabase default

### Fixed

- **Trace spans no longer carry query strings, fragments, storage object keys or secrets in URLs** — With LangWatch tracing on (`LANGWATCH_API_KEY`), every span from the Control Hub's Node.js runtime was exported with its URL as recorded: outgoing `fetch` spans (including the database's REST calls, whose filters such as `email=eq.…` and `name=ilike.*…*` sit in the query string), the incoming request target of every page and API route, Supabase Storage URLs, whose path holds the object key and so can hold an uploaded file's name, and calls whose secret sits in the path (the Telegram bot token in `api.telegram.org/bot<id>:<token>/…`, the Inngest event key in `inn.gs/e/<key>`, n8n webhook ids). All spans now pass through a redacting exporter (`apps/web/src/lib/observability/redacting-span-exporter.ts`, wired in `apps/web/src/instrumentation.ts`) before export, and it is the only way a span leaves the process: the registration passes its own span processor, which turns off `@vercel/otel`'s default exporters (see below). The exporter strips the query string, fragment and credentials from `http.url`, `url.full`, `http.target`, `url.path`, `http.referer` and `vercel.matched_path`; replaces `http.target` with the route template (`/api/employees/[id]`) when the span has a route; drops `url.query` and `url.fragment`; and finds URLs by pattern, glued to other text or protocol-relative, in span names, status messages, event and link attributes and exception messages and stack traces, not only in the URL keys; in that free text, anything query-shaped (`?name=value`, `&name=value`) becomes `?<redacted>` and a fragment after a path is dropped, even when no URL is recognized (`(/api/x?token=…)`, `//localhost/x?token=…`). It redacts a Telegram bot token (`bot<redacted>`), the Inngest event key, the id after `/webhook/`, and any path segment that looks like a token (32 or more of letters, digits, `_` and `-` that is neither a UUID nor a slug); a storage path is redacted from the first segment that could be an object key (`/storage/v1/object/sign/<redacted>`, `/storage/v1/object/avatars/<redacted>`), so on signed, public, authenticated, info, upload and image-render routes the bucket name is redacted too. A URL value it cannot parse becomes `<redacted>`. Spans keep their host, method, path, status and timing; UUIDs and ordinary slugs in paths are kept. It applies whatever `LANGWATCH_CAPTURE_CONTENT` is set to. **Lost:** `@vercel/otel`'s default `auto` exporters write the original span, which cannot be redacted, so Vercel's own trace export (Vercel Observability traces and trace drains), the `VERCEL_OTEL_ENDPOINTS` local collector and an `OTEL_EXPORTER_OTLP_*` collector no longer receive this app's spans; only LangWatch does. Traces already stored in LangWatch are not changed. No migration
- **AI chat traces no longer record conversations by default** — When LangWatch tracing is on (`LANGWATCH_API_KEY`), `POST /api/ai/chat` used to record the question, the search query, the text and titles of every retrieved source (including admin-only knowledge), the full prompt and the answer on its trace spans, in a store outside the database's access rules. The spans now carry metadata only: user and conversation ids, role, access levels, model, token usage, complexity, outcome, character and message counts, and each match's source id, chunk number and similarity. Values that come from the model, the provider or the database are checked before they are recorded, and when an embedding, retrieval or generation call fails, the span records a fixed message and, at most, an allow-listed error class name instead of the provider's message and stack, which can quote the prompt or the answer. Content is recorded again only when the server variable `LANGWATCH_CAPTURE_CONTENT` is exactly `true`; with it on, anyone who can open the LangWatch project can read the recorded content, including admin-only knowledge. Nothing the client sees and nothing saved in `ai_messages` changes. Traces already stored in LangWatch are not deleted. No migration
- **The AI assistant no longer answers from a shared answer cache** — `POST /api/ai/chat` (and so the unified `/ai-chat` page) used to reuse a stored answer when a new question looked similar enough to an earlier one. That design allowed one person's answer to be shown to another person, an answer to outlive an edit of its source for up to 7 days, and a follow-up to receive another conversation's answer. Every question is now retrieved from the current knowledge base and generated fresh, and deleting a source no longer touches the cache table. A repeated question is generated again instead of reused. Nothing reads or writes the cache table now; its two database functions are removed in a follow-up migration. No migration in this change
- **AI chat writes only to the caller's own conversations** — `POST /api/ai/chat` saved messages and renamed the title of whatever `conversationId` the client sent, using the service role. Because the unified assistant replays a conversation's recent messages as model history, a direct call could plant text in another user's conversation. The route now returns `404` for a conversation the caller does not own, or one that was deleted, before any model call or write, and saves messages and the default-title rename with the caller's own session, so the existing `ai_messages` / `ai_conversations` policies re-check every write. `POST /api/ai/suggestions/click` now records a `conversationId` in its audit entry only when the caller owns that conversation (otherwise `null`; the click is still recorded). No migration
- **AI extraction errors no longer quote model output** — When the contact (UHP screenshots), receipt (expenses) or project-intake extractor received malformed JSON from the model, its error message included the start of that output, and the UHP contact route logged the message. Those errors now keep only the parser's error type, so contact, receipt and intake data cannot reach server logs this way. The response shapes are unchanged; the error text `/api/expenses/extract` returns for a malformed model response is now the fixed message
- **AI assistant database functions are server-only** — The knowledge-retrieval, answer-cache and knowledge-version database functions can now be called only by the server (`20261210000001`). An unused older overload of the retrieval function was removed. No app or UI change
- **Admin-level AI knowledge is enforced in the database** — Knowledge sources marked admin-level, their chunks, and stored knowledge files are now restricted at the database level as well as in the app. Roles other than admin and super_admin read only active, all-level sources and their chunks. The `ai-knowledge` bucket is server-only for reads; the app already reads it only through the server (`20261210000002`, policy-only)
- **Internship log, project documentation and expense receipt files are bound to their record** — Daily-log attachments, project documentation files and expense receipt previews are signed or removed only when the stored key sits in the record's own folder (`<internship id>/<log id>/<file>`, `<project id>/<submitter id>/<file>`, `<employee id>/other/<file>` for a document owned by the entry's employee). A daily-log file still listed by another log is kept. The receipt processing job reads the key from the expense entry. Database triggers check the key format on writes made with a user session to daily logs, employee documents and expense entries; daily-log links must be http(s). Direct client inserts and updates on project documentation, and direct intern updates and deletes of their own daily logs, are removed; these writes go through the API (`20261209000007`). Expense entries whose receipt is not in the employee's own receipt folder, including imported entries, show no receipt link, and daily-log attachments without a valid link are no longer shown as links
- **Employee document references are bound to their owner** — An invoice can reference only a document that belongs to the invoice's employee and is stored in that employee's folder, checked when the invoice is created and again before its document is previewed or read for extraction (`resolveOwnedEmployeeDocument` in `apps/web/src/lib/storage/employee-document.server.ts`). Employee document keys are validated against the exact `<employee id>/<document type>/<file>` format (`isEmployeeDocumentKey`). Marketing content-image previews accept the same exact `<owner id>/<image id>.<ext>` format as deletes, within the caller's own folder unless they are an admin. No migration
- **Project documentation storage is server-only** — Signed-in users no longer have direct storage access to the `project-documentations` bucket; project documents are uploaded, opened and removed only through the project documentation API, which checks project access first (`20261209000006`, policy-only)
- **Attachment and evidence files are bound to their record** — PA task attachments, KPI evidence and OKR target evidence store files under a key the server generates from the record (`buildRecordStorageKey` / `isRecordStorageKey` in `apps/web/src/lib/storage/record-storage-key.ts`). JSON requests create links and notes only; PA task attachment and OKR target evidence files are uploaded as multipart, and KPI evidence has no file upload. Stored keys are checked against the record before a link is signed or a file is removed, and a file still referenced by another row is kept. The KPI evidence list follows the same owner-or-admin read rule as OKR target evidence. Rows in these tables are now inserted and updated, and files in their buckets uploaded and removed, only through the API (`20261209000005`, policy-only); read access and row delete rules are unchanged
- **Security: staged upload references are checked against the exact key format** — `resolveStagedFormData` reads and then deletes staged files with the service-role client. Before, it accepted any reference that started with the caller's `<user id>/` and did not contain `..`. It now accepts only a key the staging route could have issued to the caller: `<user id>[/uhp]/<lowercase v4 uuid>-<1–120 chars of [A-Za-z0-9._-]>` (the UUID part is `[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}`, the form `crypto.randomUUID()` issues) (`isIssuedStagedKey` in `apps/web/src/lib/storage/upload-staging.ts`, shared with the issuer's `buildStagedKey`). Encoded, backslash, `./` or empty-segment forms are rejected. All references in a request are checked before any download or delete, so one bad reference makes no storage call at all. The file-name sanitizer now also collapses `..` runs, so a file such as `report..pdf` no longer produces a key that the server rejects

- **Audit writes that failed silently, and the public applications rate limit that never applied** — Several service-role audit writes were rejected by `audit_logs` (missing `operation`, a label or comma-joined list instead of a row ID, a non-UUID `system` actor, a column that does not exist) and the error was discarded, so the rows were never recorded. The Wise webhook, the ATS resume evaluation, the public job application, the AI knowledge-source embedding and recording transcription functions, and the scheduled edge functions (notification and soft-delete cleanup, late reports, evaluation cadence, intern EOD and weekly summaries, payroll reminder, announcements and resources lifecycle) now write valid rows, and every audit write in the Control Hub routes that ignored its result now logs failures as `[audit] write failed` with the action, table and error code only (never the message or any values). Job-level events use a per-run ID with the old label in `metadata.run_key`; edge audit rows now also fill `action` and `metadata`, which makes the probation-check same-day idempotency check work. Names, emails and IPs are no longer stored in audit metadata for these events. `POST /api/applications` counted `audit_logs` rows through a column that does not exist, so its 3 per email and 10 per IP hourly limits never applied; it now uses the shared `consume_api_rate_limit` buckets with HMAC-hashed subjects, returns `429` with `Retry-After` when limited, and returns `503` if the limiter is unavailable (it fails closed). No migration

- **Signed-in users could forge audit log entries** — Any signed-in user could insert an audit row with any actor or timestamp. Users can now insert only rows attributed to themselves, timestamped within the last 5 minutes and never in the future. As defense in depth, client roles also lose the default table grants they never needed (RLS already blocked their updates and deletes, but not `TRUNCATE`): `anon` has no access and `authenticated` keeps only `SELECT` (admins) and `INSERT`. Server, background and trigger writers are unaffected (`20261209000004`)

- **UHP Outreach Tracker: read-only workspace users could write clients** — Read-only UHP workspace users can no longer create or edit clients, activities, notes or screenshots; the eight write routes return `403` and the Outreach Tracker hides or disables Add client, edit, note, activity and screenshot controls for them. Workspace sessions were already blocked by middleware, so this is a second layer of defense. No migration

- **Finance conflict errors could expose database internals** — Expense decisions and matching, finance report snapshots, finance review, and Wise batch creation returned any database error message as `409`. Only rules raised by the finance functions (`RAISE EXCEPTION`, SQLSTATE `P0001`) keep their message now; other database errors return a generic message and are logged server-side (`rpcErrorResponse` in `apps/web/src/lib/api/responses.ts`)
- **Malformed request bodies returned 500** — Every API handler now answers a body that is not valid JSON with `400`: 126 handlers that validate with Zod return their normal validation error, and the rest (profile change requests, reports, KPI entries, user metadata, leaderboard preferences, resource rejection and folders, and the Mux and Telegram webhooks) return `Invalid JSON body`. An empty body sent to leaderboard preferences previously cleared the saved preference
- **Document records accepted any column** — `POST /api/documents` copied the request body into the insert. It now accepts only the document metadata, and the file path must be inside the employee's own storage folder
- **Export errors opened raw JSON in a tab** — The Expense Desk export, the expense import templates, the monthly expense report, and the finance *Download CSV* and *Download current PDF* now download in the page (`downloadFromApi` in `apps/web/src/lib/download.ts`) and show failures, such as the new export rate limit, as a toast or an inline message. The directory export toast now includes the server's reason
- **Mock auth could be enabled in production middleware** — `NEXT_PUBLIC_ENABLE_MOCK_AUTH` is now ignored by `apps/web/middleware.ts` in production builds, as it already was by the client auth gates
- **API search filters could be widened or broken by user input** — About 17 list endpoints (announcements, applications, collections, employees, jobs, onboarding profiles, PA tasks, reports, resources, tasks, tickets, UHP clients) inserted the raw `search` text into a Supabase `.or()` filter, usually through the service-role client. A search such as `x%,id.not.is.null` returned every row, and a comma or parenthesis caused a 500. Values are now quoted with `buildIlikeAnyFilter` / `quotePostgrestValue` (`apps/web/src/lib/api/postgrest-filter.ts`), as are the `country_code` filter on `/api/banks` and the UHP outreach date range. Normal searches return the same rows (checked against local PostgREST)
- **API responses exposed database error messages** — 45 failure paths in the projects, milestones, backlog, checklist, weekly-commitments, leaderboard, badges, mastery, and admin projects-overview routes returned the raw PostgreSQL/PostgREST message to the browser. They now return a short "Failed to …" message and log the error code and message server-side through `internalErrorResponse` (`apps/web/src/lib/api/responses.ts`), which omits `details` because it can contain row values
- **Department and division creation accepted any column** — `POST /api/departments` and `POST /api/divisions` copied the unvalidated request body into the insert, so a caller could set `id`, `created_by`, or timestamps. Both now use strict Zod schemas (name up to 150 characters, optional description, and `head_id` for departments), reject unknown fields with 400, and return 400 instead of 500 for malformed JSON — The `users_update_self_policy` RLS policy let any signed-in user update every column of their own `public.users` row, including `role`, `status`, and `account_kind`, with a direct database API call. The policy is dropped; self-service changes already go through server routes with the service-role client, and admin edits use `users_update_admin_policy` (`20261202000003`). Covered by the new RLS tests (`pnpm test:rls`)
- **Invoice decision notes and workspace permission accessibility** — The *Decision notes* box in the Staff Payments invoice review announced its character counter as part of its name ("Decision notes 0/5000"), which changed on every keystroke; it now has a stable label. The per-workspace *Read-only / Can write* permission in Account Inventory's workspace invitation now uses the shared Select instead of a raw browser dropdown
- **BSB approval errors and edited Docs** — Approving a BSB source now says which live check failed (Doc no longer reachable, Doc edited since import, service account cannot read the sharing list, or which reader emails lack direct access) instead of one generic message. An edited Doc can be re-imported from its register row (*Re-import*); re-importing an approved or revoked Doc takes a fresh snapshot and returns it to an unpublished draft until it is approved again, and is recorded in `audit_logs` (`bsb_source_reimported_to_draft`)
- **Evaluation summaries always reported 0 intern submissions** — The AI summary sorted submissions into Employees/Interns by searching `department_role` for "associate", but that field holds the department name, so associates with a department always counted as employees. Cohorts now come from the submitter's account role (`users.role`), and user IDs are stripped before the prompt. This applies to all four evaluation forms; existing summaries show as stale until they are regenerated
- **UHP "Could not add client" error** — Adding a client saved it on the server, then crashed resetting the form (`event.currentTarget` is null after an `await`), rolled the row back, and showed an error, so users retried and created duplicates. The form is now reset through a ref. The tracker is renamed **Outreach Tracker** and also gains: duplicate detection on create (name, email, or phone across formats; 409 with an "Add anyway" override), an "already reached out" option that logs the initial outbound activity so it counts toward outreach attempts, week/month/quarter metric periods, editable client type (adds UHP Founders Health Audit, Member, Client), and client deletion
- **Navigation no longer reloads the whole portal** — Header Activities links, Call with Steven, empty-state and help links, and Information Hub / Resources / Announcements / Reports row clicks used full page loads (`<a href>` / `window.location`), remounting the sidebar and re-running the auth gate. All routes that show the sidebar now sit under one `(app)` layout with a single persistent `AppShell` (replacing the separate admin and self-service shells), including `/uhp/*`, `/crm`, `/marketing/ad-spend`, `/revenue-forecast`, and `/booking/steven`; `@hr-portal/ui` gains `AppLink`/`LinkProvider` so shared components navigate via `next/link`
- **Admin EOD attachment links** — The admin EOD modal linked uploaded attachments to raw storage paths (logs are loaded via realtime, which carries no signed URLs), so files from the private bucket could not be opened; it now fetches signed URLs when a report is opened
- **File uploads over 4.5 MB failing across the portal** — Vercel rejects function request bodies above 4.5 MB, so attachments that forms advertised as allowed (10 MB) failed with a generic error; first reported on associate EOD submissions. Files now upload from the browser to a private `upload-staging` bucket via signed URLs (`POST /api/uploads/staging`), and the receiving route swaps the reference back into a `File` (`resolveStagedFormData`) before its existing validation runs. Covers EOD logs, tickets, PA tasks, announcements, documents, onboarding documents, OKR evidence, expenses (extract/ingest/import), resources, project documentation, AI knowledge sources, resume bulk import, marketing content images, and avatars (`20260926000001`)
- **EOD attachment types** — The EOD form now restricts selection to supported types and names rejected files instead of failing on submit; `.doc`/`.docx` files with an empty browser MIME type are accepted by extension; retained attachments are limited to the log's own internship
- **Careers resume limit** — Public careers form limit lowered from 5 MB to 4 MB (below the platform body limit) and now shows an error instead of silently ignoring oversized files
- **Marketing schema preservation** — Kept established marketing tables and platform data intact during report-context normalization (`20260916000001`)
- **Christmas tree access policies** — Hardened ornament access controls and resolved recursive update-policy behavior (`20260912000001`, `20260915000002`, `20260915000003`)
- `fix(api)`: Use `supabaseAdmin` for all DB operations in POST routes (invoices, OKRs, KPIs, reports) to prevent nested RLS failures
- `fix(api)`: Use admin client for DB operations to bypass nested RLS failures
- `fix(db)`: Update offboarding and onboarding RLS policies to use consolidated role enum (`20260227000002`)

### Removed

- **AI answer-cache table** — The `query_cache` table is dropped (`20261211000001_drop_query_cache_table.sql`), approved by the product owner. It held stored answers for the answer cache that the AI assistant no longer uses, and nothing has read or written it since. Its trigger, policy and indexes go with it; the shared `handle_updated_at()` function is kept. The migration fails instead of cascading if anything depends on the table
- **AI answer-cache database functions** — `match_query_cache` and `increment_cache_hit_count` are dropped (`20261210000003_drop_ai_answer_cache_functions.sql`). Nothing has called them since the AI assistant stopped answering from a shared answer cache. The migration is function-only: the `query_cache` table, its trigger, policy and indexes are unchanged, and the table stays frozen and unread until the product owner approves dropping it. Nothing else depended on either function
- **Unused public-site components and dependencies** — Deleted 31 pre-rebrand `apps/www` components and helpers that nothing imported (old about, team, home and contact sections, `CardSwap`, unused `ui/*` primitives, unused rebrand pieces, `lib/query-keys.ts`) and the placeholder CEO message, mission, vision, and map URL that only they used. `@hr-portal/ui` now declares the Radix, `class-variance-authority`, `clsx`, `lucide-react`, and `tailwind-merge` packages it imports instead of relying on the apps' copies (this also restores `@radix-ui/react-switch`, which the `radix-ui` removal had dropped from the lockfile). Removed the unused `@sjmc11/tourguidejs`, `@sparticuz/chromium` and `currency.js` (Control Hub) and `radix-ui` and `shadcn` (public site) dependencies, and the empty `@hr-portal/auth` package. The stale `apps/graphify-out/` cache is no longer tracked
- **Unused Control Hub code** — Deleted 17 files with no importers: the unused Wise `executePayroll` server action and its `wise.schema.ts`, `ManageTicketHandlersDialog`, `useDeleteAnnouncement`, `useKnowledgeVersions`, `hooks/queries/useResources`, `lib/notifications/create.ts` (superseded by `create-notification.ts`), `api/users/_department.ts`, `auth.schema.ts`, `document.schema.ts`, the `DataTable` component family, and `SkeletonCard`/`SkeletonTable`. Also removed the unused error-code registry in `lib/errors.ts` (`ErrorCode`, `apiError`, `getUserMessage`), whose response shape did not match the API's `{ error }` contract
- **Calendar** (`/calendar`) — Page and all related API routes removed
- **Leave Requests** (`/leave`) — Leave request feature and all related API routes removed
- **Company Events** — Removed from dashboard and sidebar navigation

### Changed

- **Package READMEs** — README.md for `@hr-portal/ai`, `@hr-portal/auth`, `@hr-portal/config`, `@hr-portal/database`, `@hr-portal/ui`
- **Report hierarchy** — `parent_report_id`, `report_group`, `hierarchy_path` columns on `reports`; `get_report_children()`, `get_report_tree()` functions; `root_reports` view (`20260227000010`)
- **Knowledge versioning** — `knowledge_source_versions` table with auto-snapshot trigger on update; `get_knowledge_source_versions()`, `restore_knowledge_source_version()` functions (`20260227000011`)
- **Resource categories table** — `resource_categories` table replacing static enum; hierarchical with `parent_id`, seed data for 10 categories; `get_resource_category_tree()` function (`20260227000012`)
- **Associate self-init policies** — `internships_insert_self_policy` and `internships_update_self_policy` RLS policies allowing interns to create/update their own internship record (`20260227000013`)
- **Notifications system** — `notifications` table with `notification_type` enum (11 types), 5 RLS policies, deep-link support (`20260227000001`)
- **User role metadata** — `user_role_metadata` and `role_kpi_entries` tables for role-specific KPI tracking with self-management + admin-read RLS (`20260228000004`)
- **Task tags & categories** — `category` (text) and `tags` (text[]) columns on `tasks` with GIN index (`20260228000005`)
- **Resource access levels** — `resource_access_level` enum (`full`, `view_only`), `access_level` column on `resources` (`20260228000006`)
- **OKR/KPI automation** — `progress_pct` generated column on `kpis`, `calculate_okr_progress()` function with auto-update trigger on `okrs` (`20260228000003`)
- **Employee directory view** — `employee_directory` view joining users, employees, and active internships (`20260228000001`)
- **Performance summary view** — `individual_performance_summary` view aggregating KPIs, OKRs, and reviews per employee (`20260228000002`)
- **Phone country codes** — `contact_country_code`, `emergency_contact_country_code`, `payment_phone_country_code` on `onboarding_profiles` (`20260227000003`)
- **Audit log normalization** — `action` and `metadata` columns on `audit_logs` for Edge Function context (`20260227000001`)
- **Agent Guidelines** — `docs/AGENT-GUIDELINES.md` with clean code, doc hygiene, and self-review standards
- **Documentation plan** — `docs/DOCUMENTATION-PLAN.md` with phased plan for comprehensive docs
- **API Reference Index** — `docs/api/README.md` listing all 108 HTTP handlers across 16 domains
- **Component Reference Index** — `docs/components/README.md` listing all primitives and composites
- **Documentation Hub** — `docs/README.md` audience-segmented entry point
- **ADR-005** — Resource categories: enum-to-table migration for dynamic category management
- **ADR-006** — Knowledge base versioning strategy with auto-snapshot triggers

### Fixed

- `fix(api)`: Use `supabaseAdmin` for all DB operations in POST routes (invoices, OKRs, KPIs, reports) to prevent nested RLS failures
- `fix(api)`: Use admin client for DB operations to bypass nested RLS failures
- `fix(db)`: Update offboarding and onboarding RLS policies to use consolidated role enum (`20260227000002`)

### Changed

- `chore(deps)`: Update package dependencies and extend Tailwind config with new design tokens (semantic colors, animations, sidebar spacing)
- `chore(db)`: Regenerate TypeScript database types reflecting notifications, task_tags, resource_categories, and role_metadata
- `chore(db)`: Renumber `fx_rates` and `bank_registry` migration files from `20260227000006/7` to `20260227000004/5`
- `chore`: Add `.env.example` to `.gitignore`

---

## [0.9.0] — 2026-02-24

### Added

- **Standup Recordings** — `POST /api/standups/upload` with storage and transcription trigger
- **AI Policy Assistant** — RAG-powered chat with Claude, knowledge source CRUD, embedding generation
- **Realtime subscriptions** — 7 hooks for live updates (onboarding approvals, associate logs, tasks, reports, performance, probation, internships)
- **User Management** — invite flow, onboarding approval, employee/associate record assignment
- **Webhook receiver** — `POST /api/webhooks/n8n` with HMAC/Bearer/secret auth

### Changed

- Consolidated role system — added `super_admin` to DB enum, unified role mapping (ADR-001)
- All role-gated routes now use helper functions (`isAnnouncementAdmin`, `isResourceAdmin`, etc.)

---

## [0.8.0] — 2026-02-20

### Added

- **Performance module** — cycles, OKRs, KPIs, reviews with admin and employee views
- **Internship module** — internship management, daily logs, supervisor approval
- **Probation tracker** — `GET /api/probation` with employee details, OKRs, KPIs, document counts

---

## [0.7.0] — 2026-02-17

### Added

- **Announcements** — full lifecycle: create, target, publish, pin, archive, comments, attachments, analytics (10+ endpoints)
- **Resources & Collections** — CRUD, feed, search, bookmarks, featured, bulk upload, download, analytics (20+ endpoints)
- Information Hub pages combining announcements + resources with category browsing

### Fixed

- Resources schema fixes (`expires_at`, `excerpt` columns)

---

## [0.6.0] — 2026-02-14

### Added

- **Reports** — weekly report creation, submission, approval workflow with metrics
- **Tasks** — task CRUD, assignment, comments, status transitions
- **Invoices** — invoice creation, submission, approval workflow with line items
- Report analytics and comparison views (admin)
- Optimistic updates for resource featured toggle and task status

---

## [0.5.0] — 2026-02-10

### Added

- **Onboarding** — credential-first 4-step wizard (personal → payment → documents → review)
- Admin onboarding management: profile list, detail view, approval/rejection
- Onboarding document upload with signed preview URLs
- `docs/credentials-first-onboarding-flow.md` — full architecture documentation

---

## [0.4.0] — 2026-02-07

### Added

- **Employee & Document APIs** — CRUD with RLS, document upload to Supabase Storage, signed download URLs
- **Department API** — list and create with pagination
- Skeleton loading and EmptyState fallback patterns across all pages
- PasswordInput primitive with show/hide toggle
- Toast notification primitive

### Changed

- Renamed "My 201 Files" → "My Documents" across the UI

---

## [0.3.0] — 2026-02-03

### Added

- **Database schema** — Phase 1 complete: users, employees, departments, documents, audit_logs
- 26 RLS policies covering all tables
- 8 PostgreSQL helper functions (role checks, manager hierarchy, tenure, soft delete)
- Database enums: user_role (6), user_status (3), employment_type (4), work_arrangement (2), document_type (10)
- Supabase migration infrastructure with `pnpm db:migrate`

---

## [0.2.0] — 2026-01-28

### Added

- **UI component library** — 19 Radix primitives + 80 composite components across 9 domains
- Titanium & Indigo design system (Indigo-600 primary, Zinc palette, Inter font)
- TanStack Query infrastructure with query key factory pattern
- Mock authentication with 4 test accounts (employee, associate, admin, super_admin)
- All 65 UI pages built as frontend shell

---

## [0.1.0] — 2026-01-23

### Added

- Monorepo structure with pnpm workspaces
- Next.js 15 + React 19 setup with App Router
- TypeScript strict mode configuration
- Biome linting and formatting
- CI/CD pipelines (GitHub Actions: ci, deploy, playwright, security)
- Vitest + Playwright test infrastructure
- Capacitor mobile skeleton

---

*Dates are approximate, reconstructed from git history.*
