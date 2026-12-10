# 02 · Design: check ownership, then write as the user; delete the cache

> The design covers both PRs in this feature. The cache half was settled by a planner before any cache
> code changed. The ownership half was briefed before coding, and this file was finished after its
> implementer reported, so it records the choices the implementer made (see `adr.md`). Line numbers refer
> to `main` at `984ed816` unless stated otherwise.

## The shape of the fix

`01-problem.md` found five gaps in one route. They fall into two groups that need different fixes,
and different reviews:

| Group | Gaps | Fix | Risk class | PR |
|---|---|---|---|---|
| **Who may write where** | 1 (foreign conversation writes) | Prove ownership first, then write with the RLS-scoped client | Auth and service-role access | `fix/ai-chat-conversation-ownership` |
| **What may be shared** | 2–5 (cross-user answers, poisoning, staleness, key mismatch) | Remove the answer cache | API route now, migration later | `fix/ai-answer-cache-removal` (PR1), then a migration PR (PR2) |

The two PRs run in parallel from separate worktrees. Both edit `apps/web/src/app/api/ai/chat/route.ts`,
so each keeps to its own hunks. A one-time production data read (count only, approved) decided the
cache design. That's covered below.

## Request flow after both PRs

Illustrative (not from the repo):
```mermaid
flowchart TD
    UI["/ai-chat page"] -->|POST message, threadId| U["/api/ai/unified-chat"]
    U -->|"owns thread? owns linked conversation? (RLS client)"| U
    U -->|"history = last 10 ai_messages (RLS client)"| K["answerKnowledge = POST /api/ai/chat"]
    D["Direct caller"] -->|POST message, conversationId| K
    K --> Z["Zod: chatMessageSchema"]
    Z --> O{"conversationId given?<br/>owned + not deleted?<br/>(RLS client)"}
    O -->|no or foreign| N404["404: no model call, no write"]
    O -->|yes or none| G["key check (503), rate limit (429)"]
    G --> P{"asks about another person's data?"}
    P -->|yes| PR["fixed refusal: no model call, nothing saved"]
    P -->|no| E["embed question (OpenAI)"]
    E --> C["router: classify complexity (OpenAI)"]
    C --> R["retrieve chunks, filtered by access level<br/>(service role, RPC)"]
    R --> SU["save user message, rename default title<br/>(RLS client: policies re-check ownership)"]
    SU --> L["LLM: system prompt + chunks + history + question"]
    L --> S["stream answer, then done event"]
    S --> W["save assistant message (RLS client)"]
    S --> A["audit row (service role, counts only)"]
```

What disappeared: the cache lookup between the embedding and retrieval steps, and the cache write
after streaming. What moved: the three conversation writes, from the service-role client to the
RLS-scoped client.

## Part 1: conversation ownership

### Chosen design

1. Parse the body with Zod as before.
2. If `conversationId` is present, select it with the **RLS-scoped client**, filtering
   `deleted_at IS NULL`. If no row comes back, or the query errors, return **404** (never 403, which
   would confirm the id exists).
3. Only then check the OpenAI key (503) and the rate limit (429). A denial doesn't depend on deployment
   config, and a denied caller doesn't use up rate-limit tokens.
4. Write the user message, the default-title rename and the assistant message with the **RLS-scoped
   client**. `ai_messages_insert_own_policy` and `ai_conversations_update_own_policy` already require an
   owned, non-deleted conversation, so the database re-checks every write.

The check in step 2 and the policy in step 4 are deliberately redundant. The check gives a clean 404
before any spend; the policy guarantees that a future refactor that drops the check still can't
write into someone else's conversation.

### Alternatives considered

**A. Keep the service-role client and add an app-level check.** The check runs first, and the writes
stay on the admin client.
- *Pros:* smallest diff, and no new `.then` typing.
- *Cons:* the database no longer backs the rule. One missed branch (and this route has early returns for
  personal-data refusals and, before PR1, cache hits) and the bypass is back.
- *Not chosen:* `CLAUDE.md` says the RLS-scoped client is the default. The policies already exist, so
  using them costs nothing.

**B. Write with the RLS client only, with no explicit check.** Let the insert policy reject foreign ids.
- *Pros:* the least code.
- *Cons:* the rejection happens **after** the model call (the writes are in the stream callback), so a
  foreign id still costs a full LLM call. The writes are fire-and-forget, so the caller still gets a 200
  and a streamed answer. The failure is silent.
- *Not chosen:* security failures should be loud and cheap, and this one is quiet and costly.

**C. Remove `conversationId` from the legacy route.** Only the unified route persists, using
server-side history.
- *Pros:* removes the attack surface, and also ends client-supplied history (the poisoning input).
- *Cons:* a larger refactor across the unified route and the legacy hook. The unified route imports the
  legacy handler, so the core would have to be pulled out first.
- *Not chosen now:* recorded as a follow-up (`refactor/ai-chat-server-history`) to run after both PRs
  merge.

**D. A shared ownership helper in `ai/_lib.ts`.** The same query now exists in about 4 routes.
- *Not chosen:* `_lib.ts` is mocked as a whole module in the route tests, so the helper would hide the
  real check from the tests. It would also widen the diff into the unified route. This is follow-up tech
  debt.

## Part 2: the answer cache

### What the production data said

With approval, the only read was counts and dates from `query_cache` (no question or answer text):

- **14 retained rows,** written between 2026-06-26 and 2026-11-25. Expiry never deletes rows, but deleting a
  knowledge source also deleted the cache rows that cited it (`sources/[id]/route.ts`). So this is what
  *survived*, not a lifetime write count. Writes and hit counts on rows removed that way are unknown.
