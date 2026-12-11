# Optimistic UI Rollout

> Audience: Developers and coding agents  
> Status: Adopted  
> Last updated: 2026-12-11

## Decision

Use optimistic UI for user-initiated mutations whose resulting state is deterministic, reversible, and visible in the current view. The application must show the intended state immediately, restore the previous state if the request fails, and reconcile with the server after the request settles.

Do not treat a loading spinner as optimistic UI. A pending indicator may accompany an optimistic update, but it must not delay the visible state change.

## Standard mutation contract

TanStack Query mutations that qualify for optimistic UI follow this sequence:

1. Declare `meta: { affects: [...] }`: every query key the mutation changes (see [Concurrent mutations](#concurrent-mutations)).
2. `onMutate`: cancel affected queries and snapshot every affected cache entry with `getQueriesData` when a query family has filtered or paginated variants.
3. Apply the deterministic cache update with `setQueryData` or `setQueriesData`.
4. `onError`: restore the snapshots through `rollbackOrRefetch`. A failed create removes only its own temporary record.
5. `onSuccess`: replace a temporary optimistic record with the server record when the mutation creates one. Write a full server response over the cache only through `installOrRefetch`.
6. `onSettled`: reconcile through `requestInvalidate` to pick up server-computed fields, ordering, counts, permissions, and concurrent edits.

Use `queryKeys` from `apps/web/src/lib/query-keys.ts`; do not introduce ad-hoc string keys. Keep the mutation in a shared hook when multiple screens use it.

### Concurrent mutations

Two optimistic mutations on the same data can overlap. For example, a user deletes A and then B before A's request returns. `cancelQueries` in `onMutate` cancels only the fetches that are already in flight. If A's `onSettled` invalidates the list while B is pending, the server response still contains B: B reappears, then disappears when B settles. A realtime event, reconnect, mount, or polling refetch during a pending mutation has the same effect, and so does restoring A's snapshot after B has changed the cache. The mutation coordinator (`apps/web/src/lib/mutation-coordinator.ts`, re-exported from `mutation-helpers.ts`) enforces these rules for one `QueryClient`:

1. **Declare what you touch.** Every mutation that changes cached data, whether optimistic or server-confirmed, sets `meta: { affects: QueryKey[] }` with the `queryKeys` it updates or invalidates. Two keys overlap when one is a prefix of the other, in either direction: `['tasks']` overlaps `['tasks', 'list', id]`, and so does the reverse. Two hooks that share a cache (for example task and project updates on `workTracker`) therefore coordinate without sharing a key.
2. **One entry point for invalidation.** Hook settle paths and realtime handlers call `requestInvalidate(queryClient, keys)`, never `invalidateQueries` directly on a key that optimistic mutations touch. With no overlapping mutation pending, it invalidates at once. Otherwise it defers the key. One `MutationCache` subscriber drains deferred keys whenever any mutation leaves `pending` (success, error, or removal), so the last overlapping mutation to finish triggers exactly one refetch, even when several settle in the same microtask. Drained keys are removed; a key that a broader drained key already covers is not invalidated twice.
3. **Settle on success and failure.** Call `requestInvalidate` in `onSettled`, or in both `onSuccess` and `onError`. A server-confirmed mutation that refreshed only in `onSuccess` would leave a deferred key from an overlapping mutation waiting; the subscriber drains it anyway, but the mutation's own failure must still reconcile.
4. **Roll back only when alone.** `rollbackOrRefetch(queryClient, affects, restore)` runs `restore` only when no other overlapping mutation is pending and no refetch is deferred for those keys. Otherwise the snapshot may predate another change, so it skips the restore and defers a refetch, which restores server truth once idle. Two failures in a row therefore end in a refetch, never in a stale snapshot. Error toasts still show.
5. **Exact inverses are always safe.** A failed create removes only its own temporary row (by its temporary id); it does not restore a list snapshot. Replacing a temporary row with the server record in `onSuccess` is also a row-level patch and is always allowed. Until the row has a server id, disable its row actions.
6. **Full responses only when idle.** A mutation whose response is a whole resource (for example a full Christmas Tree state or a preferences object) writes it with `installOrRefetch(queryClient, key, data)`. If another overlapping mutation is pending, the response may be older than that mutation's write, so it is not installed and a refetch is deferred instead.
7. **No background refetch while busy.** `createQueryClient` skips mount and reconnect refetches for a query while an overlapping mutation is pending (`refetchOnWindowFocus` is off globally). Polling queries pause their interval with `useKeysIdle(keys)`: `refetchInterval: idle ? 30_000 : false`. The hook re-renders when the pending count changes, so the interval timer is cleared and re-armed.
8. **No hand-rolled `useState` optimistic lists.** Optimistic state lives in the TanStack Query cache so these rules apply to it. A component that keeps a list in `useState` and restores a `const previous = …` copy on failure bypasses all of them.

`createOptimisticMutation` applies rules 1–4 (its `affects` defaults to its query keys). `tests/lib/optimistic-mutation-contract.test.ts` parses every file in `apps/web/src` with the TypeScript compiler and fails when an object with `onMutate` (property or method syntax) lacks `meta: { affects }` or does not call `requestInvalidate` in an inline `onSettled`, or in both `onSuccess` and `onError`. `tests/lib/optimistic-concurrency.test.ts` covers the interleavings.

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
| UHP workspace | Volume Points entries and targets live in the TanStack Query cache under `queryKeys.uhp.volumePoints()`, not component state. Client and VP creates; client status/type/activity/note changes; Replied-derived outreach-cohort stat cards (only when that client was reached in the selected period); Replied, Call, WE Form, and WE Call row toggles; client delete (after confirmation); screenshot delete (after confirmation); VP target/edit/delete changes; reusable VP standards and monthly override saves/resets (immediate totals/percentages, exact rollback, period controls locked while pending); access grant revocation. Standards never overwrite saved monthly overrides, including zero values. VP entry changes update tracked monthly chart totals optimistically with exact rollback; imported final monthly totals remain fixed and their imports are server-confirmed. The Calls card reconciles from the server after a Call toggle because its selected-period membership depends on `called_at`. Preset and custom metrics-period changes, screenshot contact extraction, screenshot uploads, and manual Telegram sends stay server-confirmed. The bulk screenshot import's duplicate check, Confirm (commit) and 24-hour Undo import are server-confirmed: the commit re-checks duplicates on the server and can return per-row conflicts, so review rows leave the grid, and the client list and metrics reload, only after the server answers; undo keeps any client someone has already worked on, so its result is known only from the response |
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
