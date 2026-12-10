# 07 — Study guide

## Takeaways

1. **Traces are copies of data in a place with weaker rules.** They sit outside RLS, under someone
   else's retention policy, and readable by everyone with a dashboard login.
2. **Redact by type, not by site.** "Don't call `setInput` with the question" misses the channels you
   didn't write. "A span field holds only validated numbers, booleans, known enum labels and UUIDs"
   covers them.
3. **Errors are content.** Error messages quote prompts, rows and model output. Error *names* can
   carry text too, if anything can set them.
4. **Know when your SDK acts for you.** `withActiveSpan` records errors before your `catch` runs, so
   the only place to sanitize is inside the callback.
5. **Test what's exported, not what you called.** A mock tracer sees the calls you predicted. An
   in-memory exporter sees what would actually leave.
6. **Fail closed on configuration.** Only the exact value `'true'` enables capture. A typo sends
   less, never more.

## Glossary

- **Span:** one timed operation in a trace, with attributes, a status and events.
- **Exception event:** the event `recordException` adds: `exception.type`, `exception.message` and
  `exception.stacktrace`.
- **Exporter:** the component that sends finished spans somewhere. `LangWatchExporter` sends them to
  LangWatch. `InMemorySpanExporter` keeps them in an array for tests.
- **Span processor:** a hook that runs when a span starts and ends, before export.
- **Sentinel:** a made-up string that can't appear by accident, so its presence proves a leak.
- **Content capture:** recording the actual inputs and outputs (prompts, documents, answers) on
  spans, as opposed to metadata about them.

## Practice exercises

### 1. Find another channel

Read every `setAttribute`, `setInput`, `setOutput`, `setStatus` and `recordException` call in
`apps/web/src/app/api/ai/chat/route.ts`. For each value, decide its type at runtime, not in
TypeScript. Is any value derived from the request, the database or a model without a check? Write
the sentinel test before you change anything.

### 2. Redact fetch URLs (F1)

Write an exporter wrapper that takes a `SpanExporter`. Before delegating, it strips the query string
from `http.url` and `url.full` on each span. Wire it into `apps/web/src/instrumentation.ts`. Prove
it with an `InMemorySpanExporter` and a fetch span whose URL carries a sentinel in the query.
Then answer: why does this keep database latency visibility when `fetch.ignoreUrls` wouldn't?

### 3. The error-name channel

Write an error class whose `name` is set from a constructor argument. Throw it from a mocked
generation call and show what `exception.type` and the first stack line contain, before and after
the allow-list.

### 4. Switch semantics

Change `isTraceContentEnabled` to `Boolean(process.env.LANGWATCH_CAPTURE_CONTENT)` and run the tests.
Which values flip, and which test catches it?

## Self-check questions

1. Why is the switch read per request instead of once at module load?
2. Why does `TraceSanitizedError` keep the original on `.original` and not on `cause`?
3. Why are lengths and counts kept when content is off?
4. The first test file passed on code that still leaked error messages. Why?
5. With content capture on, who can read admin-only knowledge?
6. Why sanitize inside `withActiveSpan`'s callback and not in the route's outer `catch`?

<details>
<summary>Answers</summary>

1. Tests can toggle it without reloading modules. It doesn't make live toggling possible, because on
   Vercel an env change needs a redeploy anyway. Reading it once per request into a local also
   guarantees every span in one request follows the same decision.
2. OpenTelemetry doesn't export arbitrary properties, but some tooling walks the `cause` chain. The
   outer catch unwraps `.original` for the server log, so nothing is lost.
3. They let you triage quality and cost without reading anything: empty answers, oversized prompts,
   unusual question lengths.
4. Its scan used `JSON.stringify`, which drops `Error.message` and `stack`. Its mock tracer also
   skipped LangWatch's automatic error recording, so the leak never reached what the test inspected.
5. Anyone with access to the LangWatch project, whatever their role in the app. Turning capture on is
   a decision about LangWatch access.
6. The SDK records the status and the exception before rethrowing, so by the time the outer catch
   runs, the message is already on the span.

</details>

## Further reading

- OpenTelemetry, [Recording errors](https://opentelemetry.io/docs/specs/otel/trace/exceptions/)
- OWASP, [Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)
- Pattern catalog: [Counts-only logging and trace hygiene](../patterns/counts-only-logging-and-trace-hygiene.md),
  [Untrusted structured LLM output](../patterns/untrusted-structured-llm-output.md)
