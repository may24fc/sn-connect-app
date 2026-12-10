# 01. The problem: getting outreach contacts in by the batch

> **Reconstructed after shipping.** The case-study rule was introduced on 2026-12-10, after this feature shipped (2026-12-09 to 2026-12-10). This file and `02-design.md` were rebuilt from the plan (`docs/features/uhp-outreach-import/plan.md`), the task tracker, the PR3 retro, the merged PR bodies and the code. Where the record is silent, this document says so instead of guessing.

## TL;DR

The UHP Outreach Tracker could add one contact at a time, optionally read from one chat screenshot. Outreach staff collect 20 to 50 contacts a day from social-profile screenshots and spreadsheets. The feature turns the single-contact path into a batch import: up to 20 screenshots or one CSV of up to 50 rows, reviewed in the browser, checked for duplicates on the server, committed in one request that is safe to retry, and undoable for 24 hours.

## Who uses this, and what they were doing by hand

**UHP** is the Ultimate Health Project workspace inside Control Hub (`apps/web`, port 3001). Its **Outreach Tracker** (`/uhp/clients`) is a list of prospects ("clients") that staff contact through social media and chat apps. Each client has a status (default `Prospect`), a source, an owner, phone and email, and activity rows. An "Initial outreach" activity counts the client as contacted that day in the tracker's metric cards and in the weekly Telegram digest (plan §0.1, decision 4; plan §10).

Three kinds of user can reach it (plan §0.1, decision 8; `apps/web/src/app/api/uhp/_lib.ts`):

- admins and super admins;
- employees and associates who were granted the `client_tracker` module in the Manage access dialog;
- **workspace users**: external users with a `read` or `write` workspace grant.

Before this feature, the business process looked like this. A staff member finds a prospect on a social profile or in a chat, takes a screenshot that shows the name, number and email, and later types each contact into the **Add client** form. The form could read **one** screenshot (by upload or Ctrl+V) through OpenAI `gpt-4o-mini`, pre-fill name, phone and email, and warn about a duplicate (plan §0, §1.4). Contacts that arrived as a spreadsheet had to be retyped one by one. The plan sizes the volume at "20-50 contacts a day, one model call per screenshot" (plan §3.1).

## Acceptance criteria

These come from the product owner's answers (plan §0.1, recorded 2026-12-09) and the plan's flow (§2 to §6). The IDs are used again in `06-results.md`.

| ID | Criterion | Source |
|---|---|---|
| AC1 | Import up to **20 screenshots** per batch, one contact per screenshot; extract **only name, phone and email** | plan §0.1 decisions 1, 9; §3.2 |
| AC2 | Import **one spreadsheet** of up to **50 data rows**, mapping columns without AI (the decision said CSV and XLSX) | plan §0.1 decision 2; §3.2 |
| AC3 | Rows are **reviewed and editable** before anything is saved; nothing is written to the server or to web storage until Confirm | plan §2 step 3; §3.1 |
| AC4 | Imported rows default to status `Prospect`, no client type, no lead owner, source `24FC`, "already reached out" **on**; all editable per batch | plan §0.1 decisions 3, 4 |
| AC5 | Existing contacts are **skipped by default** or **updated** (fill blank phone/email only, never overwrite); a name-only match can also be **added as new** | plan §0.1 decision 5; §4 |
| AC6 | Duplicates are checked **on the server** against all live clients, and again at commit | plan §2 step 4; §4 |
| AC7 | Screenshots are **kept** on the created or updated client | plan §0.1 decision 6 |
| AC8 | Access follows the existing **Manage access** model (`client_tracker`) | plan §0.1 decision 8 |
| AC9 | A commit is **idempotent**: a retried request never inserts twice | plan §0, §5.3 |
| AC10 | **Undo** removes the batch's created clients for **24 hours**; it does not reverse blank-filling updates | plan §0.1 decision 10; §5.3 |
| AC11 | Audit events carry **counts and field names only**, never names, phones, emails or file names | plan §3.4, §3.5 |
| AC12 | Rate limits stay within the existing budgets (`aiDocumentExtraction` 100/h, `bulkImports` 20/h, `uploads` 120/h) | plan §0.1 decision 9; §3.3 |
| AC13 | Orphaned staged uploads from UHP are deleted after 24 hours (scope added by the product owner for PR4) | plan §14 |

