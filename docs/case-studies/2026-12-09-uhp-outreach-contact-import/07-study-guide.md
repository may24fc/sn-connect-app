# 07. Study guide

## Takeaways

1. Make a bulk write safe to retry by giving every batch and every row a client-generated key, and let a database unique index, not application code, enforce "never twice".
2. When an operation's correctness depends on rows other users can change, lock them, re-check under the lock, and make dependent writers wait on a compatible lock.
3. Treat model output as untrusted input even under a strict JSON schema: guard each field, show it to a human, and validate again where it is saved.
4. Split validation into hard problems that block and soft warnings that the user can approve, because a rule with false positives should not stop a whole batch.
5. For untrusted file formats, one bounded parser beats a preflight in front of a library, and a simpler format beats both when it meets the need.

## Glossary

| Term | Meaning here |
|---|---|
| **UHP** | Ultimate Health Project, a workspace inside Control Hub (`apps/web`) |
| **Outreach Tracker** | The `/uhp/clients` list of prospects that staff contact |
| **Workspace user** | An external user with a `read` or `write` grant to a workspace; not covered by the UHP RLS policy |
| **`client_tracker` module** | The UHP access grant that opens the tracker (`requireUhpModule`) |
| **`canWriteUhp`** | Server check that refuses writes from a workspace user without a `write` grant |
| **Service role / admin client** | The Supabase key that bypasses RLS; only used after an explicit server-side access check |
| **RLS** | Row Level Security, Postgres's per-row access policy evaluated for every query a user token makes |
| **PostgREST** | The REST API Supabase exposes over Postgres; a signed-in user can call it directly with their own token |
| **Staged upload** | A file uploaded from the browser to the `upload-staging` bucket through a signed URL; the API receives a reference |
| **Issued key** | A staged object key the server generated for that user (`buildStagedKey`), the only kind the resolver accepts |
| **Scope (`uhp`)** | An extra key segment, `<uid>/uhp/...`, that marks a staged object as UHP's so the sweep can find it |
| **Batch ID / row key** | `batchId` (one per dialog session) and `clientKey` (one per row): together, the idempotency key |
| **Provenance** | `import_batch_id`, `import_source`, `import_row_key` and `created_by`: who created a row, and how |
| **Strong match / name match** | A duplicate by email or phone key / by normalized name only |
| **Fill-blank update** | "Update existing": fills an empty phone or email, never overwrites |
| **Conflict** | A row the commit refused, returned with a reason and HTTP 207 |
| **Untouched client** | An imported client nobody edited, noted, called or attached to since import; the only kind undo removes |
| **Soft validation** | A warning the user can approve inline; the primary action stays enabled and confirms once |
| **Structured Outputs** | OpenAI's `response_format: json_schema` with `strict: true`, which constrains model output to a schema |
| **Parser differential** | Two parsers reading the same bytes differently; a validator and a library that disagree |
| **Bidi controls** | Unicode characters that change display direction, stripped from CSV cells |
| **Vercel Cron** | Vercel's scheduler, which calls a route on a cron schedule with `Authorization: Bearer $CRON_SECRET` |
| **Validation layers** | `ui-mocked`, `real-stack`, `rls`: what a test run actually proves (see `AGENTS.md`) |

## Practice exercises

### 1. Add a fill-blank rule for a new field

The product owner wants "Update existing" to also fill `alternate_phone`. Extend `buildUhpFillBlankPatch` and the commit route's guarded update so the new field follows the same rules: fill only when blank, never overwrite, report differing values as `keptExisting`.

<details>
<summary>Hints</summary>

- `UhpFillBlankField` is a union type; widen it, and let the compiler find every `switch` and `Record` that must change (`FIELD_KEY` in `apps/web/src/lib/uhp-import.ts:101-105`).
- `fillBlankFields` builds a `changes` object per field (`import/route.ts:117-120`). A `Record<UhpFillBlankField, string>` mapping to column names avoids a growing ternary.
- The audit metadata lists field names; check the test that asserts only allowed keys.
- Add unit tests for: existing blank, both set and equal by phone key, both set and different.

