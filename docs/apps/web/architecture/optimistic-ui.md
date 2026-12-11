# Optimistic UI Rollout

> Audience: Developers and coding agents  
> Status: Adopted  
> Last updated: 2026-12-11

## Decision

Use optimistic UI for user-initiated mutations whose resulting state is deterministic, reversible, and visible in the current view. The application must show the intended state immediately, restore the previous state if the request fails, and reconcile with the server after the request settles.

Do not treat a loading spinner as optimistic UI. A pending indicator may accompany an optimistic update, but it must not delay the visible state change.

## Standard mutation contract

TanStack Query mutations that qualify for optimistic UI follow this sequence:

1. `onMutate`: cancel affected queries and snapshot every affected cache entry with `getQueriesData` when a query family has filtered or paginated variants.
2. Apply the deterministic cache update with `setQueryData` or `setQueriesData`.
3. `onError`: restore every snapshot exactly.
4. `onSuccess`: replace a temporary optimistic record with the server record when the mutation creates one.
5. `onSettled`: invalidate the relevant query family to reconcile server-computed fields, ordering, counts, permissions, and concurrent edits.

Use `queryKeys` from `apps/web/src/lib/query-keys.ts`; do not introduce ad-hoc string keys. Keep the mutation in a shared hook when multiple screens use it.

## When to use it

Suitable interactions include:

- Read, starred, pinned, bookmarked, selected, and other local toggle state.
- Checklist completion, task status, inline edits, and list removal when the user has already confirmed the action.
- Comments, proofs, and lightweight records rendered on the current screen. Create these with a temporary client ID, then replace that item with the API response.
- Reversible membership and access changes when the current screen renders the affected list.

## When not to use it

Keep the UI server-confirmed for mutations with non-deterministic, irreversible, security-sensitive, or externally visible outcomes:

- Authentication, invitations, onboarding approval, hiring, payroll or invoice approval.
- File upload, import, OCR/parsing, bulk processing, and background jobs.
- Sending reminders or email, publishing externally visible content, and server-generated links.
- Concurrency-sensitive claims or actions whose authorization can change before the request completes.
- Onboarding document removal: it deletes the stored file, can be refused once the submission is under review, and required documents gate the onboarding checklist.

These flows should provide explicit pending progress and clear success/failure feedback instead.

## Implemented rollout

The initial rollout added optimistic updates with rollback and reconciliation to:

