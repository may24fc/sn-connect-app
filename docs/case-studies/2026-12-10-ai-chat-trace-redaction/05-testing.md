# 05 — Testing

> Two test files, built in two passes. The first one checks the places the route *chooses* to record
> content. The second checks what is *actually exported*, using the real LangWatch tracer and an
> OpenTelemetry in-memory exporter.

## Tests added

| File | What it uses | Tests | Red |
|---|---|---|---|
| `tests/api/ai-chat-trace-redaction.test.ts` | a recording mock of `getLangWatchTracer` | 14 | 11 failed, 3 passed on `b7611fda` |
| `tests/api/ai-chat-trace-redaction-errors.test.ts` | the real `langwatch/observability` tracer over `InMemorySpanExporter` | 15 | 8 failed, 4 passed on `354d05ee` (first fix); 2 more failed on `37ddcf0a` (the error-name and real `RateLimitError` cases) |

The existing route suites (`ai-chat-route`, `ai-chat-cache-removal`, `ai-sources-delete-route`,
`ai-suggestion-click-route`, `unified-ai-chat-route`) pass unchanged. That shows chat behavior
didn't move. The only fixture change was one `source_id` that had to become a UUID, because non-UUID
ids are no longer traced.

## Sentinels

Every test uses made-up strings that can't appear by accident: a sentinel question, chunk text,
source title, answer and error message. The assertion is that none of them appears in anything
exported:

Source: tests/api/ai-chat-trace-redaction-errors.test.ts:134-139 @ a0c922a8
```ts
function expectNoSentinels(): void {
  const everything = exported();
  for (const sentinel of ALL_SENTINELS) {
    expect(everything, `${sentinel} reached an exported span`).not.toContain(sentinel);
  }
}
```

`exported()` serializes every finished span's attributes, status (including its message) and event
attributes. That covers `exception.type`, `exception.message` and `exception.stacktrace`.

## Failure paths, with the real tracer

Source: tests/api/ai-chat-trace-redaction-errors.test.ts:216-230 @ a0c922a8
```ts
    it('generation fails before streaming', async () => {
      generate = async () => {
        throw new Error(ERROR_MESSAGE);
      };

      const { status, text } = await ask({ message: QUESTION });

      expect(status).toBe(200);
      expect(text).toContain('Stream processing failed');
      expect(text).not.toContain(SENTINEL_ERROR);
      expect(spanNamed('openai-rag-generation').status.code).toBe(2);
      expect(exceptionEvents('openai-rag-generation')).toHaveLength(1);
      expect(exceptionEvents('ai-chat-request')).toHaveLength(1);
      expectNoSentinels();
    });
```

This test checks three things at once. The client sees the same fixed error. The span still shows
that an error happened (status code `2` and one exception event per span), so redaction doesn't hide
failures. And the error's message appears nowhere.

## Edge cases covered

- **Switch values:** unset, `'false'`, `''`, `'1'`, `'TRUE'`, `'True'` and `'yes'` are all off. Only
  `'true'` is on, and then the question, chunk text and answer are recorded.
- **Follow-up questions:** `rag.query_includes_history` turns `true` when history is folded into the
  search query.
- **The refusal path:** the question isn't recorded, and the fixed refusal text is.
- **Failures:** generation before streaming, generation mid-stream, retrieval and embedding, each with
  the sentinel inside the error message.
- **Untrusted values:** a string `requires_analysis`, an unknown complexity label, non-numeric token
  usage, a non-UUID `source_id`, a non-numeric score and chunk index, and a metadata `source_id`
  that disagrees with the RPC column.
- **Error names:** an error whose `name` or class name is a sentinel word is exported as `Error`, and a real OpenAI `RateLimitError` keeps its class name.
- **Logging:** `console.error` receives the original error instance, not the sanitized one.

## How to run

```bash
pnpm exec vitest run tests/api/ai-chat-trace-redaction.test.ts \
  tests/api/ai-chat-trace-redaction-errors.test.ts
# Regression: the route suites must stay green unchanged
pnpm exec vitest run tests/api/ai-chat-route.test.ts tests/api/ai-chat-cache-removal.test.ts \
  tests/api/unified-ai-chat-route.test.ts
```

There's no real-stack run. Spans are exported only when `LANGWATCH_API_KEY` is set, which local
runs don't do, and the change touches no request or response behavior (`adr.md`).

## What these tests do not prove

- That LangWatch's *server* stores only what we send. We test the export boundary, not the receiver.
- Spans from other instrumentations. `@vercel/otel`'s fetch spans record full request URLs, and
  Supabase puts query filters in the URL. That's follow-up F1 in `06-results.md`.
- `@opentelemetry/sdk-trace-base` resolves through pnpm's `shamefully-hoist`, not a declared
  dependency. If the hoisting changes, the second file fails to import. It won't silently pass.
