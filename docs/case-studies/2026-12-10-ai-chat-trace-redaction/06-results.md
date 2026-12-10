# 06 — Results

## Status at time of writing (2026-12-11)

| Part | State |
|---|---|
| Metadata-only chat spans, content behind `LANGWATCH_CAPTURE_CONTENT` | Ships in this PR. Two security review rounds, plus a re-check of the round-2 fix. |
| `LANGWATCH_API_KEY` in production | Still set, and still pointing at LangWatch's hosted cloud. Whether to remove it now is the product owner's call. |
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

### F1 — Fetch spans record full URLs, including Supabase filters (high)

`@vercel/otel` records each server-side `fetch` with its full URL. Supabase REST encodes filters in
the query string, so search terms, vendor names and ids reach LangWatch. That affects every route on
the Node.js runtime, not just AI ones: at least 21 server-side queries use `ilike` or `email`
filters. Two fixes keep the spans and drop the query strings. One is an exporter wrapper that
rewrites URL attributes before export. The other is a span processor that overwrites them on start.
`fetch.ignoreUrls` would drop database latency spans entirely. The next PR.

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
