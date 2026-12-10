# 04. Patterns

Each pattern has two parts. **In general** is self-contained: a definition, when not to use it, and references. **In this feature** says where it lives (file:line at `984ed816`), why it fits here, and what broke or would break without it.

---

### 1. Staged upload with issued keys

#### In general

The browser uploads a file directly to object storage through a short-lived **signed upload URL**, then sends the API a small reference instead of the bytes. The server, not the client, chooses the object key, and later accepts only a key it could have issued to that caller. This keeps large bodies out of serverless functions and stops a client from pointing the server at someone else's object.

**When not to use it:** small files well under the platform's body limit, where a plain multipart post is simpler and has one fewer moving part; or when the file must be scanned before it is stored anywhere.

**References:** Supabase `createSignedUploadUrl`: https://supabase.com/docs/reference/javascript/storage-from-createsigneduploadurl · Vercel function limits: https://vercel.com/docs/functions/limitations · OWASP File Upload Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html

#### In this feature

- **Where:** issuer `apps/web/src/app/api/uploads/staging/route.ts:59-68`; key format `apps/web/src/lib/storage/upload-staging.ts:47-75`; resolver `apps/web/src/lib/storage/upload-staging.server.ts:39-108`; UHP caller `apps/web/src/lib/uhp-screenshots.ts:26-37`.
- **Why it fits:** screenshots can be 10 MB; Vercel functions reject bodies over 4.5 MB. The flow already existed repo-wide; UHP added a `uhp` scope segment so a cleanup job can find its own files.
- **What failed without it:** before #50 the resolver accepted any path that started with `<uid>/` and had no `..`, which PR3's round 2 flagged as a canonicalization weakness. The fix made the issuer and the resolver share one builder and one exact-match check (`isIssuedStagedKey`), so they cannot drift.

---

### 2. Schema-first validation at every boundary

#### In general

Define the shape of every input once, as a runtime schema, and parse untrusted data through it before any logic runs. The schema is also the type (`z.infer`), so the compiler and the runtime agree. Cross-field rules go in a refinement step rather than in ad hoc `if`s later.

**When not to use it:** purely internal calls between trusted modules in the same process, where TypeScript types already guarantee the shape and a runtime parse only adds cost.

**References:** Zod schema API: https://zod.dev/api (the repo uses Zod `^3.24.1`; `zod.dev` now documents v4, and `superRefine` behaves the same for this use) · OWASP Input Validation Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html

#### In this feature

- **Where:** `apps/web/src/lib/schemas/uhp.schema.ts:60-156` (check and commit schemas, row `superRefine`); `[batchId]/route.ts:10` (path param); `uploads/staging/route.ts:13-24` (scope enum); `cron/uhp-staging-sweep/route.ts:23-25` (cursor file).
- **Why it fits:** the commit body carries 50 rows of OCR and spreadsheet text. The product owner's defaults (`Prospect`, `24FC`, outreach on) live in the schema, so every caller gets them.
- **The browser reuses the server's rules.** `uhp-import-client.ts:445-472` validates rows with `uhpClientSchema.shape.*`, the exact shapes the commit route uses, so a row the grid accepts cannot fail the whole request with a 400.
- **What fails without it:** the sweep reads its own cursor file back from Storage. Without `cursorSchema`, a corrupted or hand-edited cursor could send the job to a nonsense offset; with it, anything invalid becomes 0.

---

### 3. Explicit authorization before the service role; RLS and triggers for the direct path

#### In general

A database role that bypasses Row Level Security (the Supabase **service role**) is safe only behind an explicit, tested authorization check in the server code. RLS policies and triggers then protect the other path: users calling the database directly with their own token. Columns that drive authorization decisions (owner, provenance) are protected from user writes at the database level.

**When not to use it:** when RLS alone can express the rule and the route can use the user-scoped client. Prefer that; it removes a whole class of "forgot the check" bugs.

**References:** Supabase RLS: https://supabase.com/docs/guides/database/postgres/row-level-security · Supabase API keys (service role bypasses RLS): https://supabase.com/docs/guides/api/api-keys · Postgres `CREATE TRIGGER`: https://www.postgresql.org/docs/current/sql-createtrigger.html

#### In this feature