Two criteria changed during the build. XLSX was dropped (plan §13.8, user decision 2026-12-09), so AC2 shipped as CSV only. After PR3 shipped, PR #61 relaxed how invalid-looking emails are handled (see gap G8 below).

## Gaps in the existing code, data model and UX

Line numbers below are **as they were in the parent commit of the PR that closed the gap**, marked with `@ <sha>`. Files that are unchanged since (applied migrations are append-only) are cited at current HEAD.

### G1. The data model had no notion of an import

`uhp_clients` was created in `supabase/migrations/20260923000002_create_uhp_workspace.sql:41-70`: name, status, source, owner, contact fields, Notion-migration fields, `created_by`/`updated_by` and a soft-delete `deleted_at`. Nothing records **which batch created a row**, so there was no way to make a retried commit safe or to undo a batch (plan §5.1). There are also **no indexes on name, email or phone** (plan §1.1), so duplicate matching happens in application code.

### G2. The duplicate lookup silently stopped at 1,000 rows

The single-create route loaded every live client to match phones in JavaScript, because phone formats vary:

Source: apps/web/src/app/api/uhp/clients/route.ts:36-45 @ 7432f43e
```ts
  // Phone formats vary in migrated data, so matching happens in app code rather than SQL filters.
  const { data, error } = await admin
    .from('uhp_clients')
    .select('id, name, email, phone')
    .is('deleted_at', null)
    .limit(10000);
  if (error) {
    console.error('Failed to check UHP client duplicates:', error);
    return null;
  }
```

`.limit(10000)` reads as "up to 10,000 rows", but PostgREST (the REST layer Supabase puts in front of Postgres) caps a single response at 1,000 rows by default. Past 1,000 clients, duplicates would be missed with no error. The plan copied this lookup; PR1's code review flagged it as **Blocker 3** and the fix pages through the table (plan §11.9; `apps/web/src/app/api/uhp/_lib.ts:120-144`). This route also logged the whole `error` object, not just its message.

### G3. Read-only workspace users could write

`POST /api/uhp/clients` checked the module grant but not the workspace access level:

Source: apps/web/src/app/api/uhp/clients/route.ts:187-196 @ 328bddee
```ts
export async function POST(request: NextRequest) {
  const auth = await requireUhpModule('client_tracker');
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const parsed = uhpClientCreateSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid client', details: parsed.error.flatten() },
      { status: 400 }
    );
  }
```

The `volume-points/targets` route already blocked `workspace_user` grants that are not `write` (`apps/web/src/app/api/uhp/volume-points/targets/route.ts:19,58` @ 328bddee). The import, by decision 8, would inherit the same gap, so the team shipped a separate fix first (PR0, #36). The middleware already rejected real workspace sessions ("This workspace is read-only"), so PR0 is a second layer of defense rather than a fix for an exploitable path (PR #36 body).

### G4. Row Level Security does not cover workspace users

**Row Level Security (RLS)** is Postgres's per-row access check, evaluated for every query a user's token makes. The UHP policy grants access through a helper function:

Source: supabase/migrations/20260923000002_create_uhp_workspace.sql:250-255 @ a0c922a8
```sql
ALTER TABLE public.uhp_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uhp_clients FORCE ROW LEVEL SECURITY;
CREATE POLICY uhp_clients_access_policy ON public.uhp_clients
  FOR ALL TO authenticated
  USING (public.user_has_uhp_module_access(auth.uid(), 'client_tracker'))
  WITH CHECK (public.user_has_uhp_module_access(auth.uid(), 'client_tracker'));
```

That function (`:17-39`) allows admins and granted employees and associates only. **Workspace users reach UHP data only through API routes that use the service-role (admin) client** (plan §1.2). The service role bypasses RLS, so for those routes the real security boundary is the route's own `requireUhpModule` and, after PR0, `canWriteUhp`. The import kept this pattern (plan §3.5). `CLAUDE.md` allows the admin client "only with an explicit server-side role or access-grant check", and every import route has one. RLS is still what protects the **direct PostgREST path**, where a signed-in user calls the database with their own token, and that path turned out to matter (see G1's follow-up in `02-design.md`, the provenance trigger).

### G5. Staged uploads were never cleaned up, and could not be told apart

Vercel functions reject request bodies over 4.5 MB (`apps/web/src/lib/storage/upload-staging.ts:4-7`), so files go from the browser straight into a private `upload-staging` bucket, and the API route receives a reference. The route that issued upload URLs named every object the same way, whatever feature it came from:

