# 07 — Study guide

## Takeaways

1. **An id in a request body is a claim, not a fact.** Any id that reaches a service-role write must
   be proven against the caller first. The service role skips RLS, so the code is the only check.
2. **Check, then write as the user.** The route check stops the request early and cheaply. RLS-scoped
   writes stop it again if the check is ever lost. Each layer covers the other's failure mode.
3. **404 for "not yours".** It hides whether the id exists, and it's the same answer for deleted,
   foreign and error cases, which keeps the code to one branch.
4. **Stored LLM input is a prompt-injection channel.** Whatever reaches `ai_messages` is replayed to
   the model as history. Write access to a conversation is write access to someone else's prompt.
5. **A shared answer cache is a cross-user data path.** Its key, its scope and its invalidation all
   have to be right. When the data shows no reuse, removing it is the secure and simple choice.
6. **Shrink the claim to the evidence.** "14 retained rows with no recorded reuse" is weaker than
   "14 writes, 0 hits", and it's the one that's true.

## Glossary

- **Service role:** the Supabase key that bypasses RLS. Server-only.
- **RLS-scoped client:** a Supabase client that carries the caller's session, so every query runs
  under row-level security as that user.
- **IDOR (insecure direct object reference):** acting on an object chosen by an id the caller supplies,
  without checking that the caller may act on it. Gap 1 is an IDOR.
- **Stored prompt injection:** attacker text saved somewhere the model later reads as trusted
  context.
- **Semantic cache:** an answer store looked up by embedding similarity rather than exact text.
- **Characterization test:** a test that pins current behavior. It passes before and after a change,
  and guards against regressions rather than proving a fix.
- **Red-green:** run the new test on the old code (it must fail), then on the fix (it must pass).

## Practice exercises

### 1. Find the next IDOR

Search `apps/web/src/app/api/` for request-body or query fields ending in `Id` that reach
`getAdminClient()` or `createSupabaseAdminClient()`. For each one, find the line that proves the
caller may use that id. If there isn't one, write the red test first.

### 2. Extract the shared ownership helper (F3)

Write `requireOwnedConversation(supabase, userId, conversationId)` in
`apps/web/src/app/api/ai/_lib.ts`. It should return `true` or a 404 response. Replace the three
copies. The existing tests in `tests/api/ai-chat-route.test.ts` and
`tests/api/ai-suggestion-click-route.test.ts` must stay green unchanged. If one needs editing, the
helper changed behavior.

### 3. Prove layer 2 alone

Temporarily delete the ownership block at `apps/web/src/app/api/ai/chat/route.ts:229-242` and run
the RLS write-policy test, then a manual request with a foreign id. Which writes fail, and what does
the caller still receive? Explain why "RLS alone" isn't enough. Hint: what ran before the write?

### 4. Design B on paper

Using `02-design.md` design B, write the SQL for a `knowledge_corpus_generation` counter and the
trigger that bumps it. Then list every code path that changes knowledge: create, PATCH, deactivate,
version restore and delete. Which one would you most likely forget?

### 5. Fix the second-login stall (F4)

Rewrite one failing test in `e2e/integration/unified-ai-chat.spec.ts` to use two browser contexts
instead of logging in twice. Run it alone, then as part of the whole file.

## Self-check questions

1. Why does the ownership check run before the rate limit, not after?
2. The ownership query uses the RLS client *and* filters `user_id`. Is the filter redundant? What
   would you lose by removing either?
3. Why does a lookup *error* return 404 instead of 500?
4. The click route records `null` for an unowned id, but the chat route returns 404. Why the
   difference?
5. Why was the cache key mismatch (gap 5) a cross-user problem and not just a quality problem?
6. The RLS tests pass on the old code. Why add them in a security PR?
7. What would have to be true in the data before bringing a cache back?

<details>
<summary>Answers</summary>

1. So a denied caller spends no rate-limit tokens, and the denial doesn't depend on whether the server
   has an OpenAI key configured.
2. The filter makes the intent explicit and survives an RLS policy change. RLS keeps the query safe
   if the filter is dropped by mistake. Either one alone works today; both keep working after an edit.
3. An error proves nothing about ownership, so it can't open the door (fail closed). A 404 also
   gives a prober no signal that something different happened.
4. The click's purpose is analytics, and the id is optional. Losing the click would be worse than
   losing the field. The chat's purpose is the write itself.
5. The stored answer could reflect one user's history, and it was served to another user who asked a
   similar first question.
6. The route fix now depends on those policies (layer 2). The tests make a future policy change fail
   loudly instead of silently reopening the hole.
7. See `02-design.md`, "When to bring a cache back": at least 20% exact repeats of first-turn
   knowledge questions, and about 50+ repeats a day or a measured p95 latency problem.

</details>

## Further reading

- Supabase, [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security)
- OWASP, [Insecure Direct Object Reference Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Insecure_Direct_Object_Reference_Prevention_Cheat_Sheet.html)
- OWASP GenAI, [LLM01: Prompt Injection](https://genai.owasp.org/llmrisk/llm01-prompt-injection/)
- Pattern catalog: [Service role behind explicit authorization](../patterns/service-role-behind-explicit-authorization.md),
  [Scope semantic cache by access](../patterns/scope-semantic-cache-by-access.md)
