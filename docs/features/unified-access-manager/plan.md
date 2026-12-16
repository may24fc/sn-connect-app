# Unified access manager: plan

Slug: `unified-access-manager` · Branch: `feat/unified-access-manager` (off `main` 457f1edb) · Planned 2026-12-15

## Context

The "Manage ad spend access" dialog makes an admin pick one platform, then grant people to it. Granting one person three platforms takes three passes. Six features have their own copy of the same "members list + directory search + Grant/Revoke" dialog, and each copy differs in small ways: errors, eligibility, 409/404 handling and audit. The owner wants one person-centric view. The admin picks a person, then ticks the scopes (platforms, modules, trackers) that person gets, and saves once. The same component serves every feature.

## Goal

One shared `AccessManagerDialog` that lists people who have access. An "Add person" picker sits above the list. On multi-scope features, each person row has a checkbox dropdown of scopes with Select all. One save sets that person's full scope set atomically. Per-scope permission flags are shown and preserved exactly.

## Acceptance criteria

1. **One component.** Ad Spend, UHP, CRM, ATS, Revenue Forecast and AI Spending all render `AccessManagerDialog`. No feature keeps its own list/search/grant markup.
2. **People-first list.** The dialog lists every person with active access, sorted by name, with `PersonIdentity` (name, email, role, position).
   - A `FilterSearchInput` filters the list client-side.
   - The empty state uses `EmptyState`.
3. **Add person.** `PersonSearchSelect` excludes people who already have access or a draft row, and applies the feature's eligibility rules. Picking a person adds a draft row at the top.
   - Multi-scope: the draft has nothing ticked, and Save stays disabled with the reason "Pick at least one platform".
   - Single-scope: the draft's Save is labelled "Grant access".
4. **Scope dropdown (multi-scope only).**
   - The trigger shows "2 of 5 platforms" (or the names when 2 or fewer).
   - The menu lists every active scope as a checkbox.
   - The first item is "Select all", which shows indeterminate when some are ticked. Ticking it selects every scope; unticking it clears them all.
   - The menu stays open while ticking.
5. **Ad Spend flags per platform.** Under each Ad Spend row, every ticked platform shows two `Checkbox`es: "Add entries" (`can_submit`) and "See overview" (`can_view_overview`).
   - A newly ticked platform defaults to both on, which is today's grant behaviour.
   - Existing rows show their stored values, including mixed and both-off rows.
6. **Nothing is widened or narrowed by accident.**
   - Opening a row and saving it without edits changes no grant row (it is a no-op).
   - Saving after one edit changes only that scope.
   - A platform is never granted unless an admin ticked it. There is no auto-grant, including for new platforms.
7. **Atomic per-person save.**
   - Multi-scope saves call one `PUT`, which runs one Postgres transaction (an RPC). The transaction inserts, soft-deletes and updates rows and writes one audit row.
   - A failure changes nothing for that person.
   - Each row saves on its own. One row failing never rolls back or blocks another row.
8. **Concurrent edits are detected.**
   - A save carries the `version` the admin loaded. If another admin changed that person since, the server returns 409, nothing is written, and the row reloads with the notice "Someone else changed Alex Rivera's access. Review it and save again."
9. **Server-confirmed.** Every grant, revoke and save is server-confirmed, following `docs/apps/web/architecture/optimistic-ui.md` L52-60 and the precedent at L83-85.
   - The row shows pending state and `invalidateAndWait` refetches before it leaves pending.
   - Success and failure toasts follow the existing copy style.
   - UHP revoke moves from optimistic (L86) to server-confirmed, and the doc's table is updated in the same PR.
10. **Guarded removal and close.**
    - "Remove all access" (row actions) opens `ConfirmActionDialog` with `confirmLabel="Remove access"`.
    - Closing the dialog with unsaved rows asks "Discard unsaved changes?" (`confirmLabel="Discard"`).
11. **Server rules are unchanged.**
    - The admin roles per feature stay as they are. Revenue Forecast remains super_admin only.
    - Target eligibility per feature stays as it is.
    - Zod validation on every new body.
    - Non-admins get 403 from the route, and RLS denies them in the database.
12. **Layout.** The dialog works at 390px: rows stack and the dropdown stays usable. There are no new console errors and no a11y violations.

## Inventory (current state)

All APIs are a single `route.ts` with GET, POST and DELETE. Writes go through the admin client after a route-level role check. Revoke is a soft delete (`deleted_at`).

