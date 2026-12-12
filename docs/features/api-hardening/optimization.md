# API Hardening Optimization Record

## Scope

Security, reliability, and complexity of the Control Hub route handlers in `apps/web/src/app/api`. The baseline was audited on 2026-12-02 against the sources below. Task status is tracked in [task-tracker.md](./task-tracker.md).

## Standards Used

- Design: [Microsoft Azure API Guidelines](https://github.com/microsoft/api-guidelines/blob/vNext/azure/Guidelines.md), [Zalando RESTful API Guidelines](https://opensource.zalando.com/restful-api-guidelines/), [Google AIP](https://google.aip.dev/) (158 pagination, 134 partial update, 155 idempotency, 193 errors)
- Errors: [RFC 9457 Problem Details](https://www.rfc-editor.org/rfc/rfc9457.html)
- Security: [OWASP API Security Top 10 (2023)](https://api-security.owasp.org/editions/2023/en/0x11-t10/)
- Framework: [Next.js data security](https://nextjs.org/docs/app/guides/data-security), [authentication](https://nextjs.org/docs/app/guides/authentication), [CVE-2025-29927 postmortem](https://vercel.com/blog/postmortem-on-next-js-middleware-bypass)
- Database: [Supabase securing your API](https://supabase.com/docs/guides/api/securing-your-api), [PostgREST reserved characters](https://docs.postgrest.org/en/stable/references/api/url_grammar.html#reserved-characters)

## Baseline Audit (2026-12-02)

| Metric | Value |
| --- | --- |
| Route files / exported handlers | 333 / 552 |
| Route files using a domain `_lib.ts` helper | 210 |
| Distinct auth/context helper functions | 37 |
| Shared handler wrapper | none |
| Hand-written `NextResponse.json` calls | 3,571 |
| `console.*` calls in API code / shared logger | 925 / none |
| Mutating route files without any Zod call | 62 of 233 (many are bodiless actions) |
| `request.json()` calls guarded against malformed JSON | 62 of 221 |
| `select('*')` in API code | 289 |
| Route files using the service-role client | 158 |
| Routes with rate limiting | 2 |
| API test files | 74 |

What already matches practice: authorization happens in handlers through domain helpers rather than middleware; the middleware is explicitly not a security boundary; errors mostly use `{ error, details? }` with appropriate status codes; and Zod validation and shared pagination are widely used.

## Findings

| ID | Finding | OWASP | Status |
| --- | --- | --- | --- |
| P0-1 | User `search` text interpolated into PostgREST `.or()` filters, usually on the service-role client | API1/API8 | Implemented |
| P0-2 | Raw PostgreSQL/PostgREST messages returned in 500 responses (45 sites) | API8 | Implemented |
| P0-3 | Department/division/document POST spread the unvalidated body into the insert | API3 | Implemented |
| P0-4 | No shared rate limiting | API4/API6 | Implemented (local and production) |
| P0-5 | Finance/expense RPC errors returned as 409 with the raw message | API8 | Implemented |
| P1-1 | No handler wrapper; auth, parsing, errors, and logging repeated per handler | - | In progress (tickets domain on `withRoute`) |
| P1-2 | Two error contracts; `lib/errors.ts` `apiError()` unused | - | Implemented (registry removed) |
| P1-3 | Unguarded `request.json()` turns malformed JSON into a 500 | - | Implemented (all sites) |
| P1-4 | Full rows returned (`select('*')`) instead of response DTOs | API3 | In progress (tickets domain uses explicit columns; attachment `file_path` no longer returned) |
| P2-1 | No structured logging, request IDs, or tracing | - | In progress (`logEvent` and request IDs on `withRoute` routes) |
| P2-2 | No `server-only` guard on the service-role client; mock auth not blocked in production middleware | API8 | Implemented (mock auth); `server-only` skipped as redundant |
| P2-3 | Export downloads navigate to the file, so errors show raw JSON | - | Implemented (all API file downloads) |

### P0-1 Filter injection (Implemented)

**Evidence.** On local Supabase (`bank_registry`, 35 rows), the old pattern returned all 35 rows for the search `nomatchzz%,id.not.is.null,bank_name.ilike.%nomatchzz`, and returned a PostgREST error for input containing `,"\()`. With quoting, both cases return 0 rows. Normal searches return identical counts (17 for "bank", 1 for "BDO"). Quoted ISO timestamps match raw ones in range filters.

**Solution.** [`buildIlikeAnyFilter`](../../../apps/web/src/lib/api/postgrest-filter.ts) and `quotePostgrestValue` wrap the value as a PostgREST quoted literal and backslash-escape `"` and `\`. Column names stay trusted constants. Interpolations that remain unquoted use server-computed dates, database IDs, or validated UUIDs.

```mermaid
flowchart LR
  A["?search=x%,id.not.is.null"] --> B{Filter builder}
  B -- before --> C["title.ilike.%x%,id.not.is.null%<br/>extra OR condition: all rows"]
  B -- after --> D["title.ilike.&quot;%x%,id.not.is.null%&quot;<br/>one literal: matching rows only"]
```

### P0-2 Database error leakage (Implemented)

[`internalErrorResponse(context, error, message)`](../../../apps/web/src/lib/api/responses.ts) logs `{ code, message }` server-side and returns `{ error: message }` with status 500. PostgREST `details` is not logged because it can contain row values, such as the conflicting email in a unique violation.

### P0-3 Mass assignment (Implemented)

Strict Zod schemas allowlist `name`, `description`, and (departments only) `head_id`. Unknown keys such as `id`, `created_by`, or `deleted_at` return 400 before any insert, and malformed JSON returns 400 instead of 500.

`POST /api/documents` followed the same pattern: it spread the body into the insert. It now accepts only the document metadata, and `file_path` must sit inside the target employee's storage folder (`<employee_id>/...`, no `..`).

### P0-4 Rate limiting (Implemented)

**Problem.** Only three routes had any limit, each with its own mechanism. AI, document-extraction, invitation, and export routes could be called without bound, which is both a cost risk and a data-scraping risk.

**Solution.** A Postgres token bucket, chosen by the user over Redis or WAF rules. It generalizes the existing inquiry limiter: `api_rate_limit_buckets` is keyed by (scope, SHA-256 of the user ID), and `consume_api_rate_limit` locks the row, refills, and consumes atomically, so all serverless instances share one budget. Expired buckets are deleted on each call. The table and function are service-role only with forced RLS. `enforceRateLimit` runs after authentication and authorization and before the expensive work, so rejected callers don't spend budget. It fails open, so a limiter outage cannot take down the protected routes.

```mermaid
flowchart LR
  Q[Request] --> A[Auth + role checks]
  A -- denied --> X[401/403, no budget spent]
  A --> L["enforceRateLimit(policy, user.id)"]
  L --> R["consume_api_rate_limit RPC<br/>(service role, row lock)"]
  R -- allowed --> W[AI call / extraction / invite / export]
  R -- empty --> T["429 + Retry-After"]
  R -. RPC error .-> W
```

**Coverage.** 21 routes across nine policies: `aiChat`, `aiSuggestions`, `aiDocumentExtraction`, `aiKnowledgeUpload`, `invitations`, `exports`, `bulkImports` (20/h; applications, expenses, ad-spend imports), `outboundMessages` (30/h; announcement reminders, UHP Telegram sends), and `uploads` (120/h; upload staging). The current list is in the [API docs](../../apps/web/api/README.md#rate-limiting).

**Trade-offs.** Each protected request adds one database round trip (local: p50 8.5 ms, p95 16.5 ms over 100 RPC samples, 2026-12-02). That is small next to the LLM calls, file parsing, and exports it guards. Fail-open trades enforcement during a database incident for availability. Budgets are per user and per policy; routes sharing a policy share one budget.

### P0-5 Finance RPC conflicts (Implemented)

**Evidence.** Five finance routes returned every RPC error's `message` as 409. Their functions raise user-facing rules with plain `RAISE EXCEPTION '...'` (SQLSTATE `P0001`), but constraint, permission, or connectivity errors would also have been passed through. A local probe of `create_finance_wise_batch` confirmed PostgREST reports `{"code":"P0001","message":"Select between 1 and 1000 invoices"}`.

**Solution.** `rpcErrorResponse` returns the message with 409 only for `P0001`, and logs and genericizes everything else (500). New business rules raised with `RAISE EXCEPTION '<message>'` keep working without route changes. A rule raised with a custom `ERRCODE` would need to be added to the mapping.

### P1-3 Malformed JSON (Implemented)

Where the parsed body goes straight into Zod `safeParse`, `request.json().catch(() => null)` turns a syntax error into the route's own validation 400 instead of a thrown 500. A script classified the call sites and changed 126 of them. The remaining sites, which use the body before validation, now reject non-object bodies with an explicit 400 through [`isJsonObject`](../../../apps/web/src/lib/api/request-body.ts) or a local try/400 (webhooks). One of them, `users/[id]/leaderboard-preferences`, used to clear the saved preference when sent an empty or malformed body.

### P2-3 Export errors in the page (Implemented)

```mermaid
flowchart LR
  B[Export button] --> F["downloadFromApi(url)"]
  F --> R{response.ok?}
  R -- yes --> D["Blob saved with Content-Disposition filename"]
  R -- "no (401/403/429/500)" --> E["ApiError(message) -> toast / inline alert"]
```

Before this change, the Expense Desk export (`window.open`) and the finance snapshot CSV (a plain link) navigated to the API, so a 429 rendered as raw JSON in a tab. Round 4 moved the remaining file downloads too: the expense import templates, the monthly expense report, and the finance "Download current PDF".

### P1-1 Target handler design (In progress)

Implemented as [`withRoute`](../../../apps/web/src/lib/api/route.ts), with [`logEvent`](../../../apps/web/src/lib/observability/logger.ts) for structured logging, and now used by the whole tickets domain ([`/api/tickets`](../../../apps/web/src/app/api/tickets/route.ts), `[id]`, comments, attachments, and assignees). The segment type is inferred from the `params` schema, so dynamic routes satisfy Next's route-signature check without extra generics. Response bodies were unchanged apart from dropping the unused `share_resolution_in_telegram`; invalid list filters now return 400 instead of reaching the database. Attachment responses no longer expose the storage `file_path`. The `invalidParams` option keeps the existing 404 for malformed IDs. Migration order: one domain per change (suggested: announcements, resources, expenses), each with its existing tests plus a real-stack API check.

```mermaid
flowchart LR
  R[Request] --> W["withRoute(options, handler)"]
  W --> A["auth: active role via domain access layer"]
  A --> V["validate: Zod params, query, body (400 on failure)"]
  V --> H["handler: service call on the RLS client by default"]
  H --> M["map: DTO + status"]
  W -. catch .-> E["one error format + request ID + structured log"]
```

Pilot in the tickets domain. Migrate one domain at a time, and use `apps/web/src/lib/observability/timing.ts` for phase timing. Measure latency per the repository's latency rules if the wrapper changes request work.

## Relevant Code Map

| Area | Code | Tests |
| --- | --- | --- |
| Filter escaping | [postgrest-filter.ts](../../../apps/web/src/lib/api/postgrest-filter.ts), [tickets](../../../apps/web/src/app/api/tickets/route.ts), [employees](../../../apps/web/src/app/api/employees/route.ts), [uhp/clients](../../../apps/web/src/app/api/uhp/clients/route.ts), [banks](../../../apps/web/src/app/api/banks/route.ts) | [postgrest-filter.test.ts](../../../tests/lib/postgrest-filter.test.ts), [collections-route.test.ts](../../../tests/api/collections-route.test.ts), [uhp-client-list-filters-route.test.ts](../../../tests/api/uhp-client-list-filters-route.test.ts) |
| Error responses | [responses.ts](../../../apps/web/src/lib/api/responses.ts), [weekly-commitments/[id]](../../../apps/web/src/app/api/weekly-commitments/[id]/route.ts), [projects/milestones/[id]](../../../apps/web/src/app/api/projects/milestones/[id]/route.ts), [unused apiError](../../../apps/web/src/lib/errors.ts), [client ApiError](../../../apps/web/src/lib/api-error.ts) | [api-responses.test.ts](../../../tests/lib/api-responses.test.ts), [admin-projects-overview-route.test.ts](../../../tests/api/admin-projects-overview-route.test.ts), [milestone-completion-checklist.test.ts](../../../tests/api/milestone-completion-checklist.test.ts) |
| Input schemas | [departments](../../../apps/web/src/app/api/departments/route.ts), [divisions](../../../apps/web/src/app/api/divisions/route.ts), [documents](../../../apps/web/src/app/api/documents/route.ts) | [departments-divisions-create-route.test.ts](../../../tests/api/departments-divisions-create-route.test.ts), [request-body-guards.test.ts](../../../tests/api/request-body-guards.test.ts) |
| Rate limiting | [migration](../../../supabase/migrations/20261202000006_api_rate_limits.sql), [rate-limit.ts](../../../apps/web/src/lib/api/rate-limit.ts), [ai/unified-chat](../../../apps/web/src/app/api/ai/unified-chat/route.ts) (replaced `ai/chat` in PR6), [ai/suggestions](../../../apps/web/src/app/api/ai/suggestions/route.ts), [expenses/extract](../../../apps/web/src/app/api/expenses/extract/route.ts), [users/invite](../../../apps/web/src/app/api/users/invite/route.ts), [directory/export](../../../apps/web/src/app/api/directory/export/route.ts), [expenses/import](../../../apps/web/src/app/api/expenses/import/route.ts), [uploads/staging](../../../apps/web/src/app/api/uploads/staging/route.ts), [uhp/clients/send-telegram](../../../apps/web/src/app/api/uhp/clients/send-telegram/route.ts), [API docs](../../apps/web/api/README.md#rate-limiting) | [rate-limit.test.ts](../../../tests/lib/rate-limit.test.ts), [api-rate-limits.rls.test.ts](../../../tests/rls/api-rate-limits.rls.test.ts), [finance-expense-export-route.test.ts](../../../tests/api/finance-expense-export-route.test.ts) |
| Finance RPC errors | [responses.ts](../../../apps/web/src/lib/api/responses.ts), [wise-batches](../../../apps/web/src/app/api/finance/wise-batches/route.ts), [expenses decide](../../../apps/web/src/app/api/expenses/[id]/decide/route.ts), [finance review](../../../apps/web/src/app/api/finance/review/route.ts) | [api-responses.test.ts](../../../tests/lib/api-responses.test.ts), [finance-wise-batch-eligibility-route.test.ts](../../../tests/api/finance-wise-batch-eligibility-route.test.ts) |
| Malformed JSON | 104 route files under [app/api](../../../apps/web/src/app/api), e.g. [jobs](../../../apps/web/src/app/api/jobs/route.ts); [request-body.ts](../../../apps/web/src/lib/api/request-body.ts), [leaderboard-preferences](../../../apps/web/src/app/api/users/[id]/leaderboard-preferences/route.ts) | [jobs-route.test.ts](../../../tests/api/jobs-route.test.ts), [request-body-guards.test.ts](../../../tests/api/request-body-guards.test.ts) |
| Middleware and error contract | [middleware.ts](../../../apps/web/middleware.ts), [errors.ts](../../../apps/web/src/lib/errors.ts), [client ApiError](../../../apps/web/src/lib/api-error.ts) | [middleware-auth.test.ts](../../../tests/middleware-auth.test.ts) |
| Export downloads | [download.ts](../../../apps/web/src/lib/download.ts), [Expense Desk](<../../../apps/web/src/app/(app)/(admin)/admin/expenses/page.tsx>), [FinanceReportControls](../../../apps/web/src/components/finance/FinanceReportControls.tsx), [useDirectory](../../../apps/web/src/hooks/useDirectory.ts), [useExpenseImport](../../../apps/web/src/hooks/useExpenseImport.ts), [ImportExpensesDialog](../../../apps/web/src/components/admin/ImportExpensesDialog.tsx) | [export-rate-limit.spec.ts](../../../e2e/integration/export-rate-limit.spec.ts), [expense-downloads.spec.ts](../../../e2e/integration/expense-downloads.spec.ts), [useExpenseImport.test.tsx](../../../tests/hooks/useExpenseImport.test.tsx) |
| Route wrapper and logging | [route.ts](../../../apps/web/src/lib/api/route.ts), [logger.ts](../../../apps/web/src/lib/observability/logger.ts), [tickets route](../../../apps/web/src/app/api/tickets/route.ts), [tickets _lib](../../../apps/web/src/app/api/tickets/_lib.ts), [ticket detail](../../../apps/web/src/app/api/tickets/[id]/route.ts), [API docs](../../apps/web/api/README.md#route-handler-wrapper) | [api-route.test.ts](../../../tests/lib/api-route.test.ts), [tickets-api.spec.ts](../../../e2e/integration/tickets-api.spec.ts) |
| Deferred | [finance decide RPC route](../../../apps/web/src/app/api/expenses/[id]/decide/route.ts), [middleware](../../../apps/web/middleware.ts), [service-role client](../../../apps/web/src/lib/supabase/server.ts), [forgot-password rate limit](../../../apps/web/src/app/api/auth/forgot-password/route.ts) | - |

## Measurements

The P0-1 to P0-3 changes alter filter-string construction, error bodies, and input validation only; they add no queries, and no speed claim is made.

| Measurement | Date / commit base | Environment | Samples | p50 | p95 |
| --- | --- | --- | --- | --- | --- |
| `consume_api_rate_limit` RPC via supabase-js (service role) | 2026-12-02 / `22117c3d` + working tree | local Supabase, Windows host | 100 (5 warmups) | 8.5 ms | 16.5 ms |

This is the added cost per protected request. End-to-end route latency before and after was not measured, because the protected routes are dominated by LLM, parsing, or export work. To measure it, run `pnpm performance:latency --label before`/`--label after` on a chosen export route.

## Change Log

- 2026-12-02 (round 4): P0-3 extended to documents; P0-4 extended to 8 more routes (3 new policies); P1-1 and P1-4 cover the whole tickets domain; P1-3 and P2-3 complete. Also declared `packages/ui`'s own dependencies after finding that a round-3 removal had dropped `@radix-ui/react-switch` from the lockfile. Validation: web typecheck, full Vitest (stale `window.open` assertions rewritten), `tests/api/request-body-guards.test.ts` (4), real-stack `tickets-api.spec.ts` (4) and `expense-downloads.spec.ts` (1), web/www builds, `pnpm e2e:hygiene`, and Biome (211 files, no regressions). No latency claim: the new limiter calls add the measured RPC cost above to bulk/outbound/upload routes only.

- 2026-12-02 (production): `20261202000006` applied to production alone (dry run listed only that file); verified read-only via the linked migration list and an anonymous RPC call that returned HTTP 401.
- 2026-12-02 (round 3): `withRoute` and `logEvent` piloted on `/api/tickets` (P1-1, P1-4, and P2-1 in progress). Validation: unit tests (5), a type-level route-signature check, real-stack `tickets-api.spec.ts` (2), full Vitest (1,212 tests), and web/www builds. The wrapper adds no database work, so no latency change is claimed; its `Server-Timing: route` metric can be sampled with `pnpm performance:latency` once more routes migrate.
- 2026-12-02 (round 2): Implemented P0-5, P1-2, P1-3, P2-2 (mock auth), and P2-3. Validation: P0001 probe on local PostgREST, unit and route tests (including regression cases that fail on the old code), the real-stack Playwright spec `e2e/integration/export-rate-limit.spec.ts`, full Vitest (197 of 198 files; the failure is unrelated untracked SFO work), web typecheck, and Biome (165 files, no regressions). No latency effect is claimed: no queries were added.
- 2026-12-02: P0-4 implemented: database token bucket (`20261202000006`, local only) and `enforceRateLimit` on 13 routes. Validation: SQL checks, RLS test (3), unit tests (3), 6 route test files (21 tests), web typecheck, and Biome. RPC overhead was measured as above.
- 2026-12-02: Baseline audit recorded. Implemented P0-1 (21 search filters plus the banks and UHP date-range filters), P0-2 (45 responses), and P0-3 (2 routes). Validation: local PostgREST probe, web typecheck, 16 Vitest files / 94 tests, and a Biome comparison against HEAD with no new diagnostics. P0-4, P0-5, P1, and P2 remain planned or deferred.
