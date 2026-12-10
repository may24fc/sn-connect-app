# 02 — Design: metadata by default, content by explicit choice

> Written before code. Line numbers refer to `main` at `b7611fda`.

## Chosen design

1. **One switch, read in one place.** A server-only helper in `apps/web/src/lib/observability/`
   returns `true` only when `LANGWATCH_CAPTURE_CONTENT === 'true'`. Any other value, or no value,
   means off. It's read per call, so tests can toggle it.
2. **Every content site in `apps/web/src/app/api/ai/chat/route.ts` goes behind the switch:**
   `:253`, `:311`, `:325`, the source titles in `:328-336`, `:405`, `:444` and `:497`. With the switch
   off, the span gets a metadata equivalent instead:

| Site | Content (switch on only) | Metadata (always) |
|---|---|---|
| request input `:253` | question text | `ai.chat.question_chars` |
| retrieval input `:311` | search query | `rag.query_chars`, `rag.query_includes_history` |
| RAG contexts `:325` | chunk text (`setRAGContexts`) | none extra (the output below covers it) |
| retrieval output `:328` | source titles | `matchCount`, and for each match `sourceId`, `chunkIndex`, `similarity` |
| LLM input `:405` | prompt messages | `ai.chat.prompt_message_count`, `ai.chat.prompt_chars` |
| LLM output `:444` and request output `:497` | answer text | `ai.chat.answer_chars` |

3. **What stays:** the opaque user and thread ids, role, access levels, model, token usage,
   complexity, outcome and timings. These are what you need for latency and quality triage, and none
   of them is content.
4. **The refusal output (`:269`)** is a fixed string the server wrote, not user content, so it
   stays.
5. **Documentation:** the variable goes in the env example file and the AI observability docs, with
   the caveat below.

## Alternatives considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| **A. Remove content capture permanently** | Simplest; nothing to misconfigure | A self-hosted LangWatch is mostly useful for reviewing answer quality, which needs content. The owner chose self-hosting, so removing this outright would decide their question for them. | Rejected |
| **B. Content behind an explicit switch, at each call site** | Safe default; each site is visible and testable; a one-variable decision later | Each new span must remember to use the switch | **Chosen** |
| **C. Regex PII scrubbing of content** | Keeps "most" content | Scrubbing never catches everything, and admin-only document text isn't PII-shaped. It would still leave the restricted documents. | Rejected |
| **D. A span processor that strips content attributes before export** | One place covers every route | Depends on the SDK's internal attribute names, so an SDK upgrade could silently re-enable leaks. It's harder to test, and the routes would still look like they capture. | Rejected for now. Worth revisiting if more AI routes add tracing. |

## The caveat when content is on

With `LANGWATCH_CAPTURE_CONTENT=true`, an admin's request records **admin-only** chunk text. Anyone
who can open the LangWatch project can read it, whatever their role in the app. So turning content
on is a choice about who can access LangWatch, not just a choice about the variable. The env docs
say this next to the variable.

## Test strategy

- **Unit, red-green:** mock `getLangWatchTracer` with a recording span (input, output, RAG contexts,
  attributes) and run one knowledge request with a sentinel question and chunk text.
  - Switch unset: assert the sentinel strings appear **nowhere** in anything the spans recorded, and
    that the metadata attributes are present. This fails on today's code.
  - Switch `true`: assert the question, contexts and answer are recorded. This is the opt-in proof.
  - Switch set to `'1'` or `'TRUE'`: assert it's still off (an exact match only).
- **Existing suites** (`ai-chat-route`, `ai-chat-cache-removal`, `unified-ai-chat-route`) stay green
  unchanged. Chat behavior doesn't move.
- **No real-stack run needed.** Traces are only exported when the key is set, and local runs don't
  set it. The proportional-validation rule applies.

## Risks

| Risk | Mitigation |
|---|---|
| Losing the ability to debug a bad answer | The ids and the conversation in `ai_messages` remain, and an authorized admin can read the saved conversation in the app. Content capture can be enabled on a self-hosted instance. |
| A future span adds content without the switch | The sentinel test covers every span in this route. The catalog pattern and the env docs name the rule. |
| Traces already in the cloud project | Out of scope. Deleting them is the owner's call (see `01-problem.md`). |