</details>

### 2. Write a soft-validation rule for names

OCR sometimes returns a name with odd punctuation. Design a soft rule: a name with characters outside letters, spaces, `'`, `-` and `.` is flagged, the user can keep it, and Confirm stays enabled. Write the pure state function in the style of `uhpImportEmailState`.

Illustrative (not from the repo):
```ts
type NameState = 'ok' | 'flagged' | 'approved';

type NameRow = { choice: 'create' | 'skip' | 'update' | 'add_as_new'; name: string; nameApproved?: boolean };

const PLAIN_NAME = /^[\p{L}\s'.-]+$/u;

export function nameState(row: NameRow): NameState {
  if (row.choice === 'skip' || PLAIN_NAME.test(row.name.trim())) return 'ok';
  return row.nameApproved === true ? 'approved' : 'flagged';
}
```

<details>
<summary>Hints</summary>

- A flagged email is dropped on save. A name cannot be dropped (it is required), so decide what "not approved" means: keep the row held, or save as typed after the confirmation? Write the decision down; it changes whether this is really soft.
- Keeping a name changes the duplicate-check input, so it must mark the row's check stale, as `setUhpImportEmailApproved` does.
- Keep it separate from `findRowProblem`, which is for blocking problems only.
- The server needs a bounded relaxed rule too; reuse the idea of `isRelaxedUhpEmail` (printable, length-bounded, no markup characters).

</details>

### 3. Make the extraction log safe

The follow-up fix (see `06-results.md`) closed the leak minimally: the parse error now keeps only `error.name`. Take it further. Make every failure kind in the screenshot extraction path distinguishable in the log without any message that could carry model output, and prove it at the route level.

<details>
<summary>Hints</summary>

- The original leak was the `JSON.parse` message embedded in `contact.ts`, combined with `extract-contact/route.ts:38-43` logging `error.message`. The route still logs `error.message`, so it relies on every layer below it keeping its messages fixed.
- Follow `uhp-import-sheet.server.ts`: a custom error class with a fixed message and a distinct `name`, logged by `error.name`.
- Distinguish at least: empty response, invalid JSON, OpenAI API error, missing API key.
- Add a route test with a `console.error` spy, like the one in `tests/api/uhp-client-import-parse-sheet-route.test.ts`, asserting that a fictional value such as `jane.doe@example.com` never appears in logged arguments.

</details>

### 4. Prove a lock ordering

Write a two-session test (SQL or a Vitest test with two Supabase clients against the local stack) showing that two concurrent undos of overlapping batches cannot deadlock, and explain why removing `ORDER BY c.id` from `uhp_undo_client_import` could.

<details>
<summary>Hints</summary>

- Read `tests/sql/uhp-child-row-race.sql` first: it uses `dblink` to open a second session and checks both orders.
- Two batches cannot share a client, so "overlapping" needs an admin undo across rows, or a test-only function; think about which rows each transaction locks and in what order.
- Postgres detects deadlocks and aborts one transaction with SQLSTATE `40P01`.
- Run only against local Supabase (`pnpm supabase:start`).

</details>

### 5. Add a second staging scope

A new feature, "BSB intake", wants its own abandoned staged files swept after 6 hours. Add a `bsb` scope without changing what happens to unscoped objects or UHP objects.

<details>
<summary>Hints</summary>