- **Where:** `requireUhpModule` + `canWriteUhp` at the top of every route (`apps/web/src/app/api/uhp/_lib.ts:31-35,107-118`; e.g. `import/route.ts:211-216`); provenance trigger `supabase/migrations/20261209000002_protect_uhp_import_provenance_and_undo.sql:9-39`; undo function revoked from users `:130-132`.
- **Why it fits:** workspace users are not covered by the UHP RLS policy at all, so UHP's routes already used the admin client after an app-level check (gap G4). The import kept that model (plan §3.5). The writes are **not** RLS-scoped; RLS is defense in depth for direct PostgREST access.
- **What failed without it:** PR1's first review found that a granted employee could set `import_batch_id` or change `created_by` through PostgREST and so gain the right to undo another user's clients (Blocker 1). The trigger closes it for user tokens and leaves the service role unaffected.

---

### 4. Idempotent commit with a client-generated key

#### In general

The client generates a unique key for an operation (and for each item in it) and resends the same key on every retry. The server stores the key with the result and enforces uniqueness in the database, so a retry after a lost response returns the earlier result instead of doing the work twice.

**When not to use it:** naturally idempotent operations (a `PUT` of a full resource, a delete by ID), where the extra key adds storage and complexity for no benefit.

**References:** Stripe, idempotent requests: https://docs.stripe.com/api/idempotent_requests · Postgres partial indexes: https://www.postgresql.org/docs/current/indexes-partial.html · Postgres error codes (`23505`): https://www.postgresql.org/docs/current/errcodes-appendix.html

#### In this feature

- **Where:** unique index `supabase/migrations/20261209000001_add_import_batch_to_uhp_clients.sql:36-40`; replay check `apps/web/src/app/api/uhp/clients/import/route.ts:230-253`; race fallback `:167-176`.
- **Why it fits:** a commit can time out after the database wrote rows. The dialog keeps one `batchId` per session and one `clientKey` per row across retries, so "Confirm again" is always safe. The index deliberately includes undone rows, so an old replay cannot resurrect them.
- **What fails without it:** duplicate clients on every network hiccup, and an "Initial outreach" activity for each, inflating that day's outreach metrics.

---

### 5. Preview before commit, re-checked at commit

#### In general

Split a bulk write into a read-only preview (parse, validate, find conflicts) and a separate commit. The user reviews and edits the preview. The commit re-validates everything on the server, because the world may have changed since the preview, and returns per-item results instead of failing the batch on one bad item.

**When not to use it:** single-item writes where the form itself is the preview, or machine-to-machine imports with no human to review.

**References:** HTTP 207 Multi-Status (WebDAV, RFC 4918 §11.1): https://www.rfc-editor.org/rfc/rfc4918#section-11.1

#### In this feature

- **Where:** read-only `check` route (`apps/web/src/app/api/uhp/clients/import/check/route.ts`); re-classification at commit (`import/route.ts:257-268`, `planImport` `:55-101`); 207 response `:348`; confirm-time re-check in the dialog (`UhpContactImportDialog.tsx:649-675`).
- **Why it fits:** OCR output must be looked at before it becomes a record (AC3), and duplicates depend on the live table, which the browser cannot see (its list is capped at 500 rows and filtered; plan §2 step 4).
- **What failed without it:** PR2 code review Blocker 3 was "a re-check redirecting the update target" silently; it took four rounds because each fix brief named one case. The PR2 retro's lesson was to state the invariant instead: "an edit or re-check never silently changes an explicit choice" (`docs/agents/retros.md`, PR2 entry).

---

### 6. Compare-and-set update (guarded write)

#### In general

Update a row only if a field still has the value you read: `UPDATE ... WHERE id = $1 AND field IS NULL` (or `= $old`). If someone changed it in between, zero rows match and nothing is overwritten. It gives a no-lost-update guarantee for one field without locks or a transaction.

**When not to use it:** multi-row invariants that must hold together; use a transaction with locks instead (pattern 7).

**References:** Postgres `UPDATE`: https://www.postgresql.org/docs/current/sql-update.html

#### In this feature

- **Where:** `apps/web/src/app/api/uhp/clients/import/route.ts:107-138` (`fillBlankFields`).
- **Why it fits:** "Update existing" must only fill blanks (AC5). Reading, then writing unconditionally would overwrite a phone number another user typed a second earlier.
- **What fails without it:** silent loss of a teammate's edit, with an audit row claiming the import filled it.

---

### 7. Lock, then re-check under the lock