| Area | Mutations |
| --- | --- |
| Notifications | Mark one/all read; delete |
| Announcement experience | Star/unstar, mark read, pin, add comment |
| Information hub | Add/remove bookmark |
| Preferences | Update notification preferences. Telegram disconnect is server-confirmed because it changes an identity binding, invalidates link credentials, disables delivery, and writes an audit record. Self-service preferred-name save/clear in Settings is server-confirmed because it also syncs auth metadata (the signed-in shell name) and Telegram intake nicknames, and fans out to directory, ticket, and notification names. |
| Tasks and support | Add task/ticket comments; add/remove task proofs; task status and persisted Kanban order across task and Work Tracker views; update/delete PA tasks. Repeated moves of one card apply immediately while their PATCH requests are delivered in intent order, and stale failures cannot roll back a newer move. Parent project progress and health are server-computed and reconciled after the latest optimistic task mutation settles. Ticket triage/status updates, including the opt-in "Share resolution summary in the Telegram forum" choice when resolving an IT ticket, stay server-confirmed because they trigger externally visible Telegram posts and notifications. |
| Checklists | Employee onboarding and offboarding completion; project checklist update/delete with immediate milestone, project, and Work Tracker progress propagation |
| Wellness Bingo | Board tiles/custom habit, partner, weekly recording |
| Recruitment | Application status update and removal |
| Reports | Archive/restore and approve/reject list transitions |
| Performance | OKR, KPI, and target edits/deletes; KPI and target evidence deletion |
| Revenue forecast | Entry upsert/update/delete and goal create/delete |
| Expenses | Verification fields and deletion. Matching, leadership decisions, and submitter corrections to category, payment source, and business purpose are server-confirmed because variance computation, approver authorization, and the still-unreviewed/unmatched edit window are enforced on the server. |
| Finance redesign | Ordinary expense approval, variance sign-off, optional category budget set/clear, subscriptions (including billing-currency conversion to AUD), Wise batch creation/export/result import, Wise exception resolution, payment confirmation and expense category/payment corrections (including Finance-entered actual AUD that replaces a daily-rate estimate), billing CSV import, report drafts, property/rent/maintenance creation, property detail edits, effective-month term changes, monthly expected-rent set/clear, payment voiding, maintenance status correction, and confirmed deletes (subscriptions, unmatched expenses, rent payments, maintenance jobs, properties without rent/maintenance history, and draft report snapshots) are server-confirmed. Final report creation is paused pending the complete blocking policy. Approval and match state depend on database checks; imports, Wise verification, and FX conversion have external or partial outcomes. Property terms, rent overrides, details, and corrections require auditable database confirmation before the live register is refreshed. |
| Invoice self-service | Draft edits and confirmed invoice deletion are server-confirmed. Employees may delete their own draft, submitted, approved, or rejected invoices, while paid invoices remain protected. These actions modify auditable financial records, so the server re-checks ownership and payment status before changing the invoice table. |
| Directory | Employee edit (including the optional preferred name, which optimistically updates the row's displayed name), deactivate, and restore; termination date and comment edit on Former employees (terminate itself stays server-confirmed) |
| Work management governance | Department-lead appointments/removals, including appointments across multiple departments without changing home-department membership, project member assignments, individual and department project invitations/responses/cancellation, cross-department staffing requests/revisions/decisions, and explicit milestone completion stay server-confirmed. Staffing approval atomically activates project-department participation when needed, grants ordinary contributor access, creates the assigned task, and sends notifications; it cannot be predicted safely in the client. Ordinary task status and project-checklist changes remain optimistic and reconcile server-computed project progress. |
| Review Hub | Synthetic objective/task creates and status changes are server-confirmed because live engagement expiry and reviewer authorization can change before commit. Reviewer invitations, feedback submission, expiry, and access revocation are also server-confirmed security operations. |
| Identity governance | Leadership invitations, workforce/privileged account reclassification, and workspace-only invitations/grant changes/revocations are server-confirmed because they change authorization-adjacent identity population, production-data access, audit evidence, and visibility across workforce-derived screens. |
| UHP workspace | Client and VP creates; client status/type/activity/note changes; Replied-derived outreach-cohort stat cards (only when that client was reached in the selected period); Replied, Call, WE Form, and WE Call row toggles; client delete (after confirmation); screenshot delete (after confirmation); VP target/edit/delete changes; reusable VP standards and monthly override saves/resets (immediate totals/percentages, exact rollback, period controls locked while pending); access grant revocation. Standards never overwrite saved monthly overrides, including zero values. VP entry changes update tracked monthly chart totals optimistically with exact rollback; imported final monthly totals remain fixed and their imports are server-confirmed. The Calls card reconciles from the server after a Call toggle because its selected-period membership depends on `called_at`. Preset and custom metrics-period changes, screenshot contact extraction, screenshot uploads, and manual Telegram sends stay server-confirmed. The bulk screenshot import's duplicate check, Confirm (commit) and 24-hour Undo import are server-confirmed: the commit re-checks duplicates on the server and can return per-row conflicts, so review rows leave the grid, and the client list and metrics reload, only after the server answers; undo keeps any client someone has already worked on, so its result is known only from the response |
| Christmas Tree | Ornament placement/move/delete and wish add/edit/delete. Re-placing a removed ornament is optimistic for the ball itself, then reconciles the server-restored ornament and its preserved wishes. Saved Garland move/resize and individual Light moves are optimistic: their geometry is deterministic and reversible, with per-decoration request ordering and rollback on failure. Admin Light creation and removal are also optimistic after the placement or removal decision: a temporary bulb appears or the saved bulb disappears immediately, while server validation still controls persistence and a failure restores the prior state. New Garland creation, star enable/removal, Garland removal, cross-user ball removal, exchange-gift draws, and private delivery-detail saves remain server-confirmed because they change shared or sensitive state, require current authorization, or produce concurrency-sensitive random outcomes. |
| Onboarding checklist | Task create/edit/delete, clear, and default-template edits |
| Offboarding checklist | Task create/edit/delete, clear, default-template edits, and template application |
| Failure feedback | Offboarding task create and employee notification mark-all/delete retain optimistic rollback; failed requests now show an error toast. |
| Community recognition | Nominations, draft saves, approvals, rejections, and Telegram publication are server-confirmed. They create auditable HR records or externally visible side effects and must use current authorization and database state. |
| Reflection insights (Ask AI) | Conversation rename and delete (after confirmation) are optimistic with rollback: both are owner-only, deterministic, and reversible. Sending a question is server-confirmed streaming: the question and partial answer render locally, but the conversation cache is updated only after the server has persisted both turns, because the answer is non-deterministic, rate-limited, audited, and can fail or be stopped mid-stream. |
| Business Second Brain | Automatic folder intake and approval run as server-confirmed background jobs after checking folder membership, source version, and the service account's direct Drive access. Manual Google Doc import, source approval, and revocation are server-confirmed; ordinary admins need direct Drive access, while super-admins can use the service account's permission. The register loads metadata first, then retrieves draft passages after a server-confirmed ACL and version check. BSB chat requests are server-confirmed and currently gated to super-admins; the local question is shown while the server checks approval and source freshness before selecting a cited passage. |
| 5% Reflection commitments | Ticking a commitment done or open, archiving an overdue commitment with a reason, editing that reason, and restoring it are optimistic with rollback: each is owner-only, deterministic, and reversible, and the server is reconciled after the request settles (a server refusal such as "not past due" rolls back with a toast). The twice-weekly reminders (a scheduled background job) and the admin PDF report download are server-confirmed. |
| Unified AI chat | Opening a conversation is a cached read (`queryKeys.unifiedChat.messages(userId, context, id)`, stale time 0, 5-minute garbage collection). Every unified-chat key includes the signed-in user's id and the screen is remounted per user, so one account's list or messages are never read by another in the same tab (`AuthContext` still does not clear the cache on a sign-in as a different account: follow-up). A conversation already opened this session shows its cached messages at once and revalidates on every switch; a thread that holds BSB content is removed from the cache when it is left, picked again while open, or on unmount, so reopening it shows the skeleton and a fresh, server-redacted read instead of the cached excerpt. The list and message routes return `ownerId`, the user id the server authenticated for that request, and the query functions throw a non-retried `SessionChangedError` (shown as loading, never written to the cache) unless it equals the user id in the key; a `getSession()` read before the request only avoids sending one for the wrong account. A sign-in as another account in a second tab, even one that switches back mid-request, therefore cannot fill this account's key. Sending a question is server-confirmed streaming. The local question and partial response appear immediately, but conversation history is refreshed only after the server persists the turn in the owner's unified thread: each finished turn bumps a fetch generation (one module-scoped counter that a remount never resets, because cached reads keep their generation for the garbage-collection time), cancels any read in flight and refetches; every read records the generation it started under, and the local turns are dropped only by data from a read that started at or after the latest save, so a slow earlier read cannot remove a newer local turn. Approved BSB passages are stored only as a source and fact reference; reopening a thread rechecks approval and service-account Google access/version before the quote is shown again, and otherwise marks the answer "Source access changed". Thread rename and delete (after confirmation) are optimistic with rollback: both are owner-only, deterministic, and reversible. The conversation list is a query (`queryKeys.unifiedChat.conversations()`); rename and delete share one `mutationKey`, roll back only the affected item (the row is snapshotted after `cancelQueries` and restored by stable order, `updatedAt` descending then id, never by index; a rename that fails while its row is deleted is remembered so a later failed delete restores the original title), and the list is shown in one total order (`updatedAt` descending, then id, applied in the query's `select`, the same order a rollback uses) and refetched only when the last of them settles (`isMutating === 1` in `onSettled`), so a response computed before a later delete committed cannot bring a deleted thread back. The list does not refetch on window focus, mount or reconnect while one is in flight. A thread whose delete is pending cannot be written to (composer disabled). When a delete succeeds for the open thread, any running stream is aborted, its cached messages are dropped and a new chat starts. Deleting a thread also soft-deletes its linked knowledge and 5% Reflection conversations, so the reflection 30-day erase still applies. |
| SFO Xero connection | Connect/Reconnect (a full-page OAuth redirect), Check access, Import from Xero / Import changes, the "use this organisation in the pricing lookup" switch, and Disconnect (after confirmation; it also deletes imported Xero data) on the SFO pricing lookup are server-confirmed. They change external Xero authorization, rotate or revoke encrypted credentials, write or delete imported financial records and audit entries, change which tenant feeds the lookup, and depend on Xero's live response. |

The rollout also corrected rollback coverage in `useUpdateTask` and `useToggleResourceFeatured`: both now snapshot every matching list cache rather than only an umbrella key. Kanban task moves use the same task-cache mutation path, so cards move immediately and roll back to their prior column if the request fails.

## Remaining rollout candidates

Apply this standard when touching these surfaces, prioritizing interactions visible in the same list or detail view:

- Resource collections/categories/folders, resource archive/restore, and resource membership.
- CRM and AI-spending inline CRUD.
- Project, milestone, contributor, and link-documentation edits.
- Access-grant list changes outside the UHP workspace.

Do not add optimistic behavior mechanically. Confirm the operation meets the criteria above, identify every query variant it affects, and add an error-path test or focused manual failure check.

## Maintenance rule

Before changing a client mutation, read this document and classify it as optimistic or server-confirmed. When adding a new cross-cutting mutation pattern, changing the standard, or completing a rollout area, update this document in the same change.
