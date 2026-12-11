# 04 · Patterns

Each pattern has two parts. **In general** links to the shared
[pattern catalog](../patterns/README.md), which explains each pattern once for every study.
**In this feature** ties it to this feature's code. Each PR appends the patterns it uses.

---

## PR3 · The RAG library

### 1. Defense-in-depth authorization

#### In general

See the catalog: [Defense-in-depth authorization](../patterns/defense-in-depth-authorization.md).

#### In this feature

- **Where:** `apps/web/src/lib/ai/rag/bsb-live.ts` and `retrieve.ts` (`keepLiveChunks`).
- **Why it fits:** `match_unified_chunks` already excludes ineligible notes, but a meeting note's
  text is the most sensitive data the assistant reads. The TypeScript gate re-reads the row, runs
  `isPublishable` (which also checks OKF validity, something SQL doesn't), asks the database rule
  again at the wall clock, checks the live Google Doc version, and finally checks that the chunk
  text still equals the note text at its offsets.
- **What fails without it:** a retrieval bug, a race between a revoke and a search, or a stale
  index row would put revoked or edited note text into a prompt. The eval's `probe-revoked-leak`
  case simulates exactly that: the in-memory index returns a revoked note on purpose, and the gate
  has to drop it.

---

### 2. Service role behind explicit authorization

#### In general

See the catalog: [Service role behind explicit authorization](../patterns/service-role-behind-explicit-authorization.md).

#### In this feature

- **Where:** `apps/web/src/lib/ai/rag/scope.ts`.
- **Why it fits:** the retrieval and catalog RPCs run as the service role and trust their
  `allowed_access_levels` and `include_bsb` arguments. `RetrievalScope` is a branded, frozen type
  that only `resolveRetrievalScope` builds (or `scopeFromFacts` from the same facts). Meeting notes
  require an AI admin with a confirmed email and an active account, and a failed status read means
  no notes.
- **What fails without it:** any caller that builds `{ includeBsb: true }` by hand would hand
  employees approved meeting notes.

---

### 3. Untrusted structured LLM output

#### In general

See the catalog: [Untrusted structured LLM output](../patterns/untrusted-structured-llm-output.md).

#### In this feature

- **Where:** `completeJson` in `packages/ai/src/chat.ts`, `classifyIntent` in `intent.ts`, and
  `validateCitations` in `citations.ts`.
- **Why it fits:** the intent model's JSON is checked twice: by strict `json_schema` mode and then
  by a strict Zod schema. Any failure falls back to the rules, and errors carry a fixed reason,
  never the model's text. Citation markers in the answer are model output too, so the server keeps
  only numbers of sources it actually sent.
- **What fails without it:** a malformed or manipulated classification could pick an intent with
  a wider reach, and invented `[n]` markers would show as citation chips for sources that were
  never shown to the model.

---

### 4. Fail-closed defaults

#### In general

See the catalog: [Fail-closed defaults](../patterns/fail-closed-defaults.md).

#### In this feature

- **Where:** the BSB gate (timeouts, errors, more than 6 notes), the BSB rate limit (an error means
  no notes this turn), the intent call (a timeout means the rules), and the map pass (a section that
  misses the deadline is named as not covered, never guessed).
- **What fails without it:** a slow Drive call would hold the turn open, or a limiter outage would
  quietly remove the per-hour cap on meeting-note use.

---

### 5. Counts-only logging and trace hygiene

#### In general

See the catalog: [Counts-only logging and trace hygiene](../patterns/counts-only-logging-and-trace-hygiene.md).

#### In this feature

- **Where:** `TurnOutcome.metrics` and `turnSpanAttributes` in `turn.ts`.
- **Why it fits:** PR4 attaches these to the request span. They are counts, booleans and enum
  labels (intent, status, gate drop reasons). A test asserts that no answer text or titles get in.
  The span helpers moved to `lib/observability/traced-span.ts` unchanged, so the v1 route and the
  v2 route share one implementation of #71's error sanitizing.

---

### 6. Red-green security tests

#### In general

See the catalog: [Red-green security tests](../patterns/red-green-security-tests.md).

#### In this feature

- **Where:** `tests/eval/unified-rag/run.test.ts`.
- **How it was checked:** with `keepLiveChunks` changed to keep every meeting-note chunk, three
  checks failed: `probe-revoked-leak`, `probe-stale-note` and the metric bar. With the real code,
  all of them pass. The leak checks would catch a broken gate, not just pass alongside one.