Source: apps/web/src/app/api/uploads/staging/route.ts:59-66 @ 3a9f1dca
```ts
    const storage = createSupabaseAdminClient().storage.from(UPLOAD_STAGING_BUCKET);
    const targets = await Promise.all(
      parsed.data.files.map(async (file) => {
        const path = `${user.id}/${crypto.randomUUID()}-${sanitizeFileName(file.name)}`;
        const { data, error } = await storage.createSignedUploadUrl(path);
        if (error || !data) {
          throw new Error('Failed to create signed upload URL');
        }
```

The resolver deletes a staged file once a route reads it, but a file staged and then abandoned (tab closed, request rejected with 403 or 429) stays forever (plan §1.6). About 20 features share the bucket, so a cleanup job could not safely tell UHP files from anyone else's (plan §14.1).

### G6. The staging resolver trusted any path under the caller's prefix

Source: apps/web/src/lib/storage/upload-staging.server.ts:66-73 @ 1f7a3b48
```ts
        const reference = typeof value === 'string' ? parseStagedReference(value) : null;
        if (
          !reference ||
          !reference.path.startsWith(`${user.id}/`) ||
          reference.path.includes('..')
        ) {
          throw new Error('Invalid staged upload reference');
        }
```

A prefix check plus a `..` check is weaker than "a key this server issued". PR3's second review round found a path-canonicalization issue here. It was pre-existing and shared by every staged-upload route, so it shipped as its own hotfix (#50), which replaced the check with an exact match against the issuer's key format (`isIssuedStagedKey`). This case study does not repeat the attack details; the PR #50 retro limits security-fix disclosure in a public repo (`docs/agents/retros.md`, #50 entry).

### G7. The UX had no batch review surface

- There was no generic preview grid. The closest patterns were the ad-spend CSV import (207 on partial success, an `import_source` tag) and the single Add-client form (plan §1.8).
- `UhpClientTrackerPage.tsx` was 1,127 lines with Biome complexity warnings, so the plan put the import UI in a new component (plan §1.10.4).
- `24FC`, the product owner's chosen source, was not in the Source dropdown:

Source: apps/web/src/lib/uhp.ts:27-35 @ d46b0452
```ts
export const UHP_CLIENT_SOURCE_DEFAULTS = [
  'Instagram',
  'Facebook',
  'LinkedIn',
  'TikTok',
  'Referral',
  'Website',
  'Event',
] as const;
```

### G8. A strict email check blocked the whole import (found after launch)

The first shipped grid treated a failed email format check as a **blocking** problem, so one odd-looking address disabled Confirm for the entire batch:

Source: apps/web/src/lib/uhp-import-client.ts:373-380 @ e1be7d91
```ts
/** Why a row can't be saved as chosen, in plain words, or null when it can. Skip rows always can. */
export function uhpImportRowProblem(row: UhpImportReviewRow): string | null {
  if (row.decisionNeeded) return row.decisionNeeded;
  if (row.choice === 'skip') return null;
  if (!row.name.trim()) return 'Add a name';
  if (!validName(row.name)) return 'Name is too long';
  if (!validEmail(row.email)) return 'Check the email address';
  if (!validPhone(row.phone)) return 'Phone number is too long';
```

OCR output and spreadsheet cells are rarely perfect, and some real addresses fail Zod's strict `.email()` rule. PR #61 changed this to **soft validation**: flag, let the user keep the value, keep Confirm enabled, and confirm once (see `02-design.md` and `04-patterns.md`). The record does not say which user report triggered it; the PR body states the change only.

## Constraints

### Stack (from `package.json` files at HEAD)

| Piece | Version |
|---|---|
| Next.js (App Router, `apps/web`) | `15.5.7` |
| React | `^19.0.0` |
| TypeScript | `^5.7.2` (strict; no `any`) |
| Zod | `^3.24.1` |
| `@supabase/supabase-js` | `^2.47.10` (`packages/database`) |
| `@supabase/ssr` | `^0.7.0` |
| Postgres (local Supabase) | major version 15 (`supabase/config.toml`) |
| OpenAI SDK | `openai ^4.76.0` (`packages/ai`) |
| `exceljs` | `^4.4.0` (already in `apps/web`; tried for XLSX, then dropped) |
| `inngest` | `^3.54.2` is a dependency of `apps/web`, but this feature does **not** use it |
| Vitest / Playwright | `^2.1.8` / `^1.58.2` |
| pnpm / Node | `pnpm@9.15.0` / `>=20.0.0` |