| Feature | Component / caller | Scope | Flags | Admin | Eligible targets (server) | Notable |
|---|---|---|---|---|---|---|
| Ad Spend | `admin/MarketingAdSpendAccessManagerDialog.tsx`; `MarketingAdSpendDashboard.tsx:846-852`, gated by `canManageMarketingAccess`, `platforms` from dashboard state (:303, :390) | per platform (`marketing_platforms`, dynamic) | `can_submit`, `can_view_overview` per row; the UI always sends `true,true` (dialog :156-157) | admin, super_admin (`marketing/_lib.ts:6,94`) | any non-deleted user (route :134-148); UI shows employee/associate | **no unique index** (check-then-insert race, route :166-181); **no `logActivity`**; the DB audit trigger records `performed_by` NULL under service role; raw `fetch` + `useState` |
| UHP | `uhp/UhpAccessManagerDialog.tsx`; three UHP pages, gated by `isAdmin` | per module: `client_tracker`, `portal_reminders`, `volume_points` | none | admin, super_admin | employee/associate, not terminated/inactive | no 409 (a duplicate gives 500); re-grant reactivates the old row; revoke is optimistic (`useUhpAccess.ts`); no `PersonIdentity`; candidates capped at 50 |
| CRM | `admin/CrmAccessManagerDialog.tsx`; `CrmPageContent.tsx:724,760,796` (one button per tracker tab) | per tracker: `meta_leads`, `google_ads_leads`, `sn_tech_inquiries` | none | admin, super_admin | employee/associate. The Marketing-department filter is **UI only** | buttons are **not role-gated**, so non-admin grant holders see a button whose GET returns 403 |
| ATS | `admin/AtsAccessManagerDialog.tsx`; `/admin/jobs`, `/admin/recruitment` | none | `access_level='full'` | admin, super_admin | employee/associate | revoking a missing grant returns 500 |
| Revenue Forecast | `admin/RevenueForecastAccessManagerDialog.tsx`; `RevenueForecastPageContent.tsx:322` | none | `'full'` | **super_admin only** | employee/associate in the Marketing/Finance department (server-checked) | — |
| AI Spending | `admin/AiSpendingAccessManagerPanel.tsx` (panel + dialog + button); `ai-spending/page.tsx:621` | none | `'full'` | admin, super_admin | employee/associate, `status='active'` | — |
| *(PA Tasks)* | inline in `pa-tasks/page.tsx:909-1070` | none | `access_level`: member, manager or admin, set at grant and not editable afterwards | admin, super_admin, or a manager/admin grant | employee/associate | not a component today; see Open question 1 |

RLS: every grant table lets admins (super_admin for Revenue Forecast) INSERT and UPDATE under `authenticated`, and soft delete is allowed. For marketing, UPDATE uses `USING deleted_at IS NULL` and the WITH CHECK is role only (`20260812000001:247-256`). For UHP see `20260923000002:239-248`. Marketing has no SQL access helper; its flags are checked inline by exact `platform_id` match in the entry, campaign, receipt and storage policies. A row with a NULL `platform_id` grants nothing.

## Design decisions

- **Shared component.** It lives in `apps/web/src/components/access/` and is configured per feature by an adapter. Adapters live next to each feature's hooks. The shared files are:
  - `AccessManagerDialog.tsx`: shell, list, filter, add-person picker, dirty-close guard.
  - `AccessPersonRow.tsx`
  - `AccessScopeMenu.tsx`: a form-style checkbox dropdown built on the existing `DropdownMenu` + `DropdownMenuCheckboxItem` with a `Button variant="outline" size="sm"` trigger. It is not `MultiSelectFilter`, which is a filter control with no Select all (ui-consistency-audit L15).
  - `AccessScopeFlags.tsx`
  - `access-manager-model.ts`: pure functions for the effective state, the diff, dirty checks and save validation, all unit tested.

  The adapter shape:
  `{ title, description, scopeNoun, scopes?: {id,label}[], flags?: {key,label}[], eligibility: {roles, status?, excludeTerminated?, department?}, useGrants(), useSave() }`.
  With no `scopes` the feature is single-scope: there is no dropdown, Save maps to POST and Remove maps to DELETE.
