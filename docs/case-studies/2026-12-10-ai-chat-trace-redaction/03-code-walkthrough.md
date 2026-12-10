# 03 — Code walkthrough

> Unpinned excerpts are from the final code on `fix/ai-chat-trace-redaction`. Excerpts marked
> `@ b7611fda` show `main` before the change.

## Reading order

1. `apps/web/src/lib/observability/trace-content.ts`: the switch and the error wrapper (§1, §4).
2. `apps/web/src/app/api/ai/chat/route.ts`: the content sites (§2, §3), then the error boundary
   (§4, §5).
3. The tests, in `05-testing.md`.

The work happened in two passes. The first pass (§1–§3) gated every place the route *meant* to
record content. Security review then found places where content reached a span *without* the route
asking for it (§4, §5). The second pass replaced "gate the content sites" with a rule: **with capture
off, a span field holds only a validated number, boolean, enum label or UUID.**

---

## 1. One switch, read per request

Source: apps/web/src/lib/observability/trace-content.ts:12-19 @ a0c922a8
```ts
/**
 * Only the exact value `true` enables content capture; `1`, `TRUE` and anything else stay off. It
 * is read on every call, never at module load. With it on, admin-only knowledge text is readable
 * by anyone with access to the LangWatch project.
 */
export function isTraceContentEnabled(): boolean {
  return process.env.LANGWATCH_CAPTURE_CONTENT === 'true';
}
```

An exact match fails closed. A typo, `1` or `TRUE` all mean off, so the only way to send content is
to write the full value on purpose. The variable has no `NEXT_PUBLIC_` prefix, so it never reaches
the browser bundle. The route reads it once per request into `captureContent`, so every span in
one request follows the same decision.

## 2. Content sites: before and after

The request span used to start with the question, verbatim:

Source: apps/web/src/app/api/ai/chat/route.ts:251-254 @ b7611fda
```ts
    const requestSpan = langWatchTracer.startSpan('ai-chat-request');
    requestSpan.setType('workflow');
    requestSpan.setInput('text', latestUserMessage);
    requestSpan.setAttribute('langwatch.user.id', user.id);
```

Now it always records the length, and records the text only when the switch is on:

Source: apps/web/src/app/api/ai/chat/route.ts:291-298 @ a0c922a8
```ts
    // Spans record metadata only unless content capture is explicitly on (server env switch).
    const captureContent = isTraceContentEnabled();

    const requestSpan = langWatchTracer.startSpan('ai-chat-request');
    requestSpan.setType('workflow');
    requestSpan.setAttribute('ai.chat.question_chars', latestUserMessage.length);
    if (captureContent) requestSpan.setInput('text', latestUserMessage);
    requestSpan.setAttribute('langwatch.user.id', user.id);
```

The same pattern covers the other sites. The LLM span records its prompt message count and
character total, and the prompt itself only with the switch on (`route.ts:453-458`). The answer
follows the same rule:

Source: apps/web/src/app/api/ai/chat/route.ts:497-498 @ a0c922a8
```ts
                if (captureContent) llmSpan.setOutput('text', fullResponse);
                llmSpan.setAttribute('ai.chat.answer_chars', fullResponse.length);
```

Lengths are kept for a reason: an empty answer, a 40,000-character prompt or a one-word question are
all quality signals you can triage without reading anything.

## 3. Retrieval: ids and scores, not titles

The retrieval span used to export the title of every matched source:

Source: apps/web/src/app/api/ai/chat/route.ts:328-336 @ b7611fda
```ts
        ragSpan.setOutput('json', {
          matchCount: matches.length,
          sources: matches.map((match) => ({
            sourceId: match.metadata.source_id,
            sourceTitle: match.metadata.source_title,
            chunkIndex: match.metadata.chunk_index,
            similarity: match.similarity,
          })),
        });
```

There are three problems in nine lines. A title can name a restricted document. `source_id` came
from the chunk's free-form JSON metadata, not from a typed column. And `chunk_index` and
`similarity` were trusted to be numbers. After the change:

