# 04. Patterns

Each pattern has two parts. **In general** links to the shared [pattern catalog](../patterns/README.md), which explains each pattern once for every study. **In this feature** says where it lives (file:line at `984ed816`), why it fits here, and what broke or would break without it.

---

### 1. Staged upload with issued keys

#### In general

See the catalog: [Staged upload with issued keys](../patterns/staged-upload-with-issued-keys.md).

#### In this feature

- **Where:** issuer `apps/web/src/app/api/uploads/staging/route.ts:59-68`; key format `apps/web/src/lib/storage/upload-staging.ts:47-75`; resolver `apps/web/src/lib/storage/upload-staging.server.ts:39-108`; UHP caller `apps/web/src/lib/uhp-screenshots.ts:26-37`.
- **Why it fits:** screenshots can be 10 MB; Vercel functions reject bodies over 4.5 MB. The flow already existed repo-wide; UHP added a `uhp` scope segment so a cleanup job can find its own files.
- **What failed without it:** before #50 the resolver accepted any path that started with `<uid>/` and had no `..`, which PR3's round 2 flagged as a canonicalization weakness. The fix made the issuer and the resolver share one builder and one exact-match check (`isIssuedStagedKey`), so they cannot drift.

---

### 2. Schema-first validation at every boundary

#### In general

See the catalog: [Schema-first validation at every boundary](../patterns/schema-first-validation.md).

#### In this feature

- **Where:** `apps/web/src/lib/schemas/uhp.schema.ts:60-156` (check and commit schemas, row `superRefine`); `[batchId]/route.ts:10` (path param); `uploads/staging/route.ts:13-24` (scope enum); `cron/uhp-staging-sweep/route.ts:23-25` (cursor file).
- **Why it fits:** the commit body carries 50 rows of OCR and spreadsheet text. The product owner's defaults (`Prospect`, `24FC`, outreach on) live in the schema, so every caller gets them.
- **The browser reuses the server's rules.** `uhp-import-client.ts:445-472` validates rows with `uhpClientSchema.shape.*`, the exact shapes the commit route uses, so a row the grid accepts cannot fail the whole request with a 400.
- **What fails without it:** the sweep reads its own cursor file back from Storage. Without `cursorSchema`, a corrupted or hand-edited cursor could send the job to a nonsense offset; with it, anything invalid becomes 0.

---

### 3. Explicit authorization before the service role; RLS and triggers for the direct path

#### In general

See the catalog: [Service role only behind explicit authorization](../patterns/service-role-behind-explicit-authorization.md) and [Defense in depth: enforce access in the database and the app](../patterns/defense-in-depth-authorization.md).

#### In this feature

- **Where:** `requireUhpModule` + `canWriteUhp` at the top of every route (`apps/web/src/app/api/uhp/_lib.ts:31-35,107-118`; e.g. `import/route.ts:211-216`); provenance trigger `supabase/migrations/20261209000002_protect_uhp_import_provenance_and_undo.sql:9-39`; undo function revoked from users `:130-132`.
- **Why it fits:** workspace users are not covered by the UHP RLS policy at all, so UHP's routes already used the admin client after an app-level check (gap G4). The import kept that model (plan §3.5). The writes are **not** RLS-scoped; RLS is defense in depth for direct PostgREST access.
- **What failed without it:** PR1's first review found that a granted employee could set `import_batch_id` or change `created_by` through PostgREST and so gain the right to undo another user's clients (Blocker 1). The trigger closes it for user tokens and leaves the service role unaffected.

---

### 4. Idempotent commit with a client-generated key

#### In general

See the catalog: [Idempotent commit with a client-generated key](../patterns/idempotent-commit-with-client-key.md).

#### In this feature

- **Where:** unique index `supabase/migrations/20261209000001_add_import_batch_to_uhp_clients.sql:36-40`; replay check `apps/web/src/app/api/uhp/clients/import/route.ts:230-253`; race fallback `:167-176`.
- **Why it fits:** a commit can time out after the database wrote rows. The dialog keeps one `batchId` per session and one `clientKey` per row across retries, so "Confirm again" is always safe. The index deliberately includes undone rows, so an old replay cannot resurrect them.
- **What fails without it:** duplicate clients on every network hiccup, and an "Initial outreach" activity for each, inflating that day's outreach metrics.

---

### 5. Preview before commit, re-checked at commit

#### In general

See the catalog: [Preview before commit, re-checked at commit](../patterns/preview-then-commit.md).

#### In this feature

