# Scope the semantic cache like the data it caches

Key a semantic answer cache by the access scope (and user, when answers are personalized), or it becomes a cross-user channel.

## What it is

A **semantic cache** stores model answers keyed by the embedding of the question. When a new question is similar enough to a stored one, the cache returns the stored answer and skips retrieval and the model call. The stored answer was built from whatever the first asker could see, including their retrieved documents and, often, their conversation history. It inherits that asker's access scope and context, whether or not the cache records them.

## Why it matters

If the cache key is only "similar question", a second user with less access gets an answer built from documents they cannot read, or built from another user's conversation. Checks on the cited sources help but are not enough: the answer text itself can contain restricted content or another user's details without citing anything. The cache also bypasses every control applied at retrieval time, because retrieval never runs on a hit.

## When not to use it

Caching answers to fully public, non-personalized questions, where every user would get the same answer anyway.

## How we apply it in this codebase

There is no shared helper yet. For any cache of model output:

- Store the scope with the entry: at least the sorted set of access levels used at retrieval, and the user ID if the prompt included user-specific context (history, profile, the user's own records).
- Match on the scope exactly, as part of the lookup, not as a post-filter on returned rows.
- Do not write to the cache when the answer was built from conversation history or other per-user context.
- Keep the cache table and its lookup function server-only ([least-privilege function grants](least-privilege-function-grants.md)).
- Treat cached answers as sensitive data in traces and logs ([Counts-only logging and trace hygiene](counts-only-logging-and-trace-hygiene.md)).
- Test with two users of different roles asking the same question; the lower-privileged user must miss the cache.

This page describes an **anti-pattern found** in the repo, not a fixed one. Track the fix in the study's results file before reusing the existing cache.

## Seen in

- [AI knowledge access hardening, pattern 11](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#11-ai-scope-the-semantic-cache-like-the-data-it-caches-anti-pattern-found): `query_cache` has no user or role column and matches on similarity alone; answers are written with the first asker's history in the prompt. Listed as a follow-up.

## References

- OWASP LLM02:2025 Sensitive Information Disclosure: https://genai.owasp.org/llmrisk/llm022025-sensitive-information-disclosure/