Source: apps/web/src/app/api/ai/chat/route.ts:375-384 @ a0c922a8
```ts
        // Ids, positions and scores only, each validated. Source titles can name restricted documents.
        ragSpan.setOutput('json', {
          matchCount: matches.length,
          sources: matches.map((match) => ({
            sourceId: match.traceSourceId,
            ...(captureContent ? { sourceTitle: match.metadata.source_title } : {}),
            chunkIndex: traceNumber(match.metadata.chunk_index),
            similarity: traceNumber(match.similarity),
          })),
        });
```

`traceSourceId` is computed when the RPC rows are mapped (`route.ts:158`). It's the RPC's own
`source_id UUID` column, passed through a UUID check, and `null` otherwise. `traceNumber` returns
finite numbers only. The chunk text itself (`setRAGContexts`) is sent only with the switch on.

## 4. The channel nobody wrote: errors

This was the main finding of the security review. `langwatch@0.20.0`'s `withActiveSpan` catches
whatever the callback throws. It copies `err.message` into the span status, records the exception
(including the message and stack), and then rethrows. All of that happens **inside** the SDK, before
any `catch` in the route runs. A provider or database error that quotes the prompt or a row would
be exported, however carefully the route treated content.

So the error is replaced at the only place that runs earlier, inside the callback:

Source: apps/web/src/app/api/ai/chat/route.ts:195-207 @ a0c922a8
```ts
function withTracedSpan<T>(
  name: string,
  captureContent: boolean,
  run: (span: LangWatchSpan) => Promise<T>
): Promise<T> {
  return langWatchTracer.withActiveSpan(name, async (span) => {
    try {
      return await run(span);
    } catch (error) {
      throw sanitizeErrorForTrace(error, captureContent);
    }
  });
}
```

The replacement carries a fixed message and, at most, an allow-listed class name:

Source: apps/web/src/lib/observability/trace-content.ts:88-96 @ a0c922a8
```ts
export class TraceSanitizedError extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super('Error message withheld from traces (LANGWATCH_CAPTURE_CONTENT is off)');
    this.name = traceErrorName(original);
    this.original = original;
  }
}
```

The first version kept any name *shaped* like an identifier. Review round 2 pointed out that a
class name is just a string: a dependency error whose `name` is a single-word title would export that
word through `exception.type` and the stack header. `traceErrorName` (`trace-content.ts:64-78`) now
returns a name only if it's in a fixed set (`TRACEABLE_ERROR_NAMES`, `:43-62`): JavaScript's built-in
errors, the OpenAI SDK's error classes and `PostgrestError`. Anything else becomes `'Error'`.

Building that list turned up one more surprise. `openai@4.104.0` never assigns `this.name`, so every
SDK error reports `name === 'Error'`, and only `constructor.name` says `RateLimitError`. So
`traceErrorName` checks `constructor.name` first, then `name`, both against the same set. Without
that, every OpenAI failure would have shown in traces as a plain `Error`.

It keeps the original on `.original` and deliberately doesn't use `cause`. OpenTelemetry doesn't
export arbitrary properties, but some tooling walks the `cause` chain, and there's no reason to
risk it. Errors caught directly (embedding, stream) go through `recordTraceException`
(`route.ts:209-213`), which applies the same rule.

## 5. Logs and responses stay the same

Sanitizing for traces must not blind the server log. The outer catch unwraps:

Source: apps/web/src/app/api/ai/chat/route.ts:577-580 @ a0c922a8
```ts
  } catch (error) {
    console.error('Unexpected error in POST /api/ai/chat:', unwrapTraceError(error));
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
```

A test asserts that `console.error` receives the *same error instance* as before. The client still
gets `Internal server error`, `Failed to process query` or the SSE `Stream processing failed`, all
fixed strings.

## 6. Model output is untrusted too

`classifyComplexity` asks the model for `{ complexity, requires_analysis }`. The old code validated
`complexity` but passed `requires_analysis` straight to `setAttribute`. A reply whose
`requires_analysis` held a quoted string would have exported that string. The fix builds a fresh
object and checks the field with `typeof … === 'boolean'`, defaulting to `false` (`route.ts:124`).
Token usage from the stream gets the same treatment before `setMetrics`.