### Repository rules that shaped the design

From `CLAUDE.md` and `AGENTS.md`:

- Validate every API input with Zod; resolve the user through the domain `_lib.ts` helper.
- RLS is the security boundary; the admin client only behind an explicit role or grant check.
- Audit sensitive operations; never log PII. Contact data is PII here, so logs carry counts, field names or `error.name` only.
- Migrations are append-only. Production migrations ship only after local tests and a linked dry run that lists **only** the feature's migrations.
- Client mutations are classified as optimistic or server-confirmed (`docs/apps/web/architecture/optimistic-ui.md`). The import's check, commit and undo are **server-confirmed** (`optimistic-ui.md:70`).
- An API, migration or RLS change is not `Done` on mocked browser tests alone; it needs a `real-stack` spec or an `rls` test, including the denied role.

### Rate limits and cost

Portal routes have no global rate limit; only costly routes do (`CLAUDE.md`, Known Risks). The per-user token buckets live in `apps/web/src/lib/api/rate-limit.ts:14-24` and **fail open**: if the limiter's database call fails, the request is allowed and the failure is logged (`rate-limit.ts:59-65`).

| Route | Budget | Cost per typical batch (plan §3.3) |
|---|---|---|
| `POST /api/uhp/clients/extract-contact` | `aiDocumentExtraction`, 100/h, **shared** with expense extraction | 1 per screenshot |
| `POST /api/uploads/staging` | `uploads`, 120/h | 2 per screenshot (extract, then attach) |
| `POST /api/uhp/clients/import` | `bulkImports`, 20/h, shared with other bulk imports | 1 per commit |
| `POST /api/uhp/clients/import/parse-sheet` | `bulkImports`, the same bucket | 1 per CSV, so a CSV import costs 2 tokens |
| `POST /api/uhp/clients/import/check` | none (read-only, 50 rows max) | 1-2 per batch |

**LLM cost.** Each screenshot is one `gpt-4o-mini` vision call (`packages/ai/src/contact.ts:17`). The repository has no per-call cost tracking, and no token or dollar figures were recorded for this feature, so this case study gives none. The cost controls are structural: one model call per file, a 20-file batch cap, the shared 100-per-hour budget, and **no AI at all for spreadsheets**. The product owner approved sending screenshots to OpenAI in bulk with no consent step (decision 7).

**Performance.** The plan's budget check: 50 screenshots in an hour use 50 of 100 extraction calls and 100 of 120 staging calls, which fits the stated daily volume (plan §3.3). Extraction runs 3 files at a time in the browser (`UHP_IMPORT_CONCURRENCY`, `apps/web/src/lib/uhp-import-client.ts:23`). The plan asked for p50/p95 latency on a 50-row import versus 50 single creates (plan §7); that measurement was moved to PR2 and then **not taken**, because no existing request path changed (plan §11.8, §12.5).

## Assumptions and open questions

**Assumptions the plan made, and how they held:**

- *One contact per screenshot is enough.* Product-owner decision 1. Multi-contact and handle extraction are `Skipped` in the tracker.
- *Review state can live in browser memory.* At this volume there is no server-side staging table. A reload loses unconfirmed rows; a `beforeunload` warning mitigates it (plan §3.1). Held.
- *The existing `exceljs` dependency can read untrusted XLSX safely behind a preflight.* **Did not hold.** Two review rounds found parser-differential and compatibility Blockers, and XLSX was dropped (`retro-pr3.md` §2.A).
- *Audit rows can hold job state.* Assumed in PR4 round 1 for the sweep cursor. **Did not hold**: any signed-in user can insert into `audit_logs` (plan §14.7).

**Still open at the time of writing** (tracker Deferred list and PR follow-ups):

- Two users submitting the same fresh `batchId` at the same moment can produce a batch with mixed owners (PR #34 follow-up 1). Batch IDs are random UUIDs, so this needs a deliberate collision.
- `uhp_client_attachments` provenance can be rewritten through PostgREST; a trigger like the one on `uhp_clients` is the proposed fix (PR #34 follow-up 4).
- Outreach metrics: every imported **new** row counts as an outreach attempt **today**, so a backfill of old contacts lands on the import date (plan §10).
- OCR accuracy on real screenshots was never measured; the mitigation is low-confidence hints plus mandatory review.
