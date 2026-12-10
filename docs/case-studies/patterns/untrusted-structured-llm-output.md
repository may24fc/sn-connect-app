# Structured output from a model, treated as untrusted

Constrain a model's output with a JSON schema at the API, then validate it again as untrusted input before using it.

## What it is

Model APIs can constrain a response to a JSON schema ("structured outputs"), so extraction tasks such as "read the name, phone and email from this screenshot" return parseable JSON. The schema guarantees shape, not truth: fields can still be wrong, out of range, invented, or steered by text in the input. So the result is handled like any other untrusted input: type-check each field, clamp numeric ranges, default missing values, and validate again where it is persisted.

The prompt for extraction stays short and structured: the role, the output contract, an explicit line that the content is data and not instructions, and one rule per field including its null case. Temperature 0 makes extraction repeatable.

## Why it matters

The input is often attacker-controllable. A contact can set their display name to an instruction, and a screenshot of it goes straight to the model (prompt injection). Safe designs make sure the output can only fill fields a human reviews; nothing the model returns is executed or used to make an access decision. Model output also contains whatever personal data was in the input, so raw responses and parse errors that quote them must not reach logs.

Each call costs money, so the budget is checked before the call, not after.

## When not to use it

Free-form generation (summaries, drafts) where a schema would distort the output. There, validate the downstream action instead.

## How we apply it in this codebase

- Model calls live in `packages/ai/src/` (for example `vision.ts`, with extraction prompts and schemas in `contact.ts` and `receipt.ts`); add new extraction tasks there, next to the existing schemas, rather than calling a model SDK from a route.
- Validate the parsed result with the same Zod schema used at persistence ([Schema-first validation](schema-first-validation.md)) instead of hand-written guards, so the two cannot disagree.
- Put a human review step between extraction and the database ([Preview before commit](preview-then-commit.md)).
- Rate limit with the shared "Document extraction" budget in `apps/web/src/lib/api/rate-limit.ts` ([Per-user rate limits](per-user-rate-limits.md)), checked before the call.
- Cap batch size and concurrency on the client, and make one call per input, with no model call where a deterministic parser works (CSV).
- On a parse failure, log only an error class; never log the model's text or an error message derived from it ([Counts-only logging and trace hygiene](counts-only-logging-and-trace-hygiene.md)).

## Seen in

- [UHP outreach contact import, pattern 9](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#9-structured-output-from-a-vision-model-treated-as-untrusted): screenshot extraction uses a JSON schema at temperature 0 and clamps the result; gaps remain (hand-written guards instead of Zod, and a parse-error message that can reach `console.error`).

## References

- OpenAI, Structured Outputs: https://developers.openai.com/api/docs/guides/structured-outputs
- OpenAI, images and vision: https://developers.openai.com/api/docs/guides/images-vision
- OWASP LLM01:2025 Prompt Injection: https://genai.owasp.org/llmrisk/llm01-prompt-injection/