- **Where:** read-only `check` route (`apps/web/src/app/api/uhp/clients/import/check/route.ts`); re-classification at commit (`import/route.ts:257-268`, `planImport` `:55-101`); 207 response `:348`; confirm-time re-check in the dialog (`UhpContactImportDialog.tsx:649-675`).
- **Why it fits:** OCR output must be looked at before it becomes a record (AC3), and duplicates depend on the live table, which the browser cannot see (its list is capped at 500 rows and filtered; plan §2 step 4).
- **What failed without it:** PR2 code review Blocker 3 was "a re-check redirecting the update target" silently; it took four rounds because each fix brief named one case. The PR2 retro's lesson was to state the invariant instead: "an edit or re-check never silently changes an explicit choice" (`docs/agents/retros.md`, PR2 entry).

---

### 6. Compare-and-set update (guarded write)

#### In general

See the catalog: [Compare-and-set update (guarded write)](../patterns/compare-and-set-update.md).

#### In this feature

- **Where:** `apps/web/src/app/api/uhp/clients/import/route.ts:107-138` (`fillBlankFields`).
- **Why it fits:** "Update existing" must only fill blanks (AC5). Reading, then writing unconditionally would overwrite a phone number another user typed a second earlier.
- **What fails without it:** silent loss of a teammate's edit, with an audit row claiming the import filled it.

---

### 7. Lock, then re-check under the lock

#### In general

See the catalog: [Lock, then re-check under the lock](../patterns/lock-then-recheck.md).

#### In this feature

- **Where:** `supabase/migrations/20261209000003_require_live_uhp_client_for_child_rows.sql:68-101` (undo locks `ORDER BY id`, then tests "untouched"); `:10-47` (child-row `FOR SHARE` triggers).
- **Why it fits:** undo must never delete a client someone has started working on (a note, a call, a screenshot).
- **What failed without it:** PR1 round 1 found the route-level undo could lose a concurrent note (Blocker 2). Round 2 found that an insert queued behind undo's lock still landed on the archived client. Each fix is covered by a two-session SQL test, `tests/sql/uhp-child-row-race.sql` (6 of 6 cases, both lock orders).

---

### 8. Bounded, resumable, idempotent cleanup job

#### In general

See the catalog: [Bounded, resumable, idempotent cleanup job](../patterns/bounded-resumable-cleanup-job.md).

#### In this feature

- **Where:** `apps/web/src/lib/storage/uhp-staging-sweep.ts:29-61` (exact path match, age check, constant-time auth), `:174-253` (caps, cursor), `:405-428` (timed removes, `indeterminate`); route `apps/web/src/app/api/cron/uhp-staging-sweep/route.ts:23-111`; schedule `apps/web/vercel.json:30-34`.
- **Why it fits:** staged files hold contact screenshots (PII) and were never deleted when abandoned (gap G5). The bucket is shared by about 20 features, so "delete anything old" was not an option.
- **What failed without it:** PR4 review found capped runs always restarting at offset 0 and starving later folders, a deadline that did not bound paging, a cursor in `audit_logs` that any user could forge, and a slow folder that could pin the cursor (4 Blockers, plan §14.6-14.7). The PR4 retro turned them into a planner checklist for every batch job (#44).
- **Note:** this is Vercel Cron, not Inngest. Running twice is safe: a second run finds nothing left to delete.

---

### 9. Structured output from a vision model, treated as untrusted

#### In general

See the catalog: [Structured output from a model, treated as untrusted](../patterns/untrusted-structured-llm-output.md).

#### In this feature

- **Where:** prompt `packages/ai/src/contact.ts:45-54`; schema `:19-43`; parse and clamp `:77-98`; model call `packages/ai/src/vision.ts:28-51` (`temperature: 0`, `response_format: json_schema`); persistence-time Zod `apps/web/src/lib/schemas/uhp.schema.ts:100-136`.
- **Why it fits:** a screenshot is attacker-controllable text (a contact could set their display name to an instruction). The output only ever fills form fields a human reviews; nothing is executed.
- **Cost control:** one call per screenshot, no AI for CSV, a 20-file batch cap, 3 in flight, and the shared 100/hour budget checked **before** the call (`extract-contact/route.ts:10-15`).
- **Gap:** the model output is checked with hand-written guards, not Zod. Until the follow-up fix, a JSON parse failure's message (which quoted the model's text) reached `console.error` through `error.message` (`extract-contact/route.ts:38-43`). The parse error now keeps only its type; errors raised inside the OpenAI SDK can still carry provider text. See "Follow-up fix" in `06-results.md`.

---

### 10. Soft validation versus hard validation

#### In general

See the catalog: [Soft validation versus hard validation](../patterns/soft-vs-hard-validation.md).

#### In this feature

