# 01 — Problem: the knowledge chat sends its conversations to the trace store

> Line numbers refer to `main` at `b7611fda`.

## Why this matters now

The Control Hub sends OpenTelemetry traces to LangWatch whenever `LANGWATCH_API_KEY` is set
(`apps/web/src/instrumentation.ts:4-15`). That key is set in production, and the instance is
LangWatch's hosted cloud. The plan is to move to a self-hosted LangWatch, but until then, whatever a
span records leaves the company's infrastructure. It sits outside the database's RLS, under a
separate retention policy, and anyone with a LangWatch login can read it.

Two other AI features already follow a "metadata only" rule for traces:
- `apps/web/src/lib/performance/insights/answer-stream.ts:170` says "Metadata only: prompts, answers,
  and reflection text never leave in traces", and records counts and modes.
- The résumé jobs record character counts and scores, never résumé text
  (`apps/web/src/lib/inngest/functions/evaluate-resume.ts:223-232`, `:292-297`).

The knowledge chat route is the outlier.

## What the chat route records today

`apps/web/src/app/api/ai/chat/route.ts`, per request:

| Span | Line | Records | Why it's sensitive |
|---|---|---|---|
| `ai-chat-request` | `:253` | the user's question, verbatim | Free text. Staff ask about their own leave, pay or health. |
| `supabase-pgvector-retrieval` | `:311` | the search query (the question plus recent history) | Same, and also earlier turns. |
| `supabase-pgvector-retrieval` | `:325`, via `buildLangWatchRagContexts` at `:167-173` | the full text of every retrieved chunk | For admins this includes **admin-only** knowledge. A LangWatch viewer sees it whatever their app role. |
| `supabase-pgvector-retrieval` | `:328-336` | source titles, ids and similarity scores | Titles can name restricted documents. |
| `openai-rag-generation` | `:405` | the full prompt: system prompt, chunks, history and question | All of the above in one place. |
| `openai-rag-generation` | `:444` | the full answer | Built from the above. |
| `ai-chat-request` | `:497` | the full answer again | Same. |

The spans also carry opaque ids: `langwatch.user.id` and `langwatch.thread.id`, which are UUIDs. They
also carry the role, the allowed access levels, the model, token counts and an outcome label.

## The gap

Every chat question, the restricted documents retrieved for it and the generated answer are copied
to a third-party store that the app's access rules don't govern. This breaks the `CLAUDE.md` rule
"Never log PII…" in spirit, and the catalog's
[trace hygiene pattern](../patterns/counts-only-logging-and-trace-hygiene.md) says it outright:
content capture must be an explicit, written choice per environment. Here it is the default.

## What "done" looks like (acceptance criteria)

1. By default, no chat span records the question, the search query, chunk text, source titles, the
   prompt or the answer.
2. By default, spans still carry what's needed to debug latency and quality: ids, counts, lengths,
   similarity scores, source ids, model, token usage, outcome and complexity.
3. Content capture is possible only through an explicit, server-only switch, and it is off unless
   set.
4. A test fails on today's code (content present) and passes after the fix. A second test proves
   the switch turns content back on.
5. Chat behavior, the SSE stream and saved messages don't change.

## Constraints

- No change to what the user sees or to what's saved in `ai_messages`.
- One route. The other AI features already comply.
- No new dependency. Use the existing LangWatch span API.

## Assumptions and open questions

- **Assumption:** the `@vercel/otel` auto-instrumentation records outgoing `fetch` calls (URL, method,
  status) but not request or response bodies, so OpenAI calls don't leak content through it. The
  implementer verifies this.
- **Open, for the product owner:** whether to turn content capture on once LangWatch is self-hosted.
  If it is, LangWatch access should be limited to people allowed to read admin-only knowledge. This
  change makes that a one-variable decision. It doesn't make the decision.
- **Open, for the product owner:** whether to remove the cloud `LANGWATCH_API_KEY` now and delete the
  traces already stored in the cloud project. This change only stops new content from being sent.
