# 06. Results

## What shipped, against the acceptance criteria

The criteria are defined in `01-problem.md`. "Evidence" names the strongest validation layer recorded for each.

| ID | Criterion | Status | Evidence |
|---|---|---|---|
| AC1 | Up to 20 screenshots, name/phone/email only | **Shipped** (PR2 #38) | ui-mocked spec (extraction stubbed); manual real-auth audit drove real check, commit and undo with only `extract-contact` stubbed |
| AC2 | One spreadsheet, up to 50 rows, no AI | **Shipped as CSV only** (PR3 #55). XLSX dropped by user decision | real-stack: a real CSV through parse-sheet, check, commit and undo |
| AC3 | Review before save; nothing in web storage | **Shipped** | ui-mocked and manual audit ("nothing is written to web storage") |
| AC4 | Defaults `Prospect`, no type, no owner, `24FC`, outreach on | **Shipped** (defaults in the Zod schema, PR1; `24FC` in the dropdown, PR2) | mocked API tests |
| AC5 | Skip, update (fill blanks only), add as new for name matches | **Shipped** | mocked API; real-stack |
| AC6 | Server duplicate check, re-run at commit | **Shipped**, and the lookup now pages past PostgREST's 1,000-row cap | mocked API; real-stack |
| AC7 | Screenshots kept on the client | **Shipped** (existing attachment route, 3 uploads at a time) | ui-mocked; manual audit |
| AC8 | Manage-access model | **Shipped**, plus PR0's read-only block (#36) | real-stack 9 of 9; rls denied cases |
| AC9 | Idempotent commit | **Shipped** (unique `(batch, row key)` including undone rows) | rls; real-stack replay |
| AC10 | 24-hour undo, updates not reversed | **Shipped**, as a locking SQL function | rls; real-stack; two-session SQL 6 of 6 |
| AC11 | Counts-only audit | **Shipped** for the import routes and the sweep | mocked API "audit metadata contains only the allowed keys"; parse-sheet `console.error` spy |
| AC12 | Within existing rate budgets | **Shipped**; a CSV import uses 2 `bulkImports` tokens | route tests for 429 |
| AC13 | Sweep abandoned UHP staged files after 24 h | **Shipped** (PR4 #42) for files staged after PR4 deployed | rls (local Storage) |

After launch, **#61** (2026-12-10) changed one behaviour from the plan: an email that fails the strict check no longer blocks the import (soft validation).

**Production status.** The tracker records PR1, PR0 and PR2 as deployed with unauthenticated route probes (405 or 401 on the new routes). PR1's three migrations were applied to production after a linked dry run listed only them. The tracker does not record production checks for PR3, PR4 or #61, so this document makes no production claim for those. No production database read was made for this case study.

## Measured impact

**What was measured** comes from the retros, which use commit, PR and CI timestamps:

| PR | Elapsed, start to merge | Review rounds | Blockers found in review |
|---|---|---|---|
| PR1 #34 (API, migrations) | 72.5 min | 2 + a narrow confirmation pass | 4 (3 in round 1, 1 in round 2) |
| PR0 #36 (read-only block) | 56.0 min (104 from approval; 48.3 queued behind PR1) | 2 | 1 (a missing CHANGELOG entry) |
| PR2 #38 (screenshot UI) | 170.9 min | 4 (2 full, 2 narrow on one Blocker) | 3 |
| PR4 #42 (sweep) | about 41 min | 2 + a narrow re-check | 4 |
| PR3 #55 (CSV) | 4 h 53 min | design check + 2 + a narrow re-check | 2 design + 4 + 3 (+1 pre-existing, split out as #50) |

The whole feature, from the plan's merge (#25, 03:12Z on 2026-12-09) to CSV import live in `main` (#55, 13:07Z), took about 10 hours, with soft validation following the next morning (#61, 06:28Z on 2026-12-10).

**What was not measured**, and so is not claimed:

- Time saved for outreach staff, imports per day, or rows imported. No usage metric was recorded.
- OCR accuracy on real screenshots (field-level precision, how often users edit extracted values).
- Latency. The plan asked for p50/p95 of a 50-row import against 50 single creates (plan §7); PR1 moved it to PR2, and PR2 and PR3 made no latency claim because no existing request path changed. There is no `optimization.md` for this feature.
- Model cost per screenshot or per batch.
- How often the sweep deletes anything in production.

## What worked

- **Backend first, alone.** PR1 shipped the riskiest part (migrations, undo, idempotency) with no UI, and its review rounds found 4 real Blockers while nothing else depended on the code yet. The PR1 retro calls every round "necessary".
- **Reusing the single-contact extractor.** Because each screenshot holds one contact (decision 1), the feature added **no new AI code**. The cost and safety controls of the existing route came for free.
- **Moving invariants into the database.** The provenance trigger, the unique index and the locking undo function hold even for callers that skip the API. The two-session SQL test proves the lock ordering instead of arguing it.
- **Pure helpers with heavy unit coverage.** `uhp-import.ts` and `uhp-import-client.ts` hold the rules; 486 tests across 12 files run in about 13 seconds with no database.
- **Asking the user early when scope was the real question.** Dropping XLSX took about 3 minutes of the user's time once it was asked (`retro-pr3.md` §1, step 12).
- **Process fixes shipped the same day.** The retros produced concrete rule changes within hours: batch-job contract checks (#44), the release gate and parser research rule (#58), splitting by risk class and LF line endings (#59), and the page-guard fixture fix (#60).

## What was harder than expected

From the retros, in order of cost:

1. **XLSX, about 115 minutes** (`retro-pr3.md` §2.A). The contract chose `exceljs` because it was already installed. A design check found memory-growth paths; the answer was more caps in front of the library. Review round 1 found the caps read the file differently from the library. A hand-written single reader fixed that but rejected real LibreOffice and Open XML SDK files in round 2. The question that would have settled it ("what does `exceljs` actually read?") took 3 minutes when finally asked, about 90 minutes late.
2. **A browser pass and verify phase on the critical path, about 85 avoidable minutes** in PR3. Full spec runs before the review gate, cold compiles, a fixture crash met twice, and audit screenshots the verifier deleted and had to retake.
3. **A Blocker that took four rounds** (PR2 Blocker 3). Each fix brief named one case. Stating the invariant once would have covered them all.
4. **A "green" release report on a conflicting PR** (PR3). GitHub does not run `pull_request` workflows on an unmergeable PR, so PR Checks never ran; only GitGuardian and Vercel had. Merging `main` then exposed that the CSV upload did not use the new `uhp` staging scope.
5. **Platform friction:** a Codex credit outage mid-review (rerun on the Opus fallback), a CRLF conversion of the whole CHANGELOG, a shared git index picking up another lane's staged change, and GitGuardian flagging local test credentials twice.

## What to change next time

These are the retros' own conclusions, most already applied as repo rules:

- **Research untrusted formats and settle the scope before writing the contract.** One parser validates and extracts; if a format adds a new risk class, offer the user the simpler format at kickoff (`planner.md`, #58).
- **Split PRs by risk class** (#59). PR3 should have been CSV + UI first, XLSX as a separate decision.
- **Write fix briefs as invariants**, and ask the implementer to list every path (PR2 retro).
- **Release gate:** `mergeable == MERGEABLE` and a PR Checks run for the head SHA (#58).
- **Batch jobs:** progress across capped runs, every I/O call bounded, per-user caps, and control state only where the service role alone can write (#44).
- **Before the review gate, run only the changed specs** (`--grep`); one full browser pass afterwards (#58).

## Tech debt and follow-ups

**Found while writing this case study (not in the tracker):**

- **Possible contact text in logs (fixed in the follow-up below).** `packages/ai/src/contact.ts` rethrew `JSON.parse` errors with the parser's message embedded. On current Node, that message quotes the start of the invalid input; for example, `JSON.parse('Jane Doe jane.doe@example.com')` throws `Unexpected token 'J', "Jane Doe j"... is not valid JSON` (checked with Node 24.13.1). `extract-contact/route.ts:38-43` logs `error.message`, so a malformed model response could put a fragment of a contact's name or email in the server log.
- **The model is listed as deprecated.** OpenAI's `gpt-4o-mini` model page showed it as "Deprecated" when checked on 2026-12-10 (https://developers.openai.com/api/docs/models/gpt-4o-mini). The model name is a default in `packages/ai/src/contact.ts:17`. Check the page for a shutdown date, plan a model change, and re-test extraction on sample screenshots before switching.
- **The feature tracker is stale.** `docs/features/uhp-outreach-import/task-tracker.md` still says "Planned" at the top, lists PR3 and PR4 as **In Progress** although both merged on 2026-12-09, has no entry for #61, and still lists the `audit_logs` insert policy as a pre-existing open item although #45 restricted it the same day (migration `20261209000004_restrict_audit_logs_insert.sql`).
- **A stale note in the API README.** The Bulk imports row says a staged object left by a 403, 429 or 400 "stays in Storage until the PR4 staging sweeper ships". PR4 has shipped; for UHP files staged under the `uhp` scope, the sweeper now removes them after 24 hours.

## Follow-up fix: model output in error messages (2026-12-10)

Writing this case study turned up the log leak above. The fix is a small follow-up PR (`fix/ai-parse-errors-no-content`).
It's a good example of a careful-looking log line that still leaked.

**The trap.** The route did the right thing on paper. Its comment says
"Only the error message: the screenshot and extracted contact are PII", and it never logs the
error object or the result. But the *message* was built one layer down, in the shared AI package,
and it embedded another error's message. That inner message came from `JSON.parse`, which quotes
the text it failed on. So the route's rule, "messages are safe to log", held only as long as every
function below it kept to the same rule. Nothing checked that.

**The same pattern elsewhere.** Searching for `Error(\`...${(error as Error).message}\`)` in
`packages/ai` found two more model-output parsers with the identical line: the receipt extractor
(expenses, which is financial data) and the project-intake extractor. All three were fixed together.

**The fix: sanitize where the sensitive text first appears.** Keep only the error *type*:

Source: packages/ai/src/contact.ts:78-85 @ a0c922a8
```ts
  try {
    parsed = JSON.parse(content) as Record<string, unknown>;
  } catch (error) {
    // The parser message quotes the start of its input (model output), so only its type is kept.
    throw new Error(
      `Failed to parse contact extraction JSON (${error instanceof Error ? error.name : 'unknown error'})`
    );
  }
```

Fixing it here rather than in each route covers every caller of these three parsers at once:
the UHP route, the expense routes, the Inngest receipt job, invoice OCR and the Telegram project
intake. That includes callers that don't exist yet.

**What it does not cover.** The fix covers the three `JSON.parse` catches only. Errors thrown
earlier, inside the OpenAI SDK, can still contain provider-supplied text, and some callers pass
such errors to logs, API responses, reviewer notes or Inngest failures. Separately, the expense
flow writes successfully parsed receipt fields (vendor, total) to audit metadata and Inngest step
results. The code review of this fix raised both as pre-existing, so they are tracked as a
separate follow-up: map provider failures to fixed error codes, and keep audit and step output to
operational fields.

**The test.** `tests/lib/ai-extraction-parse-errors.test.ts` feeds each extractor malformed
output that starts with fictional personal and financial data (`Jane Doe jane.doe@example.com total
1,234.56 AUD`) to all four entry points (contact, intake, receipt from text, receipt from an image).
Each case asserts the *entire* message, for example `Failed to parse contact extraction JSON
(SyntaxError)`, so anything appended to it also fails. The first version only checked a prefix plus
the absence of a few fragments; the code review pointed out that this would miss new text appended
to the message. On the old code all 4 cases fail, and the received message shows the leak: `Failed to
parse contact extraction JSON: Unexpected token 'J', "Jane Doe j"... is not valid JSON`. After the
fix, 4/4 pass. The `tests/lib` and `tests/api` suites pass too (153 files, 1,327 tests, run before
the test was tightened), as does `pnpm typecheck`.

**The lesson for reviewers.** When a log line prints `error.message`, ask where the message was
built, not just where it is logged. The safe form is the one `parse-sheet/route.ts` already uses: a
fixed label plus `error.name`.

**Recorded follow-ups (tracker and PR bodies):**

- A fresh `batchId` claimed by two users at the same moment can produce a mixed-owner batch (PR1).
- An `UPDATE` of `client_id` onto an archived client gets past the INSERT-only trigger (PR1).
- `uhp_client_attachments` provenance can be rewritten through PostgREST; a trigger like `uhp_clients`' is the fix (PR1, pre-existing).
- `send-telegram` and `volume-points` write routes lack `canWriteUhp` (PR0, Deferred; middleware blocks real workspace sessions).
- UHP files staged before PR4 deployed have no marker and are never swept (PR4, accepted).
- A timed-out Storage remove is not cancelled server-side; reported as `indeterminate` (PR4).
- The bidi cleaner skips U+200E, U+200F and U+061C (PR3 security Nit).
- The result panel still says "Import saved" after Undo; a metrics-period change during refresh can briefly show "could not be refreshed" (PR3).
- A lightweight client-existence endpoint instead of loading full client detail with signed URLs (PR2, Deferred).
- Later, if volume grows: background extraction with a staging table, an indexed `phone_key`, and a batched attachment endpoint. Resume when batches regularly exceed 50 files, extraction times out, `uhp_clients` exceeds about 10k rows, or `uploads` returns 429 (plan §7).