#### In general

When a decision depends on rows other transactions may change, lock the rows first (`SELECT ... FOR UPDATE`), re-evaluate the condition while holding the lock, then act. Lock in a deterministic order to avoid deadlocks. Writers of dependent rows take a compatible lock (`FOR SHARE`) so they wait and then see the outcome.

**When not to use it:** high-contention hot rows where waiting is worse than an occasional retry; or conditions that a single atomic statement can express.

**References:** Postgres explicit locking: https://www.postgresql.org/docs/current/explicit-locking.html · `SELECT` locking clause: https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE · Read Committed behaviour: https://www.postgresql.org/docs/current/transaction-iso.html

#### In this feature

- **Where:** `supabase/migrations/20261209000003_require_live_uhp_client_for_child_rows.sql:68-101` (undo locks `ORDER BY id`, then tests "untouched"); `:10-47` (child-row `FOR SHARE` triggers).
- **Why it fits:** undo must never delete a client someone has started working on (a note, a call, a screenshot).
- **What failed without it:** PR1 round 1 found the route-level undo could lose a concurrent note (Blocker 2). Round 2 found that an insert queued behind undo's lock still landed on the archived client. Each fix is covered by a two-session SQL test, `tests/sql/uhp-child-row-race.sql` (6 of 6 cases, both lock orders).

---

### 8. Bounded, resumable, idempotent cleanup job

#### In general

A scheduled job that deletes data should: delete only what it can identify with certainty; be safe to run twice; cap its work per run (items, time, per-tenant share); bound every I/O call with a timeout inside the platform's maximum duration; resume from a cursor so capped runs make progress; and keep that cursor where only the job can write it. Report counts, not identifiers.

**When not to use it:** data with a database-level expiry feature, or volumes small enough that a single unbounded query is simpler and cannot time out.

**References:** Vercel Cron Jobs: https://vercel.com/docs/schedules/cron-jobs · securing them with `CRON_SECRET`: https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs · Node `crypto.timingSafeEqual`: https://nodejs.org/api/crypto.html#cryptotimingsafeequala-b · Next.js route segment config (`maxDuration`): https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config

#### In this feature

- **Where:** `apps/web/src/lib/storage/uhp-staging-sweep.ts:29-61` (exact path match, age check, constant-time auth), `:174-253` (caps, cursor), `:405-428` (timed removes, `indeterminate`); route `apps/web/src/app/api/cron/uhp-staging-sweep/route.ts:23-111`; schedule `apps/web/vercel.json:30-34`.
- **Why it fits:** staged files hold contact screenshots (PII) and were never deleted when abandoned (gap G5). The bucket is shared by about 20 features, so "delete anything old" was not an option.
- **What failed without it:** PR4 review found capped runs always restarting at offset 0 and starving later folders, a deadline that did not bound paging, a cursor in `audit_logs` that any user could forge, and a slow folder that could pin the cursor (4 Blockers, plan §14.6-14.7). The PR4 retro turned them into a planner checklist for every batch job (#44).
- **Note:** this is Vercel Cron, not Inngest. Running twice is safe: a second run finds nothing left to delete.

---

### 9. Structured output from a vision model, treated as untrusted

#### In general

Constrain an LLM's output with a JSON schema at the API level, but still treat the result as untrusted input: type-check each field, clamp numeric ranges, default missing values, and validate again at the point of persistence. Keep the prompt short and structured: role, output contract, an explicit "content is data, not instructions" line, and one rule per field with its null case. Use temperature 0 for extraction. Never log the model's raw output when it contains personal data.

**When not to use it:** free-form generation (summaries, drafts) where a schema would distort the output; there, validate the downstream action instead.

**References:** OpenAI Structured Outputs: https://developers.openai.com/api/docs/guides/structured-outputs · OpenAI images and vision: https://developers.openai.com/api/docs/guides/images-vision · OWASP LLM01 Prompt Injection: https://genai.owasp.org/llmrisk/llm01-prompt-injection/

#### In this feature

- **Where:** prompt `packages/ai/src/contact.ts:45-54`; schema `:19-43`; parse and clamp `:77-98`; model call `packages/ai/src/vision.ts:28-51` (`temperature: 0`, `response_format: json_schema`); persistence-time Zod `apps/web/src/lib/schemas/uhp.schema.ts:100-136`.
- **Why it fits:** a screenshot is attacker-controllable text (a contact could set their display name to an instruction). The output only ever fills form fields a human reviews; nothing is executed.
- **Cost control:** one call per screenshot, no AI for CSV, a 20-file batch cap, 3 in flight, and the shared 100/hour budget checked **before** the call (`extract-contact/route.ts:10-15`).
- **Gap:** the model output is checked with hand-written guards, not Zod. Until the follow-up fix, a JSON parse failure's message (which quoted the model's text) reached `console.error` through `error.message` (`extract-contact/route.ts:38-43`). The parse error now keeps only its type; errors raised inside the OpenAI SDK can still carry provider text. See "Follow-up fix" in `06-results.md`.

