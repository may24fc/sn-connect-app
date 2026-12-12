# AI Answer Cache Safety Optimization Record

Plan: [plan.md](plan.md). Tracker: [task-tracker.md](task-tracker.md).

This record covers a reliability and complexity trade-off: removing a semantic answer cache instead of repairing it. It makes no speed claim and no latency was measured.

## Entries

### 1. Remove the answer cache from `POST /api/ai/chat`
- **Status:** Implemented (PR1, code only; pending review)
- **Problem / evidence:** One shared `query_cache` served any answer to any user whose question embedded within 0.95, with five gaps: cross-user leaks, a cache key that included history while the stored text did not, no invalidation on source PATCH or version restore, a role gate that ran after a `max_results: 1` lookup, and answers steered by client-supplied `assistant` turns being stored for other users. A count-only production snapshot holds 14 retained rows (created 2026-06-26 to 2026-11-25), all with `hit_count = 1` (the column default), so it records no reuse on those rows. The old source-DELETE handler removed rows by citation, expired ones included, so 14 is not a lifetime count of writes and nothing is known about deleted rows. If each retained row had been reused once, the saving would be about $0.01-$0.22; that is an illustration of scale, not a cap.
- **Solution:** Delete the lookup, the access gate, the write, and the source-DELETE invalidation. Retrieval (`match_knowledge_embeddings`) still runs for every question, and the embedding call stays because retrieval needs it.
- **Code paths:** see the Relevant Code Map.
- **Validation:** the route tests were run against the integrated old code (`e9dcf149`): 11 of 24 fail (cases 1-5, the persistence-through-RLS test, which sees the old cache write, and the source DELETE case) and 13 pass. On this branch all 24 pass (`ai-chat-cache-removal` 22, `ai-sources-delete-route` 2), as do main's `ai-chat-route` (5), `ai-suggestion-click-route` (5) and `unified-ai-chat-route` (11). `pnpm --filter web typecheck` is clean and `pnpm test:rls` passes (16 files, 162 tests). Real-stack on local Supabase: the new `ai-knowledge-chat.spec.ts` 9 passed, 0 skipped; main's `unified-ai-chat.spec.ts` 8 passed, 2 failed in the login helper, and the same two fail on clean main. The real-stack specs cannot observe whether a stored answer was reused; the route tests prove that.
- **Side effect that improves behaviour:** a cache hit returned before the message-persistence block, so the answer was not saved to `ai_messages` and dropped out of the unified route's next-turn history. That no longer happens.

### 2. Drop the cache RPCs
- **Status:** Planned (PR2, after PR1 merges)
- **Problem / evidence:** `match_query_cache` and `increment_cache_hit_count` stay callable by `service_role` with no caller.
- **Solution:** A migration dropping both functions; `query_cache` is frozen with a table comment, or dropped if the user approves.
- **Resume condition:** PR1 merged; user decision on `DROP TABLE`.

### 3. Shared first-turn cache (Design B)
- **Status:** Audited, Deferred
- **Problem / evidence:** The safe design is documented in the plan (exact normalized hash, tier scope, corpus generation counter, write only when the generation saw no prior messages) but costs a migration, triggers and two RPCs for a hit rate no data supports yet (no recorded reuse on the retained rows).
- **Resume condition:** at least 20% exact-normalized repeats among first-turn knowledge questions and at least about 50 repeats per day, or a reported p95 time-to-answer problem.

## Visual Guide

```mermaid
flowchart TD
  subgraph Before
    B1[Question] --> B2[Embed searchQuery]
    B2 --> B3{match_query_cache >= 0.95?}
    B3 -- hit, gate passes --> B4[Stream stored answer to ANY user]
    B3 -- miss or gate fails --> B5[Route, retrieve, generate]
    B5 --> B6[Stream answer]
    B6 --> B7[Write answer to shared query_cache]
  end
  subgraph After
    A1[Question] --> A2[Embed searchQuery]
    A2 --> A3[Route, retrieve with caller's access levels]
    A3 --> A4[Generate with this conversation's history]
    A4 --> A5[Stream answer, persist, audit]
  end
```

Risk removed: the stored answer could be steered by history one user supplied and then served to other users for up to 7 days. Nothing is stored or shared now, so each answer is generated from the caller's own request.

## Relevant Code Map
- `apps/web/src/app/api/ai/chat/route.ts` (deleted in PR6 of the unified RAG assistant): cache lookup, gate and write were removed here; the unified route [`unified-chat/route.ts`](../../../apps/web/src/app/api/ai/unified-chat/route.ts) replaced it and has no answer cache.
- [`apps/web/src/app/api/ai/sources/[id]/route.ts`](../../../apps/web/src/app/api/ai/sources/[id]/route.ts): DELETE no longer clears `query_cache`.
- `tests/api/ai-chat-cache-removal.test.ts` (deleted in PR6 with the route): red-green cases for gaps 1-5, the no-cache invariant and regressions.
- [`tests/api/ai-sources-delete-route.test.ts`](../../../tests/api/ai-sources-delete-route.test.ts): DELETE route no longer touches `query_cache`.
- [`tests/api/unified-ai-chat-route.test.ts`](../../../tests/api/unified-ai-chat-route.test.ts): unified route, unchanged, still passing.
- [`e2e/integration/unified-ai-chat.spec.ts`](../../../e2e/integration/unified-ai-chat.spec.ts): real-stack auth, ownership and history spec (run, not edited).
- [`e2e/integration/ai-knowledge-chat.spec.ts`](../../../e2e/integration/ai-knowledge-chat.spec.ts): real-stack knowledge chat route (roles, a real answer) and source DELETE.

## Measurements
None. Latency was not measured because this change claims no speedup. A repeated question now pays about $0.001-$0.016 and 2-6 s to generate (plan estimate, not measured here).

## Change Log
- 2026-12-10: Audited the cache and chose removal (plan). Implemented PR1 and validated it locally (route tests red then green, typecheck, real-stack specs). PR2 and the re-add criteria remain Planned and Deferred.
- 2026-12-10 (review round 1): corrected the evidence wording (retained rows, not lifetime writes), removed reproduction detail, pinned retrieval access levels, added an embedding-failure test and the new real-stack spec.
- 2026-12-10 (rebase on #67): rebased on main with the conversation-ownership change; persistence tests now model the RLS client; re-ran the gate.