- **Where:** states `apps/web/src/lib/uhp-import-client.ts:517-564`; problems `:483-515`; footer text `:606-640`; confirmation text `:642-649`; send rule `:684-693`; server rule `apps/web/src/lib/schemas/uhp.schema.ts:84-121`; prompt `apps/web/src/components/uhp/import/UhpImportEmailConfirmDialog.tsx:20-77`; repo standard `.github/skills/reuse-existing-ui/SKILL.md:44-52`.
- **Why it fits:** OCR and CSV emails are often slightly off, and some real addresses fail Zod's strict `.email()`. Before #61, one such email disabled Import for the whole batch (gap G8).
- **Design detail:** keeping or dropping an email changes the data sent to the duplicate check, so it is treated like an edit: the check goes stale and Import re-checks before saving (`setUhpImportEmailApproved`, `:551-564`).

---

### 11. Per-user rate limits on costly routes

#### In general

See the catalog: [Per-user rate limits on costly routes](../patterns/per-user-rate-limits.md).

#### In this feature

- **Where:** `apps/web/src/lib/api/rate-limit.ts:14-24,43-91`; applied at `extract-contact/route.ts:14`, `import/route.ts:217`, `parse-sheet/route.ts:91`, `uploads/staging/route.ts:44`; documented in `docs/apps/web/api/README.md` "Rate Limiting".
- **Why it fits:** each screenshot costs a model call; `bulkImports` caps writes of up to 50 rows each.
- **Trade-offs recorded:** the limiter fails **open** (`rate-limit.ts:59-65`); a CSV import uses two `bulkImports` tokens; `check` is unlimited; the local 20/hour budget ran out during PR3's browser audit, so four error states had to be stubbed (`retro-pr3.md` §2.B).

---

### 12. One bounded parser that both validates and extracts

#### In general

See the catalog: [One bounded parser that both validates and extracts](../patterns/single-bounded-parser.md).

#### In this feature

- **Where:** `apps/web/src/lib/uhp-import-sheet.server.ts:59-183`; row loop `apps/web/src/lib/uhp-import.ts:322-382`.
- **Why it fits:** 5 MB of user-supplied bytes reach a Node function with limited memory.
- **What failed without it:** the XLSX path was a preflight in front of `exceljs`; review round 1 found 4 parser-differential Blockers, and the hand-written replacement had 3 more in round 2 (plan §13.7-13.8). The rule now in `planner.md`: research the library's real read surface and settle the format with the user **before** the contract (#58).

---

### 13. Split PRs by risk class

#### In general

See the catalog: [Split PRs by risk class](../patterns/split-prs-by-risk-class.md).

#### In this feature

- **Where:** PR1 (migrations and API) → PR0 (auth) → PR2 (UI) → PR4 (scheduled job) → #50 (storage hotfix) → PR3 (parser + UI) → #61 (UI rule).
- **Why it fits:** each PR's review rounds stayed on one subject, and PR0 and PR4 ran in parallel with others.
- **What failed without it:** PR3 mixed a UI extension, follow-up fixes and an untrusted-format parser. Every review loop came from the parser while the CSV and UI work waited about 3 hours; the retro estimates a CSV-only PR3a could have been ready around 09:45Z instead of 13:07Z (`retro-pr3.md` §3).

---

### 14. Pinned clocks and injected time in tests

#### In general

See the catalog: [Pinned clocks and injected time in tests](../patterns/pinned-clocks-in-tests.md).

#### In this feature

- **Where:** the sweep takes `now`, `deadline` and `clock` as options (`apps/web/src/lib/storage/uhp-staging-sweep.ts:89-104`); the local-stack test sweeps with `now = Date.now() + 25 h` (`tests/rls/uhp-staging-sweep.rls.test.ts:66-68`); the undo-window tests set `created_at` relative to the current time and check both sides of 24 hours (`tests/api/uhp-client-import-route.test.ts:1717-1722`); the shared Playwright fixture `fixedNow` (`e2e/fixtures/index.ts:93-103`) was introduced in #32 after `uhp-call-toggle` broke when the calendar moved to December (PR #25 body).
- **Why it fits:** two of the feature's rules are 24-hour windows.
- **What fails without it:** the sweep's "deletes only old UHP objects" behaviour would be untestable against a real bucket, and date-picker specs rot every month.

---

### 15. Counts-only audit and logging

#### In general

See the catalog: [Counts-only logging and trace hygiene](../patterns/counts-only-logging-and-trace-hygiene.md).

#### In this feature

- **Where:** commit audit `apps/web/src/app/api/uhp/clients/import/route.ts:310-346`; undo audit `[batchId]/route.ts:95-110`; parse-sheet logs `error.name` only `parse-sheet/route.ts:121-126`; sweep counts only `cron/uhp-staging-sweep/route.ts:103-134`.
- **Why it fits:** contact data is PII under `CLAUDE.md`'s rules, and parser messages can quote cell text.
- **Trade-off:** `logActivity` is called with `void` (fire-and-forget). A failed audit write does not fail the import, so audit completeness is best-effort.
