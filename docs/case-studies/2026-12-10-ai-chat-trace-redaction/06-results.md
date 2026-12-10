# 06 — Results

## Status at time of writing (2026-12-11)

| Part | State |
|---|---|
| Metadata-only chat spans, content behind `LANGWATCH_CAPTURE_CONTENT` | Ships in this PR. Two security review rounds, plus a re-check of the round-2 fix. |
| `LANGWATCH_API_KEY` in production | Still set, and still pointing at LangWatch's hosted cloud. Whether to remove it now is the product owner's call. |
| URL and credential redaction for every span (F1) | Ships in `fix/trace-url-redaction`. Credentials exported before it need rotating (see F1). |
| Traces already in the cloud project | Unchanged. Deleting them is the product owner's call. |
| Self-hosted LangWatch | Not started. Waiting on a hosting decision. |

## Shipped vs acceptance criteria

| # | Criterion (`01-problem.md`) | Result |
|---|---|---|
| 1 | By default no chat span records the question, search query, chunk text, source titles, prompt or answer | **Met**, and extended to error messages, error names and model-returned values, which review found as extra channels |
| 2 | Spans keep what's needed for triage | **Met:** ids, lengths, counts, validated scores, UUID source ids, model, usage, complexity and outcome. Failures still show as error status with one exception event. |
| 3 | Content only through an explicit server-only switch, off by default | **Met:** exact `'true'` only, read per request, no `NEXT_PUBLIC_` exposure |
| 4 | Red on today's code, plus proof that the switch turns content on | **Met:** 11 red in the first file, 8 red in the second, plus the error-name case. Switch-on cases pass. |
| 5 | Chat behavior unchanged | **Met:** the five route suites pass unchanged, and the client error strings and server logs are identical |

## Measured impact

- **Content sent per chat request with the default settings:** before, the question, the search
  query, every retrieved chunk, source titles, the full prompt and the answer twice. After, none of
  them.
- **Latency and cost:** no measurable change is expected. The change adds a few length and type
  checks per request. Not measured.

## What worked

- **Reading the SDK's source.** "Does `withActiveSpan` record errors?" was answered from
  `langwatch@0.20.0`'s source map, not from docs. The answer (yes, before the route's catch runs)
  decided where the fix had to go.
- **The real exporter.** Swapping the mock for `InMemorySpanExporter` turned "we don't call
  `setInput`" into "nothing exported contains the sentinel". It showed the leaks on its first run.
- **A switch, not a deletion.** The owner chose self-hosting, where reviewing content is the point.
  This change keeps that a one-variable decision rather than making it for them.

## What was harder than expected

- **Scope kept growing, for good reasons.** The design listed six content sites. Review found four
  more channels: error messages, error names, a model-returned field and an untyped metadata id. The
  fix that held was a rule (validated types only), not a longer list of sites.
- **The lockfile.** Declaring `@opentelemetry/sdk-trace-base` for the tests also changed an
  unrelated vitest peer variant. We deferred the declaration instead of hand-editing the lockfile.

## What we would change next time

- Start the test with the real exporter. A mock of the tracer can only see the calls you expected.
- Write the design as a rule ("a span field holds only…") from the start, and list the sites only as
  examples of the rule.

## Tech debt and follow-ups

### F1 — Spans recorded full URLs, including filters and credentials (done)

`fix/trace-url-redaction` adds `RedactingSpanExporter`
(`apps/web/src/lib/observability/redacting-span-exporter.ts`). `apps/web/src/instrumentation.ts` now
exports **only** through it, for every route, not just AI.

**What an inventory of every outbound and incoming URL found** (no values recorded here):

| Where | What sat in the URL | Lifetime |
|---|---|---|
| Telegram Bot API (`apps/web/src/lib/telegram.ts`, project-intake file download) | the bot token, in the **path** | long-lived: rotate |
| Inngest event API (`apps/web/src/lib/inngest/client.ts`) | the event key, in the path | long-lived: rotate |
| n8n webhooks (four call sites) | the webhook id, in the path | long-lived: rotate |
| Incoming Mux webhook (`apps/web/src/app/api/resources/mux/webhook/route.ts`) | a shared token, in the query, recorded through the incoming request target | long-lived: rotate |
| Supabase REST filters | search terms, vendor names, ids | data, not credentials |
| Supabase signed Storage URLs and Mux upload URLs | signed tokens and object keys | short-lived, expire on their own |

**What changed:**

- **Every export path redacts.** `@vercel/otel` defaults to `auto` span processors, which also send the
  *original* span to Vercel's runtime exporter and to any configured OTLP collector. A wrapper around
  the LangWatch exporter alone left those paths open. `register()` now passes one explicit processor
  (redaction, then LangWatch), with no `auto`. The cost: Vercel's own trace export and OTLP collectors
  no longer receive spans. Tests call the real `register()` and watch all four sinks.
- **Credentials in paths, not just queries.** Telegram `bot<id>:<token>` segments, Inngest `/e/<key>`
  and everything after the n8n `/webhook/` are replaced. A generic rule replaces path segments of 32 or
  more token-like characters that aren't UUIDs or slug-like names.
- **Every text field.** Span names, URL attributes (`http.url`, `http.target`, `next.span_name`,
  `http.referer`, `vercel.matched_path`, `resource.name`), status messages, exception messages and
  stacks, and link attributes. URLs are found by pattern, including ones glued to punctuation or
  written without a scheme.
- **Incoming paths.** `http.target` becomes the route template when one exists, so raw dynamic
  segments aren't exported.
- **Storage.** Everything after a Storage route prefix is replaced, bucket included on the signed,
  public and upload routes.

**Review:** round 1 found two blockers: the `auto` export path, and credentials in URL paths, which led
to the inventory above. It also found four should-fixes. Round 2 found one more channel: query strings in
free text that the URL matcher didn't recognize (`(/api/x?token=…)`, `//localhost/x?token=…`). Free text
now redacts anything *query-shaped* (`?name=value`, `&name=value`) wherever it appears, without needing
to recognize a URL first. Prose such as `Is it ready?` is untouched; `R&D budget=5` over-redacts, which is
the safe direction.

**What code can't fix:** credentials already exported before this change sit in the LangWatch cloud
project. Rotating them and deleting the stored traces are actions for the product owner.

### F2 — Declare the OpenTelemetry packages (low)

`@opentelemetry/api` (used by the route) and `@opentelemetry/sdk-trace-base` (used by the tests)
resolve only through `shamefully-hoist`. Declare both in one dependency chore with a reviewed
lockfile diff.

### F3 — A retrieval failure leaves the request span unended (low)

The outer catch never ends `requestSpan`, so a request that fails in retrieval exports no request
span. This predates the change. End the span in the outer catch.

### F4 — LangWatch's own capture modes (watch)

The SDK exports `DataCaptureMode`, `shouldCaptureInput` and `shouldCaptureOutput`. If more AI routes
add tracing, a route-wide SDK setting may beat a per-route switch. It would need the same
real-exporter test to prove it covers errors.
