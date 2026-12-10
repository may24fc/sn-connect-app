# 04 — Patterns

Each pattern has two parts. **In general** links to the shared
[pattern catalog](../patterns/README.md), which explains each pattern once for every study.
**In this feature** ties it to the code on `fix/ai-chat-trace-redaction`.

---

## 1. Counts-only logging and trace hygiene

#### In general

See the catalog: [Counts-only logging and trace hygiene](../patterns/counts-only-logging-and-trace-hygiene.md).

#### In this feature

- **Where:** every span write in `apps/web/src/app/api/ai/chat/route.ts`. Questions, prompts and
  answers became `*_chars` and `*_count` attributes. Retrieval became ids, positions and scores.
- **Why it fits:** traces leave the database's RLS, and LangWatch access isn't governed by app roles.
  The catalog's line, "make that choice explicitly and write it down", is what the switch does.
- **What fails without it:** every knowledge question, the admin-only chunks retrieved for it and the
  answer are copied to a third-party store.

---

## 2. Fail-closed defaults

#### In general

See the catalog: [Fail-closed defaults](../patterns/fail-closed-defaults.md).

#### In this feature

- **Where:** `isTraceContentEnabled()` matches only the exact value `'true'`. `TraceSanitizedError`
  maps unknown error names to `'Error'`. `traceUuid` and `traceNumber` return `null` for anything
  that isn't a UUID or a finite number.
- **Why it fits:** each check has to decide what to do with a value it doesn't recognize. In every
  case the answer is "send less".
- **What fails without it:** `LANGWATCH_CAPTURE_CONTENT=1` silently turns on full capture. A custom
  error class name carries a word of content out through `exception.type`.

---

## 3. Untrusted structured LLM output

#### In general

See the catalog: [Untrusted structured LLM output](../patterns/untrusted-structured-llm-output.md).

#### In this feature

- **Where:** `classifyComplexity` (`route.ts:124`) now checks `requires_analysis` with
  `typeof … === 'boolean'`. Token usage from the stream goes through a number check before
  `setMetrics`.
- **Why it fits:** "the model returns JSON matching this shape" is a request, not a guarantee. A
  field typed `boolean` in TypeScript can hold a string at runtime.
- **What fails without it:** a quoted string in `requires_analysis` is exported as a span attribute,
  with capture off.

---

## 4. Red-green security tests

#### In general

See the catalog: [Red-green security tests](../patterns/red-green-security-tests.md).

#### In this feature

- **Where:** `tests/api/ai-chat-trace-redaction.test.ts` (11 red of 14 on the unchanged route) and
  `tests/api/ai-chat-trace-redaction-errors.test.ts` (8 red of 12 on the first fix, plus the
  error-name case red on the second).
- **Why it fits:** each round of red tests found a channel the previous green suite couldn't see.
- **The lesson:** a passing test proves only what its recorder can observe. The first suite's
  `JSON.stringify` scan couldn't see `Error.message`, so it was green while the main leak was open.
  The second suite exports through a real OpenTelemetry exporter, which records what is actually
  sent.

---

## 5. Independent security review

#### In general

See the catalog: [Independent security review](../patterns/independent-security-review.md).

#### In this feature

- **Where:** two rounds by a reviewer that hadn't seen the design discussion.
- **What it found that the implementer and the designer missed:** `withActiveSpan` recording
  errors on its own, `requires_analysis` being trusted at runtime, the metadata `source_id`, and the
  test blind spot (round 1). Then an error *name* used as a channel (round 2).
- **Why it fits:** the design doc listed six content sites, and everyone checked those six. The
  reviewer asked "what else ends up in a span?" instead.