- **The flags live per scope**, matching the data. A per-person flag applied to all chosen scopes would collapse mixed rows on save, which is exactly the widening and narrowing risk. Flags are shown inline under the row, not inside the dropdown: nesting interactive controls inside `DropdownMenuCheckboxItem` breaks its a11y contract.
- **Effective state = OR of duplicate active rows**, which is what the `EXISTS` policies already enforce. The UI shows the effective state. Saving collapses duplicates into one row carrying those OR'd flags. That removes duplicates without changing anyone's access.
- **The diff domain is active scopes only.**
  - Grants on soft-deleted platforms, and NULL-platform rows, are not shown, not sent and never touched.
  - Unedited rows are sent back with their loaded values. The server treats an identical pair as a no-op, including a legacy both-off pair.
  - The UI blocks *new or edited* scopes with both flags off: "Turn on at least one permission for Meta Ads, or untick it". Untouched legacy both-off rows show an amber note, "No permissions", and save unchanged.
- **The atomic save is a `SECURITY INVOKER` plpgsql RPC per multi-scope feature, called through the RLS-scoped server client. It is not SECURITY DEFINER.** RLS already lets admins insert, update and soft-delete these tables, so RLS stays the boundary, the existing audit trigger records the real `auth.uid()`, and there is no service-role path to harden. Each function:
  1. Raises `42501` unless `auth.uid()` holds the feature's admin role.
  2. Takes `pg_advisory_xact_lock(hashtextextended('<table>:' || p_user_id, 0))` to serialise saves for that person.
  3. Recomputes `version`: the md5 of the sorted `id:scope:flags` of the active in-domain rows. A mismatch returns `{error:'stale'}`.
  4. Validates every requested scope (active platform or enum value). It checks target eligibility **only when the set adds a scope**, so removing access from someone whose role has since changed still works.
  5. Diffs and writes: insert with `created_by/granted_by = auth.uid()`, soft-delete all active rows of removed scopes, update the newest row's flags where they changed, and soft-delete duplicates.
  6. Inserts one `audit_logs` row (`performed_by = auth.uid()`, which the 20261209000004 policy requires). The metadata holds scope ids and booleans only, with no names or emails.
  7. Returns `{version, grants}`.
  8. Is `REVOKE ALL FROM PUBLIC, anon` and `GRANT EXECUTE TO authenticated`, with `SET search_path = public, pg_temp`. The structure copies `disconnect_telegram_account` (`20261102000001`).

  The routes cannot do this safely on their own: PostgREST calls are separate transactions. `account-inventory/workspace-accounts/route.ts:237-265` is the non-atomic pattern to avoid.
- **Single-scope features need no migration and no API change.** Their set is one row, so the existing POST and DELETE are already single statements, and a duplicate POST returns 409. The UI treats any error as "refetch and show the server state". That covers ATS's and AI Spending's 500 on a missing-grant revoke.
- **Existing POST and DELETE stay** on every route (UHP e2e uses them, `uhp-wellness-evaluation.spec.ts:118-138`). The marketing POST maps unique violation `23505` to 409 once the index exists.
- **Eligibility in the picker.**
  - `PersonSearchSelect` gains an optional `filters` prop for the `useDirectory` filters: `status` and `department` already exist at `useDirectory.ts:9-20`.
  - It also gains an `onSelectEntry(entry)` callback, so the draft row has a name and avatar without a second fetch.
  - CRM keeps its Marketing-only picker filter, which stays UI-only today (Open question 2). Revenue Forecast keeps both its UI and server department checks.
- **CRM.** Each tracker tab keeps its button, relabelled "Manage CRM access". Every button opens the same CRM dialog with all three trackers, and the buttons are gated on `canAccessCrm`/admin so grant holders no longer see them.
- **Ad Spend decoupling.** The dialog loads its scope list (every active platform) from its own GET. It no longer takes `platforms` from dashboard state, which is the current user's visible platforms. This shrinks the overlap with the fix PR to the render site. The export name `MarketingAdSpendAccessManagerDialog` stays as a thin wrapper, so the mock in `tests/pages/sfo-performance-dashboard.test.tsx:10` keeps working.

## API contract

**New `GET` shape, multi-scope features.** These are `/api/marketing/access-grants`, `/api/uhp/access-grants` and `/api/crm/access-grants`. The new shape is opt-in through `?view=people`, so the existing per-scope GET (used by `useUhpAccess`/`useCrmAccess` until they are migrated, and by e2e) keeps working:
```jsonc
{ "data": {
  "scopes": [{ "id": "<platformId|module|tracker>", "label": "Meta Ads" }],
  "people": [{ "userId": "uuid", "fullName": "Alex Rivera", "email": "alex.rivera@example.com",
               "avatarUrl": null, "role": "employee", "position": "Analyst", "departmentName": "Marketing",
               "version": "md5hex",
               "grants": [{ "scopeId": "…", "canSubmit": true, "canViewOverview": false }] }] } }
```
`canSubmit` and `canViewOverview` appear only for marketing. They are the effective OR across duplicates.