- **0 recorded reuses on the retained rows:** every `hit_count` is still at its default of 1.
- **0 rows still live:** all 14 have expired, so none can be served today.

The planner checked that the zero can be trusted. The increment call is well formed. The lookup and
the increment run as the same function owner under the same RLS, so a hit can't be served without
being counted. The one remaining gap is a serverless freeze dropping the fire-and-forget update. Even
if every retained row had been reused once, the saving would have been about **$0.01–$0.22**. Rows lost to
source deletes could raise that by an unknown amount. The risk side doesn't change.

### Chosen design: D, remove the cache

Delete the lookup, the access gate, the write and the source-delete invalidation (PR1, code only).
Then drop the two cache RPCs in a migration (PR2). The table stays frozen and unread until the user
decides whether to drop it, because dropping it deletes production rows.

### Alternatives considered

**A. Per-user scoping.** Add `user_id` and filter lookups by the caller.
- *Pros:* closes cross-user leaks, and poisoning only affects the poisoner.
- *Cons:* per-user repeats are rarer than shared ones, so a per-user cache would reuse even less than a shared one, which recorded no reuse on its retained rows. The
  staleness, history and shadowing gaps still need everything design B needs.

**B. A shared cache that only stores answers built from trusted inputs.** Store an answer only when the
model saw no prior messages. Key it on an exact normalized question hash rather than embedding
similarity. Scope it by access tier. Invalidate it with a corpus generation counter that triggers bump
on any knowledge change.
- *Pros:* closes all five gaps while keeping a cache.
- *Cons:* a new table, triggers and two RPCs to maintain, when the retained rows record no reuse.
- *Kept on file* as the design to use if a cache is ever justified (see "When to bring a cache back").

**C. Cache retrieval results (chunk ids), not answers.** Regenerate each answer with the user's own
history.
- *Pros:* no generated text is shared, so poisoning is impossible.
- *Cons:* it saves one embedding call (about $0.00002) and a millisecond-scale vector query, while the
  LLM, the expensive part, still runs.

### Comparison

Scores run 1–5; higher is better.

| Design | Complexity | Reliability | Cost | Performance | Security | Maintainability |
|---|---|---|---|---|---|---|
| A. Per-user scope | 3 | 3 | 2 | 3 | 4 | 3 |
| B. Trusted-input shared cache | 2 | 4 | 3 | 4 | 4 | 2 |
| C. Retrieval cache | 3 | 4 | 1 | 2 | 5 | 3 |
| **D. Remove (chosen)** | **5** | **5** | **4** | **4** | **5** | **5** |

| Ownership design | Complexity | Reliability | Cost | Performance | Security | Maintainability |
|---|---|---|---|---|---|---|
| A. App check, admin writes | 5 | 3 | 5 | 5 | 3 | 3 |
| B. RLS writes only | 5 | 2 | 2 | 4 | 3 | 4 |
| C. Drop `conversationId` | 2 | 5 | 5 | 5 | 5 | 4 |
| **Check + RLS writes (chosen)** | **4** | **5** | **5** | **5** | **5** | **4** |

### When to bring a cache back

Measure first, without running a cache. Use a count-only query on `unified_ai_turns` over 30 days:
first turns per thread in the knowledge contexts, and how many are exact normalized repeats. Re-add a
cache using design B only when **both** hold:

- at least **20%** of first-turn knowledge questions are exact repeats, and
- there are about **50+ repeats a day**, or p95 time-to-answer is a reported user problem.

Cost alone won't justify it: 1,500 repeats a month at `gpt-4o-mini` prices is about $1.

## Implementation steps, in order

1. **Ownership PR:** write red tests (unit and real-stack), add the check and the RLS writes, make
   the tests green, review (code and security), then merge. No migration, so no production database
   step.
2. **Cache PR1, in parallel:** write red route tests (poisoning, cross-user, history, freshness, and a
   "never touches the cache" invariant), delete the cache code, make the tests green, review, then
   merge. Whichever PR merges second rebases. The hunks were planned apart, and the test files were
   given different names after a near-collision (see `adr.md`).
3. **Cache PR2:** a migration that drops `match_query_cache` and `increment_cache_hit_count`, and
   updates the RLS test for those functions. It drops the table only if the user approves. Then the
   release gates: local apply, tests, and a dry run that lists only this migration.
4. **Case study `03`–`07`:** written once both code PRs have merged, from the implementers' handoff
   packs.

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| The two PRs conflict in `chat/route.ts` | The planner listed each PR's hunks; only one pair is adjacent. Test files and spec-map edits are assigned to one PR each. |
| A foreign-id probe still costs money | The check runs before the key and rate-limit gates and before any model call. |
| RLS writes fail silently inside the stream callback | Insert errors are logged, as before. The title rename still discards its result (`.then(() => {})`), also as before. The policy rejecting a write now means a bug, not an attack, because the check ran first. |
| Repeat questions get slower and cost more without a cache | The 14 retained rows record no reuse. Re-add criteria and design B are on file. |
| PR2's drop lands while old code is live | The old lookup treats an RPC error as a miss (`chat/route.ts:107`), so there's no outage in either order. |
| Production cache rows hold old question and answer text | All 14 are expired and unreachable. Dropping them needs explicit approval, and the table is frozen until then. |
| Client-supplied history can still steer the caller's own answer | It no longer reaches other users once the cache is gone. Server-side history is a follow-up. |
