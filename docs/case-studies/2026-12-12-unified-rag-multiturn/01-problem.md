# 01. The problem: an assistant that forgets what it just showed you

## What users saw

The unified assistant (see the [2026-12-11 case study](../2026-12-11-unified-rag-assistant/01-problem.md)) answers one question at a time well. It understands intent, retrieves across every source the reader may see, writes grounded answers and validates every citation. The weak spot is the *second* message.

A real exchange, with fictional names:

> **Turn 1:** "Summarize a document that involves Alex Rivera. What are the main points?"
>
> **Assistant:** "I found a few that could match. Which one do you mean?
> 1. Alex Rivera — 12 Example St listing — Transcript
> 2. Alex Rivera — 12 Example St follow-up — Transcript
> 3. Quarterly planning notes"
>
> **Turn 2:** "Number 1"
>
> **Assistant:** a confident summary of an unrelated knowledge-base document.

The first turn did its job: the request was ambiguous, so it asked. The second turn should have been the easiest one in the conversation. It summarized the wrong thing instead.

## Why it happened

Nothing in the pipeline remembered the list:

- **The intent model sees earlier questions, not earlier answers.** `classifyIntent` gets the user's previous messages only. The numbered options exist only inside the rendered answer text.
- **The options were never stored as data.** The options turn records the meeting notes it showed (so a revoke can erase the answer), but unordered, and knowledge-base options are not recorded at all. There was no "option 1".
- **Follow-up carry follows citations.** A follow-up reuses the previous answer's *cited* sources. An options list cites nothing, so the carry was empty.
- **"Number 1" became the summary request.** With nothing to resolve it against, the bare message went into title resolution and matched whatever looked closest.
- **Carry is tried first on every follow-up.** Even when it works, a topic switch ("what about the expense spec?") can be answered from the previous turn's sources.

Each piece was reasonable in isolation. Together, the assistant could ask a clarifying question but couldn't understand the answer.

## Constraints the fix must keep

The single-turn assistant is the product of two weeks of hardening, and the second turn must not open a side door around any of it:

- **Meeting-note prose never re-enters a prompt** (parent decision D16). An earlier answer built from meeting notes can be erased at any time: a revoke, an edit, an expiry. If a later prompt carried that answer forward, erasure would no longer erase.
- **Eligibility is checked at use time.** A note shown in turn 1 may be revoked, changed or expired by turn 2. A document may become admin-only, or the reader may be demoted.
- **Answers come from sources retrieved and gated this turn**, with server-validated citations.
- **Prompt-injection defence.** Titles and source text are data, never instructions.
- **Metadata-only observability.** No question, title or answer text in spans or audit logs.
- **Zero-downtime rollout.** Running code must keep working while the schema changes.

## The owner's brief

> "Make the AI autonomous in a way that it respects multi turn conversation while still faithful on the RAG."

"Autonomous" here means the assistant resolves references on its own: "Number 1", "the follow-up one", "who attended?", "compare it with the listing one". It shouldn't make the user restate the context. "Faithful" means every fact still comes from a source retrieved and gated in the current turn.

## The question this study answers

How do you give a retrieval-augmented assistant a working memory of the conversation, so it knows what it listed, what it summarized and what it cited, without that memory becoming a channel for erased text, stale access or injected instructions?

PR1, described in [02-design.md](02-design.md), lays the storage foundation: a text-free turn state. Later PRs add the pick shortcut (PR2) and a planner (PR3).