**New `PUT` (multi-scope).** Admin only (each feature's existing `is*Admin`, giving 403), Zod `.strict()`:
```ts
// marketing
{ userId: uuid, expectedVersion: string /^[0-9a-f]{32}$/,
  grants: Array<{ platformId: uuid, canSubmit: boolean, canViewOverview: boolean }> /* ≤100, unique platformId */ }
// uhp / crm
{ userId: uuid, expectedVersion, scopes: Array<z.enum(UHP_MODULE_VALUES | CRM_TRACKER_VALUES)> /* unique */ }
```
`grants: []` or `scopes: []` removes all of that person's in-domain access.

RPC errors map to responses as follows:

| RPC result | HTTP | Message |
|---|---|---|
| `stale` | 409 | "Someone else changed this person's access. Review it and save again." |
| `unknown_scope` | 400 | |
| `ineligible_user` | 422 | "This person can't be given access." |
| `user_not_found` | 404 | |
| `42501` | 403 | |
| anything else | 500 | generic; log only the error code, never the body |

A success returns 200 `{ data: { person } }`, the refreshed row.

**Single-scope features (ATS, Revenue Forecast, AI Spending):** the existing GET, POST and DELETE are unchanged.

**RPC signatures:**
- `set_marketing_access_grants(p_user_id uuid, p_expected_version text, p_grants jsonb)`
- `set_uhp_access_grants(p_user_id uuid, p_expected_version text, p_modules text[])`
- `set_crm_access_grants(p_user_id uuid, p_expected_version text, p_trackers text[])`

Each returns jsonb.

**Hooks / keys.**
- Add `queryKeys.marketing.adSpend.accessGrants()`, and `queryKeys.uhp.accessPeople()` and `queryKeys.crm.accessPeople()` (or reuse their `accessGrants` with an `'people'` segment).
- Mutations live in shared hooks (`useMarketingAccess.ts` is new; `useUhpAccess.ts` and `useCrmAccess.ts` are extended).
- On settle they call `requestInvalidate` / `invalidateAndWait` on the people key and the feature's `access()` key. They declare no `meta.affects`, because they are server-confirmed and write no cache. `tests/lib/optimistic-mutation-contract.test.ts` must pass.

## Migrations and RLS

The RLS policies themselves are unchanged. Each migration is new and timestamped. Add them when the PR is built; never edit an applied one.

- **PR1:** `<ts>_marketing_access_grants_set_rpc.sql`
  1. **Dedupe:** for each `(user_id, platform_id)` with more than one active row, where `platform_id` is not null, update the newest row to the OR of the flags and soft-delete the others. Effective access is unchanged, because the policies already OR via `EXISTS`. `RAISE NOTICE` reports the count.
  2. Create the partial unique index `ON marketing_access_grants (user_id, platform_id) WHERE deleted_at IS NULL AND platform_id IS NOT NULL`.
  3. Create `set_marketing_access_grants`, as above.
- **PR3:** `<ts>_uhp_crm_access_grants_set_rpcs.sql` creates `set_uhp_access_grants` and `set_crm_access_grants`. Both tables already have unique indexes.
  - UHP eligibility in the RPC mirrors `user_has_uhp_module_access`: employee/associate, not terminated/inactive.
  - CRM eligibility is employee/associate.
  - CRM has no `updated_at` trigger, so the RPC sets `updated_at` itself.

**`rls` tests needed per RPC.** They prove the change red before green: run the spec before `db:migrate:local`.
- employee and associate calls are denied (`42501`), and anon cannot execute;
- admin succeeds; for Revenue Forecast the admin case is not applicable;
- a stale version is rejected and nothing is written;
- two parallel calls with the same version give exactly one success and one `stale`;
- a no-op save writes no grant row;
- (marketing) duplicates collapse with OR'd flags;
- (marketing) a legacy both-off pair is preserved;
- (marketing) rows on soft-deleted platforms and NULL-platform rows are untouched;
- one `audit_logs` row is written, with `performed_by` set to the admin;
- (marketing) the entry-insert policy honours the saved `can_submit` per platform.

## Affected files (one owner each)

**PR1: shared component + Ad Spend** (implementer owns the source; verifier owns the tests)
- New: `apps/web/src/components/access/*` (4 components + `access-manager-model.ts`), `apps/web/src/hooks/useMarketingAccess.ts`, the migration above.
- Changed:
  - `components/admin/MarketingAdSpendAccessManagerDialog.tsx`: becomes a thin adapter wrapper.
  - `components/marketing/MarketingAdSpendDashboard.tsx`: render site only; drop the `platforms` prop.
  - `app/api/marketing/access-grants/route.ts`: GET `?view=people`, PUT, 23505 mapped to 409.
  - `components/people/PersonSearchSelect.tsx`: the `filters` and `onSelectEntry` props, additive only.
  - `lib/query-keys.ts`
  - `docs/apps/web/architecture/optimistic-ui.md`: add a row.
  - `e2e/spec-map.json`
  - `CHANGELOG.md`
  - `packages/database` types, via `pnpm db:generate`.
  - `docs/features/unified-access-manager/task-tracker.md`
  - the case study `docs/case-studies/<date>-unified-access-manager/`
- Verifier:
  - `tests/components/access/access-manager-model.test.ts`
  - `tests/api/marketing-access-grants-route.test.ts`
  - `tests/rls/marketing-access-grants-set.rls.test.ts`
  - `e2e/access-manager-ad-spend.spec.ts` (ui-mocked)
  - `e2e/integration/access-manager-ad-spend.spec.ts` (real-stack; add it to `realAuthSpecs`)

**PR2: single-scope features** (UI on existing APIs)
- `AtsAccessManagerDialog.tsx`, `RevenueForecastAccessManagerDialog.tsx` and `AiSpendingAccessManagerPanel.tsx` become adapters. They keep their exported names; the AI Spending Panel/Dialog/Button exports stay.
- Their hooks (`useAtsAccess.ts`, `useRevenueForecastAccess.ts`, `useAiSpendingAccess.ts`) change only if the adapter needs a mutation wrapper.
- Verifier: `e2e/access-manager-single-scope.spec.ts` (ui-mocked, all three adapters).

**PR3: UHP + CRM (multi-scope)**
- The PR3 migration.
- `app/api/uhp/access-grants/route.ts` and `app/api/crm/access-grants/route.ts`: GET `?view=people` and PUT.
- `UhpAccessManagerDialog.tsx` and `CrmAccessManagerDialog.tsx` become adapters.
- `useUhpAccess.ts` (drop optimistic revoke) and `useCrmAccess.ts`.
- `CrmPageContent.tsx`: button label and role gate.
- `optimistic-ui.md` L86: update the row.
- Verifier: RLS tests for both RPCs, route unit tests, `e2e/access-manager-uhp-crm.spec.ts` (ui-mocked), and one real-stack spec for UHP. Re-run `uhp-wellness-evaluation.spec.ts`.

## Validation (per `AGENTS.md` "Proportional Validation", L39-48 and L135-149)

| Criterion | Layer | Evidence |
|---|---|---|
| 5, 6 (flags preserved, no-op save) | unit | `access-manager-model.test.ts`: effective-OR, diff, dirty, a both-off legacy row passes untouched, a new both-off row is blocked |
| 6, 7, 8, 11 (atomic, stale, auth) | rls | the RPC tests listed above, including the denied roles and the parallel race |
| 11 (route) | unit | route tests: 401/403, Zod rejects (duplicate ids, bad version, extra keys), RPC error mapping, no PII in `console.error` |
| 1-5, 8, 10, 12 | ui-mocked | the spec stubs GET and PUT and asserts the PUT body: Select all then untick one; a mixed-flags row renders and saves unchanged; the 409 notice; the dirty-close confirm; Remove-all confirm; 390px screenshot; `expectNoA11yViolations` |
| 7, 11 end to end | real-stack | admin grants Alex Rivera (sample employee) two platforms in one save. The employee sees those platforms as submittable (this depends on the fix PR's `canSubmit`). The employee PUT returns 403. |

- Run `pnpm test:affected`, `pnpm e2e:affected`, `pnpm test:rls` and `pnpm typecheck`.
- Spec runs before the review gate cover only the changed specs. There is one full browser pass after the reviews.

## Risks

| Risk | Mitigation |
|---|---|
| **Permission widening or narrowing on save** | Per-scope flags; effective-OR display; an untouched scope is a no-op server-side; deleted-platform and NULL-platform rows are outside the domain; new scopes need an explicit tick; no Select all for flags; unit and RLS tests for each case |
| **Two admins editing one person** | A version token plus a per-person advisory lock. The second save gets 409 and writes nothing. The UI reloads the row and keeps the dialog open. |
| **Partial failure** | One transaction per person, with its audit row inside it. Rows save independently. A failed row stays dirty with an inline error, and the others are unaffected. There is no cross-person atomicity, by design. |
| Prod duplicates block the unique index | The dedupe runs before the index in the same migration, keeping effective access. The release dry run lists only this migration. |
| The RPC is callable from PostgREST by any authenticated user | It is SECURITY INVOKER: RLS still denies, plus the in-function role check gives a clean `42501`. RLS tests prove it. |
| Rebase conflict with the fix PR | The overlap is only the `MarketingAdSpendDashboard.tsx` render site (~:846-852 here, :866-869 on the fix branch) and `PlatformOption`, which gains `canSubmit` there and which the new dialog no longer imports. Rebase PR1 after the fix merges. Check whether `e2e/ad-spend-platform-tabs.spec.ts` stubs `/api/marketing/access-grants`. |
| UHP revoke loses its optimistic feel | An intentional reclassification, recorded in `optimistic-ui.md` |
| `PersonSearchSelect` changes ripple to its 6 callers | The new props are optional and additive; the existing callers are re-run by `test:affected` |

**`security-reviewer` is required for PR1 and PR3** (migration, RPC, changed API routes, authorization data). PR2 is UI only, so `code-reviewer` alone covers it.

## PR split and team

PRs are split by risk class (`.github/agents/README.md` "Split PRs by risk class"):

1. **PR1: shared component + Ad Spend + marketing RPC and migration. Ships first.** It is the owner's motivating case, and multi-scope with flags is the hardest shape. Building the component on the hardest shape avoids reworking it later. The UI needs the new API, so the two cannot ship apart. It rebases on `fix/ad-spend-platform-access-message` once that merges.
2. **PR2: ATS, Revenue Forecast, AI Spending.** UI on existing APIs, low risk. It starts after PR1 merges.
3. **PR3: UHP + CRM.** A migration plus routes, copying PR1's pattern.

PR2 and PR3 share no files, so they can run **in parallel** after PR1, each in its own worktree from `origin/main`. Only `CHANGELOG.md` and `spec-map.json` may conflict, and those are trivial to merge.

| PR | Team | Implementer |
|---|---|---|
| PR1 | implementer, verifier, code-reviewer (Codex), security-reviewer-2 (Codex), releaser | `implementer` (Opus): new migration, RPC, concurrency and a new mutation design |
| PR2 | implementer, verifier, code-reviewer, releaser | `implementer-2` (Sonnet): adapter pattern copies on existing APIs |
| PR3 | implementer, verifier, code-reviewer, security-reviewer-2, releaser | `implementer` (Opus): migration and RLS-bound RPCs |

Production: migrations are pushed only after the local gates and a clean `supabase db push --linked --dry-run` listing only that PR's migration.

## Open questions (owner's call)

1. **PA Tasks.** PA Tasks has its own grant-access screen, built into the PA Tasks page. Each person gets a level: member, manager or admin. A manager can also grant access to others. It isn't one of the dialogs you listed. Should it move onto the shared manager too (a later PR4, where the level becomes a dropdown on each person's row and can be changed after granting)? Or should it stay as it is?
2. **CRM department rule.** The CRM access picker only offers Marketing staff, but the server would accept anyone an admin sends. Should the server also refuse non-Marketing people? Today only Revenue Forecast enforces its department rule on the server. The plan keeps CRM as it is today unless you say otherwise.


## Owner decisions (2026-12-15)

1. **PA Tasks joins as PR4.** It moves onto the shared manager after PRs 1–3. The level (member, manager or admin) becomes a dropdown on each person row and can be changed after granting. PR4 needs its own short plan addendum before it starts: managers can grant, so the admin check differs from the other features.
2. **CRM department rule is enforced on the server (PR3).** `set_crm_access_grants`, and the existing CRM POST, refuse to ADD a tracker for someone outside the Marketing department (422 "This person can't be given access."). Existing grants are untouched, and removing access always works. Add RLS tests for a non-Marketing employee: denied on add, allowed on remove.
3. **What counts as Marketing for CRM (2026-12-16).** A department name counts as Marketing when, trimmed, it contains "marketing" (case-insensitive). The owner accepted the reviewer's broader-match risk: names such as "Sales and Marketing Operations" count. The rule lives in one SQL function, `crm_department_is_marketing`, used by the CRM eligibility trigger (and through it, the set RPC and the legacy POST).

<!-- END OF PLAN -->