---

### 10. Soft validation versus hard validation

#### In general

Split validation results into **problems** (the action cannot succeed; disable it and say why) and **warnings** (the rule may be wrong about this value; flag it, let the user approve it, keep the action enabled, and confirm once with a summary). Unapproved warned values are dropped or defaulted on save; approved ones are sent with an explicit flag so the server can apply a relaxed but still bounded check. Keep the two as separate functions so each is unit tested.

**When not to use it:** rules with no false positives (required fields, length limits the database enforces), or values where a wrong one causes harm that a confirmation dialog will not prevent (payments, permissions).

**References:** WAI-ARIA button pattern (toggle buttons with `aria-pressed`): https://www.w3.org/WAI/ARIA/apg/patterns/button/

#### In this feature

- **Where:** states `apps/web/src/lib/uhp-import-client.ts:517-564`; problems `:483-515`; footer text `:606-640`; confirmation text `:642-649`; send rule `:684-693`; server rule `apps/web/src/lib/schemas/uhp.schema.ts:84-121`; prompt `apps/web/src/components/uhp/import/UhpImportEmailConfirmDialog.tsx:20-77`; repo standard `.github/skills/reuse-existing-ui/SKILL.md:44-52`.
- **Why it fits:** OCR and CSV emails are often slightly off, and some real addresses fail Zod's strict `.email()`. Before #61, one such email disabled Import for the whole batch (gap G8).
- **Design detail:** keeping or dropping an email changes the data sent to the duplicate check, so it is treated like an edit: the check goes stale and Import re-checks before saving (`setUhpImportEmailApproved`, `:551-564`).

---

### 11. Per-user rate limits on costly routes

#### In general

Give each expensive or abuse-prone route a per-user token bucket, return `429` with a `Retry-After` header, and let related routes share one budget when they consume the same resource. Decide explicitly whether the limiter fails open (availability first) or closed (cost or abuse first).

**When not to use it:** cheap read-only routes, where a limiter adds a database round trip per request for little protection.

**References:** OWASP Denial of Service Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Denial_of_Service_Cheat_Sheet.html

#### In this feature

- **Where:** `apps/web/src/lib/api/rate-limit.ts:14-24,43-91`; applied at `extract-contact/route.ts:14`, `import/route.ts:217`, `parse-sheet/route.ts:91`, `uploads/staging/route.ts:44`; documented in `docs/apps/web/api/README.md` "Rate Limiting".
- **Why it fits:** each screenshot costs a model call; `bulkImports` caps writes of up to 50 rows each.
- **Trade-offs recorded:** the limiter fails **open** (`rate-limit.ts:59-65`); a CSV import uses two `bulkImports` tokens; `check` is unlimited; the local 20/hour budget ran out during PR3's browser audit, so four error states had to be stubbed (`retro-pr3.md` §2.B).

---

### 12. One bounded parser that both validates and extracts

#### In general

For untrusted file formats, do not put a validating "preflight" in front of a different parsing library: the two will disagree on some input (a **parser differential**), and the attacker picks the input. Use one parser whose reading is the validation, bound its allocations by construction (stop early, cap field and row sizes while reading), and prefer the simplest format that meets the need.

**When not to use it:** formats with a mature, maintained parser that already exposes hard limits you can set; then configure that parser instead of writing your own.

**References:** RFC 4180 (CSV): https://www.rfc-editor.org/rfc/rfc4180 · OWASP XXE Prevention: https://cheatsheetseries.owasp.org/cheatsheets/XML_External_Entity_Prevention_Cheat_Sheet.html · MDN `TextDecoder` (`fatal`): https://developer.mozilla.org/en-US/docs/Web/API/TextDecoder/TextDecoder · OWASP CSV Injection: https://community.owasp.org/attacks/CSV_Injection