- `UPLOAD_STAGING_SCOPES` (`apps/web/src/lib/storage/upload-staging.ts:23`) feeds the Zod enum and the issued-key regex.
- The sweep's path regex hard-codes `uhp` (`uhp-staging-sweep.ts:29-31`), and its cursor path is UHP-specific. Decide: one generic sweep with a per-scope age, or one job per scope?
- `isIssuedStagedKey` tests must cover a `bsb` key, a `uhp` key, an unscoped key, and an unknown scope.
- Per the "batch job" rules (#44): caps, timeouts on every call, a cursor only the service role can write.

</details>

## Self-check questions

**1. Why does the unique index `uq_uhp_clients_import_row` not filter on `deleted_at IS NULL`, while `idx_uhp_clients_import_batch` does?**

<details>
<summary>Answer</summary>

The unique index enforces "a row is never imported twice", and that must hold after an undo too, or replaying an old commit would recreate contacts the user removed. The non-unique index exists to find a batch's **live** clients quickly for undo and the replay check, so excluding archived rows keeps it small.

</details>

**2. The commit route uses the service-role client, which bypasses RLS. What stops a read-only workspace user from importing, and what stops a granted employee from forging provenance?**

<details>
<summary>Answer</summary>

The route checks `requireUhpModule('client_tracker')` and then `canWriteUhp` before doing anything (`import/route.ts:211-216`); middleware also blocks real read-only workspace sessions. A granted employee could bypass the API and call PostgREST directly with their own token, where RLS lets them write `uhp_clients`; the `protect_uhp_client_import_provenance` trigger refuses any insert that sets, or update that changes, the provenance columns or `created_by` when `auth.role()` is `authenticated`.

</details>

**3. A user's commit times out in the browser. They press Confirm again. What happens on the server, and what does the dialog say?**

<details>
<summary>Answer</summary>

The retry carries the same `batchId` and `clientKey`s. If the first request committed, the replay check finds those rows and returns them as `alreadyImported` without inserting; if both requests race, the unique index raises `23505` and the route returns 409. The dialog, having seen an uncertain outcome, does not claim nothing was saved: it uses "Contacts may have been saved" wording and refreshes the tracker, and a retry that returns only `unchanged` or `alreadyImported` rows says the contacts were saved or already on file.

</details>

**4. Why is a CSV import charged two `bulkImports` tokens, and why does `check` have no rate limit?**

<details>
<summary>Answer</summary>

`parse-sheet` and `import` both draw from the shared `bulkImports` bucket (20 per hour), one token each. `check` writes nothing and accepts at most 50 rows, so the plan left it unlimited (plan §11.5). The trade-off is that `check` still loads up to 10,000 client rows per call.

</details>

**5. The sweep's resume cursor was first stored in `audit_logs`. Why was that a Blocker, and why is a file in the staging bucket safe?**

<details>
<summary>Answer</summary>

At the time, `audit_logs` let any authenticated user insert any row (`WITH CHECK (true)`), so anyone could write a fake "last sweep" row with an offset that pinned the job on one folder forever. The `upload-staging` bucket has no RLS policies for users, and signed upload URLs are only issued for `<uid>/...` keys, so only the service role can write `_uhp-sweep/cursor.json`; a local-stack test proves an ordinary user cannot. (#45 later restricted `audit_logs` inserts too, but control state still should not live in an audit table.)

</details>

## Further reading

- Postgres explicit locking: https://www.postgresql.org/docs/current/explicit-locking.html
- Postgres transaction isolation: https://www.postgresql.org/docs/current/transaction-iso.html
- Postgres `CREATE FUNCTION` (`SECURITY INVOKER`, `SET search_path`): https://www.postgresql.org/docs/current/sql-createfunction.html
- Supabase Row Level Security: https://supabase.com/docs/guides/database/postgres/row-level-security
- Supabase API keys and the service role: https://supabase.com/docs/guides/api/api-keys
- Next.js route handlers: https://nextjs.org/docs/app/api-reference/file-conventions/route
- Next.js lazy loading with `next/dynamic`: https://nextjs.org/docs/app/guides/lazy-loading
- Zod schema API: https://zod.dev/api
- OpenAI Structured Outputs: https://developers.openai.com/api/docs/guides/structured-outputs
- OWASP LLM01 Prompt Injection: https://genai.owasp.org/llmrisk/llm01-prompt-injection/
- OWASP File Upload Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html
- Stripe, idempotent requests: https://docs.stripe.com/api/idempotent_requests
- MDN, the `beforeunload` event: https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeunload_event
- In the repo: `docs/features/uhp-outreach-import/plan.md`, `retro-pr3.md`, `docs/agents/retros.md`, `.github/agents/README.md` ("Split PRs by risk class"), `.github/skills/reuse-existing-ui/SKILL.md` ("Soft validation")