#### In this feature

- **Where:** `apps/web/src/lib/uhp-import-sheet.server.ts:59-183`; row loop `apps/web/src/lib/uhp-import.ts:322-382`.
- **Why it fits:** 5 MB of user-supplied bytes reach a Node function with limited memory.
- **What failed without it:** the XLSX path was a preflight in front of `exceljs`; review round 1 found 4 parser-differential Blockers, and the hand-written replacement had 3 more in round 2 (plan §13.7-13.8). The rule now in `planner.md`: research the library's real read surface and settle the format with the user **before** the contract (#58).

---

### 13. Split PRs by risk class

#### In general

Ship one risk class per pull request when splitting saves review time: UI on existing APIs; a new parser for untrusted input; migrations and policies; auth and privileged access; scheduled jobs. Review loops on the risky part then do not hold back the low-risk part, and each PR is easier to revert. Keep parts together when they cannot ship apart or when the split only adds release overhead.

**When not to use it:** small changes where the extra CI and release runs cost more than any review delay.

**References:** the repo's rule, `.github/agents/README.md` "Split PRs by risk class" (#59).

#### In this feature

- **Where:** PR1 (migrations and API) → PR0 (auth) → PR2 (UI) → PR4 (scheduled job) → #50 (storage hotfix) → PR3 (parser + UI) → #61 (UI rule).
- **Why it fits:** each PR's review rounds stayed on one subject, and PR0 and PR4 ran in parallel with others.
- **What failed without it:** PR3 mixed a UI extension, follow-up fixes and an untrusted-format parser. Every review loop came from the parser while the CSV and UI work waited about 3 hours; the retro estimates a CSV-only PR3a could have been ready around 09:45Z instead of 13:07Z (`retro-pr3.md` §3).

---

### 14. Pinned clocks and injected time in tests

#### In general

Never let a test depend on today's date. In browser tests, freeze the page clock; in unit tests, inject `now` (or a `clock` function) into the code under test, or use the test runner's fake timers. A time-window rule ("older than 24 hours", "within 24 hours") is then testable at its boundaries without waiting.

**When not to use it:** tests whose purpose is to check real time sources (for example, a clock-skew monitor).

**References:** Playwright clock: https://playwright.dev/docs/clock · Vitest mocking dates: https://vitest.dev/guide/mocking.html#dates

#### In this feature

- **Where:** the sweep takes `now`, `deadline` and `clock` as options (`apps/web/src/lib/storage/uhp-staging-sweep.ts:89-104`); the local-stack test sweeps with `now = Date.now() + 25 h` (`tests/rls/uhp-staging-sweep.rls.test.ts:66-68`); the undo-window tests set `created_at` relative to the current time and check both sides of 24 hours (`tests/api/uhp-client-import-route.test.ts:1717-1722`); the shared Playwright fixture `fixedNow` (`e2e/fixtures/index.ts:93-103`) was introduced in #32 after `uhp-call-toggle` broke when the calendar moved to December (PR #25 body).
- **Why it fits:** two of the feature's rules are 24-hour windows.
- **What fails without it:** the sweep's "deletes only old UHP objects" behaviour would be untestable against a real bucket, and date-picker specs rot every month.

---

### 15. Counts-only audit and logging

#### In general

Audit and log **what happened**, not **to whom**: actions, record IDs, counts and field names. Never log request bodies, file names, extracted text or third-party error messages that may echo input. Make audit writes non-blocking only if a lost audit row is acceptable; otherwise await them.

**When not to use it:** never skip it for PII; for non-sensitive data, richer logs may be fine.

**References:** OWASP Logging Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html

#### In this feature

- **Where:** commit audit `apps/web/src/app/api/uhp/clients/import/route.ts:310-346`; undo audit `[batchId]/route.ts:95-110`; parse-sheet logs `error.name` only `parse-sheet/route.ts:121-126`; sweep counts only `cron/uhp-staging-sweep/route.ts:103-134`.
- **Why it fits:** contact data is PII under `CLAUDE.md`'s rules, and parser messages can quote cell text.
- **Trade-off:** `logActivity` is called with `void` (fire-and-forget). A failed audit write does not fail the import, so audit completeness is best-effort.
