# Plan: AI answer cache safety (`ai-answer-cache-scoping`)

## Context

The knowledge chat handler `apps/web/src/app/api/ai/chat/route.ts` has a semantic answer cache. There is one `query_cache` table for all users, and rows are matched only by embedding similarity of 0.95 or more. The unified `/ai-chat` route calls this handler for every knowledge answer (`unified-chat/route.ts:2,223-225`), so every chat surface uses the cache. The cache has five gaps:

1. **Cross-user leaks.** An answer is generated from one user's question and history, then served to any user whose question embeds within 0.95 (`route.ts:97-117`, `:545-549`).
2. **History mismatch.** The cache key is the embedding of the history-enhanced `searchQuery` (`:345-360`), but `query_text` stores only the latest message (`:548`).
3. **Staleness.** Nothing invalidates a cached answer when a source is edited, for up to 7 days. Only DELETE invalidates (`sources/[id]/route.ts:181-184`). PATCH (`:76-146`) and version restore (`sources/[id]/versions/route.ts:135-168`) do not.
4. **Shadowing.** The access gate (`:121-151`) runs after a `max_results: 1` lookup (`:104`), so an admin-tier row can hide a usable 'all'-tier row.
5. **Poisoning (most serious).** `chatMessageSchema` accepts client-supplied `assistant` turns (`lib/schemas/ai.schema.ts:3-8,14`), and the model's input and the cache key treated history differently (`:346` vs `:440-446`). An answer steered by text one user supplied could therefore be stored and served to other users for up to 7 days.

**Production data (count-only, user-approved snapshot).** `query_cache` holds 14 retained rows, created between 2026-06-26 and 2026-11-25. Every retained row has `hit_count = 1`, which is the column default, so the snapshot records no reuse on these rows. All 14 are expired. The old source-DELETE handler removed rows by citation, expired rows included, so the 14 are the rows that remain. They are not a lifetime count of writes, and nothing is known about rows that were deleted.

### Is the "no recorded reuse" reading trustworthy for the retained rows? Mostly yes.
- **The call is well formed.** `increment_cache_hit_count(cache_id UUID)` (`20260312000002:48-56`) matches the call `rpc('increment_cache_hit_count', { cache_id: hit.id })` (`route.ts:112-114`). The `as 'match_query_cache'` / `as never` casts are type-only. #62 (`20261210000001:17-18,28-29,39-40`) changed only the grants and `search_path`. `service_role` keeps EXECUTE, and the body uses `public.query_cache`, so the call resolves.
- **`.then(() => {})` runs the request.** Supabase builders are lazy thenables, so calling `.then` starts it. Errors are swallowed.
- **The FORCE RLS caveat cancels out.** Both functions are `SECURITY DEFINER`, and `query_cache` has `FORCE ROW LEVEL SECURITY` with a policy only `TO service_role` (`20260311000003:40-51`). Inside the functions they run as the owner, not as `service_role`. If the owner did not bypass RLS, `match_query_cache` would return nothing and the cache could never hit. Lookup and increment run as the same owner under the same RLS, so they see the same rows: a hit that the counter failed to record would need the lookup to see the row while the UPDATE does not. That cannot happen.
- **Remaining hole.** The increment is fire-and-forget after the response returns, so a serverless freeze could drop it. The pattern does land in production: the 14 retained rows were themselves written by fire-and-forget calls. An independent check is the count of LangWatch traces with `ai.chat.outcome = cache_hit` (`route.ts:377`), if the parent can read LangWatch.
- **What the numbers do and do not show.** If each of the 14 retained rows had been reused once, the saving would be about $0.01–$0.22 (about $0.0007 per gpt-4o-mini answer and about $0.016 per gpt-4o answer, at roughly 3k input and 0.4–0.8k output tokens; confirm against `docs/production/production-cost-model.md`). Rows removed by the old source-DELETE handler are not in the snapshot, so this is an illustration of scale, not a cap. The decision rests on the cross-user and stale-answer risks, on no recorded reuse on the retained rows, and on the re-add criteria below, which measure the repeat rate directly.

## Goal
Close gaps 1–5 with the least new surface. The recommendation is to **remove the answer cache (Design D)**: stop all reads and writes in code first, then drop the cache RPCs in a migration. Design B is documented as the design to use if measured traffic later justifies a cache.

## Acceptance criteria
1. No request to `POST /api/ai/chat`, direct or through `/api/ai/unified-chat`, reads from or writes to `query_cache`, or calls `match_query_cache` / `increment_cache_hit_count`.
2. Poisoning (gap 5): an answer steered by text that one user supplied as history is never served to another user. The second user's answer is newly generated (`chat.completions.create` is called for them) and does not contain the steered text.
3. Cross-user (gap 1): user A's generated answer to a first-turn question is never returned to user B for the same or a similar question.
4. History (gap 2): a follow-up such as "tell me more" is always generated with that conversation's history, never served from another conversation.
5. Freshness (gap 3): after a source PATCH, the next identical question is answered from fresh retrieval, not from a stored answer.
6. Shadowing (gap 4) cannot happen because no cached tier exists.
7. Behaviour is otherwise unchanged: PII refusal, the `sources` → `content` → `done` SSE order, citations, message persistence, audit row, and rate limit.
8. (PR2) The functions `match_query_cache(vector, double precision, integer)` and `increment_cache_hit_count(uuid)` no longer exist in the local stack after `pnpm db:migrate:local`. Calling them through PostgREST as `service_role` returns "function not found". `query_cache` stays service-role only. It is dropped only if the user approves (see Open questions).
9. The joint case study's `adr.md` (`docs/case-studies/2026-12-10-ai-chat-route-hardening/`, owned by the parent) records the removal and the conditions for re-adding a cache.

## Design options

Scores run 1–5, where 5 is best (for cost, 5 means the best balance of LLM and embedding spend against what the design delivers).

| | Complexity | Reliability | Cost | Performance | Security | Maintainability |
|---|---|---|---|---|---|---|
| A. Per-user scoping | 3 | 3 | 2 | 3 | 4 | 3 |
| B. Shared cache: first turn only, exact question, tier-scoped, corpus generation | 2 | 4 | 3 | 4 | 4 | 2 |
| C. Cache retrieval (chunk ids), not answers | 3 | 4 | 1 | 2 | 5 | 3 |
| **D. Remove the cache (recommended)** | **5** | **5** | **4** | **4** | **5** | **5** |

**A. Per-user scoping.** Add `user_id` to `query_cache`, filter lookups by caller, and keep semantic matching. Gap 1 is closed. Poisoning becomes self-only. Gaps 2–4 still need first-turn gating, invalidation, and an SQL tier filter. Pros: small schema change. Cons: per-user repeats are rarer than shared repeats, so the hit rate is expected to be low; the snapshot shows 14 retained rows and no recorded reuse on them. Personal context still persists for 7 days. Most of the work of B is still needed.

**B. Shared, first-turn, exact-question cache.** This is the design to adopt if a cache is re-added.
- **Write only when every generation input is server-trusted.** Inputs are the system prompt, chunks retrieved by the single current question, and that question. Compute `priorMessages = historyMessages.length > 1 ? historyMessages.slice(-11, -1) : []` once, before the lookup. Build `conversationMessages` from the same value. Allow cache reads and writes only when `priorMessages.length === 0`, which also forces `searchQuery === latestUserMessage`. This closes the `>1` vs `>2` mismatch that causes gap 5.
- **Exact-match key.** Use `sha256(normalize(question))`: NFKC, lowercase, trimmed, whitespace collapsed, trailing `?.!` stripped. Do not match by embedding. Semantic matching serves Q1's answer for a different question Q2, so text injected into Q1, or a name in it ("I'm Maria…"), reaches Q2's asker. With an exact match, the only person served is someone who typed the same text. Exact match also lets the lookup run before the embedding call.
- **Scope.** Set it to 'admin' if any retrieved source is admin-tier, else 'all'. Compute it in SQL at write time from the cited source ids; this is sound because a top-k drawn entirely from 'all'-tier sources equals the 'all'-only top-k. The lookup filters `scope = ANY(allowed)`, which closes gap 4.
- **Freshness.** Add a single-row `knowledge_corpus_state(generation bigint)`. Statement-level `SECURITY DEFINER` triggers on `knowledge_sources` and `knowledge_embeddings` bump it on INSERT, UPDATE, or DELETE. A row is served only when `corpus_generation = current`. Read the generation before retrieval and stamp that value at write, so an edit made mid-generation leaves the row dead. This covers edits, additions, access-level changes, deletions, and re-embedding, on every write path.
- **Storage.** A new table `ai_answer_cache` with RLS on and no policies, so it is service-role only. It has a unique `(scope, question_hash, corpus_generation)` btree, and `INSERT … ON CONFLICT DO NOTHING`. One `SECURITY INVOKER` RPC returns the generation plus any hit in a single round trip and bumps `hit_count`. EXECUTE goes to `service_role` only.
- Pros: closes all five gaps and gives the best hit latency. Cons: a migration with triggers, a new table, and two RPCs to maintain, for a hit rate that no data supports yet (no recorded reuse on the retained rows). Residual risk: question text is stored at rest.
- The semantic variant (B with a 0.95 embedding match) scores security 3, for the reason given under the exact-match key.

**C. Cache retrieval results.** Map `(question_hash, tier, generation)` to chunk ids and regenerate the answer every time, with the user's own history. Pros: no generated text is shared and poisoning is impossible. Cons: it saves only one embedding call (about $0.00002) and one HNSW query (milliseconds) while the LLM still runs. Its complexity equals A's, for no real benefit.

**D. Remove the cache.** Delete the lookup, gate, write, and call sites, then drop the RPCs. Pros: all five gaps closed with no new code. Answers steered by one user's supplied history can no longer reach other users. Cache hits also skipped `ai_messages` persistence (`route.ts:380` returns before `:450-471`), which dropped turns from the unified route's next-turn history; removal ends that too. Cons: an occasional repeated question pays roughly $0.001–$0.016 and 2–6 s to generate. The snapshot shows 14 retained rows with no recorded reuse on them, and the re-add criteria below measure the real repeat rate, so this loss is acceptable.

### Recommendation: D, with B kept on file
**What would change the choice: a measured repeat rate.** No cache needs to be running to measure it. Use a count-only query on `unified_ai_turns`: over 30 days, take first turns per thread with `context_used IN ('knowledge','combined')`, and count `total − count(distinct normalized question)`. Re-add a cache using B when both conditions hold:
- (a) exact-normalized repeats make up at least 20% of first-turn knowledge questions, and
- (b) there are at least about 50 repeats per day, or p95 time-to-answer on knowledge questions is a reported user problem.

Cost alone is unlikely to justify re-adding a cache: 1,500 repeats a month at gpt-4o-mini prices is about $1. Suggested chips (`useAIChatSuggestions.ts`) send fixed prompts, so they are where exact repeats would appear first. Look at that share in the query.

## Existing production rows
- **Today:** all 14 rows are expired, and `match_query_cache` filters `expires_at > NOW()` (`20260311000003:86`). None can be served even before this change. They may hold one user's question or answer text. Only `service_role` can access them (`:40-51`, plus #62's revokes).
- **Path that needs no approval (PR1 and PR2 default):** stop every read and write in code (PR1), then drop the two functions (PR2). Dropping a function is a schema change, not a data change. The table stays, frozen, with `COMMENT ON TABLE … 'Deprecated: unused since <PR>; drop pending approval'`. No code path reads it, so the rows have no effect.
- **Clean end state (needs explicit user approval):** `DROP TABLE public.query_cache` in an append-only migration. This deletes the 14 expired rows and also removes the HNSW index, the trigger, and the policy. Ask the user. If they approve, include it in PR2. Otherwise it goes in a later migration.

## Migrations and RLS (PR2 only; PR1 has none)
New file `supabase/migrations/2026121X000001_drop_ai_answer_cache_rpcs.sql`, with a timestamp after `20261210000001`:
- `SET LOCAL lock_timeout = '5s'; SET LOCAL search_path = public, extensions;` (same pattern as #62).
- `DROP FUNCTION IF EXISTS public.match_query_cache(vector, double precision, integer);`
- `DROP FUNCTION IF EXISTS public.increment_cache_hit_count(uuid);`
- Either `COMMENT ON TABLE public.query_cache …` (default), or, if approved, `DROP TABLE IF EXISTS public.query_cache;` after the function drops.
- No new policies. Leave the indexes alone unless the table is dropped (dropping the table drops `idx_query_cache_embedding_hnsw` and `idx_query_cache_expires_at`).
- Regenerate `packages/database/src/database.types.ts` with `pnpm db:generate` from the local stack, and update `supabase/SCHEMA_SUMMARY.md`.
- **Deploy order is safe both ways.** If the migration lands before the PR1 code, the old code's lookup errors and returns `null`, which counts as a miss (`route.ts:107`), so no outage.
- **Release gates (AGENTS.md "Supabase Environments"):** `supabase migration list --local` and `--linked`, then `pnpm db:migrate:local`, the tests, and `supabase db push --linked --dry-run` listing only this file.

## Affected files and owners (one implementer per PR, sequential)
**PR1 `fix/ai-answer-cache-removal` (code only; ships first)**
- `apps/web/src/app/api/ai/chat/route.ts`:
  - delete `CACHE_SIMILARITY_THRESHOLD` (`:14`), `lookupCache` (`:96-117`), `isCacheHitAllowed` (`:119-151`), and `cacheResponse` (`:252-271`);
  - remove the Stage 1 lookup block (`:357` comment and `:368-386`), but keep the embedding try/catch (`:358-366`), which retrieval still needs;
  - remove the Stage 5 write (`:545-549`);
  - fix the `streamSingleResponse` doc comment (`:619`);
  - leave `isAdminRole` (`:289`) unused, or delete it if lint flags it (`allowedAccessLevels` still feeds retrieval).
- `apps/web/src/app/api/ai/sources/[id]/route.ts:178-184`: remove the `query_cache` delete on source DELETE.
- New `tests/api/ai-chat-cache-removal.test.ts`.
- `docs/features/ai-answer-cache-scoping/{task-tracker.md, optimization.md}`.
- Case study: there is one joint study for this feature and the parallel ownership fix, at `docs/case-studies/2026-12-10-ai-chat-route-hardening/`, owned by the parent. Implementers do not write case-study files; they report the evidence (red/green test output, validation results) to the parent.

**PR2 `chore/drop-ai-answer-cache-rpcs` (migration; after PR1 merges)**
- The new migration, `packages/database/src/database.types.ts`, `supabase/SCHEMA_SUMMARY.md`, and `tests/rls/ai-rpc-execute.rls.test.ts`.

### Overlap with `fix/ai-chat-conversation-ownership`
That PR edits persistence: `route.ts:450-471` and `:551-565`, and probably the `conversationId` handling near `:309-326`. This PR's hunks are `:14`, `:96-151`, `:252-271`, `:357-386`, `:545-549`, and `:619`. The only adjacent hunk is `:545-549` against `:551-565`, which is a trivial textual conflict. Whichever PR merges second rebases. Do not touch the persistence blocks, `chatMessageSchema`, or `unified-chat/route.ts` in this feature.

## Validation (Proportional Validation)
**Unit/route tests (`tests/api/ai-chat-cache-removal.test.ts`, vitest)**
- Mock `../_lib` (`getAuthedSupabase`, `getAdminClient`, `getAllowedKnowledgeAccessLevels`), `openai` (embeddings, `chat.completions.create` streaming an async iterable), `@/lib/api/rate-limit`, `@/lib/audit`, and `langwatch/observability`. Use the chainable query helper pattern from `tests/api/unified-ai-chat-route.test.ts:42-54`.
- The admin-client fake keeps an in-memory `query_cache`: `insert` appends, and `rpc('match_query_cache')` returns the latest row whose embedding equals the query. This lets the same test run red on `main` and green on the branch.
- Red-green cases:
  1. **Poisoning:** one user's request carries history that steers the generated answer; a second user then asks the same question. Red on `main`: the second user receives the steered text with no generation call. Green: their generation is called and the stream lacks the steered text. (The exact request shapes live in the test only.)
  2. **Cross-user:** A's first-turn answer contains "Maria". B asks the same Q. Red: B gets "Maria". Green: generated fresh.
  3. **History:** conversation 1 `[…, user "tell me more"]`, then conversation 2 with the same embedding mock. Red: served from cache. Green: generated with conversation 2's history (assert `messages` passed to OpenAI include conversation 2's turns).
  4. **Freshness:** answer, then source PATCH (simulated by changing the retrieval mock's chunk text), then the same Q. Red: old text. Green: new text.
  5. **Invariant:** across `message`-only, `messages` of length 1, 2, and 3+, and `message` + `messages`, `rpc` is never called with `match_query_cache` / `increment_cache_hit_count`, and `from('query_cache')` is never called.
  6. **Regression:** PII refusal still short-circuits, the SSE order is `sources` → `content` → `done`, `includeSourceCitations: false` suppresses sources, and the audit row has `cache_hit: false`.
- Add a test to the source DELETE route, or extend an existing one, asserting it no longer touches `query_cache`.

**`rls` (PR2):** update `tests/rls/ai-rpc-execute.rls.test.ts`.
- Move `match_query_cache` and `increment_cache_hit_count` out of `calls`.
- Add a case asserting that `service_role` now gets "function not found" (`PGRST202`, or `42883`) for both.
- If the table is kept, add the denied cases: anon and signed-in users get no rows on select and an RLS error on insert into `query_cache`.
- Run `pnpm test:rls` after `pnpm supabase:start`, `pnpm db:migrate:local`, and `pnpm e2e:seed`.

**`real-stack` (PR1):** run `e2e/integration/unified-ai-chat.spec.ts` (the handler is on its path). Use `pnpm e2e:affected` to confirm the layer. The spec needs a local `OPENAI_API_KEY` to reach generation; if it is missing, report which tests skipped.

**Focused checks:** `pnpm typecheck`, `pnpm lint` scoped to `apps/web`, and `pnpm test -- tests/api/ai-chat-cache-removal.test.ts`.

**Not run:** latency measurement. This change claims no speedup, and the snapshot records no reuse on the retained rows.

## Risks and mitigations
| Risk | Mitigation |
|---|---|
| Lost savings if usage grows (the unified route launched 2026-12-04) | Re-add criteria above; B is designed and on file; the count-only repeat query needs no code |
| Self-only prompt steering via client-supplied `assistant` turns remains on the legacy route (no longer reaches other users) | Follow-up PR below. Retrieval stays tier-filtered, so the model only sees chunks the caller may read |
| `ai_messages` RLS lets users insert their own `assistant` rows (`20260312000003:81-90`), so even DB-loaded history is user-influenced | Any future shared cache (B) must use the "no prior messages" rule, not "history came from the DB" |
| Merge conflict with the ownership PR | Hunks kept apart; one adjacent hunk only |
| PR2 drop while old code is live | Lookup errors are treated as misses (`route.ts:107`); safe in either order |
| Production data purge | Not done without explicit approval; table is frozen by default |

**Security review is required for both PRs**: PR1 changes an API route, and PR2 is a migration. Run `security-reviewer-2` (Codex) first and fall back to `security-reviewer`.

## Follow-ups (out of scope; start after the ownership PR merges)
- `refactor/ai-chat-server-history`:
  - extract the handler core (`answerKnowledgeQuestion({ user, role, question, history, conversationId })`);
  - have `unified-chat/route.ts` call it with DB-loaded history;
  - make `POST /api/ai/chat` accept only `message`, rejecting client `assistant` turns;
  - delete the dead `apps/web/src/hooks/useAIChat.ts`, which has no importers. It is the only browser caller of `/api/ai/chat` (`:200`), so the unified route is the sole live caller.

  This overlaps the ownership PR's area, so wait for it to merge.

## Implementation steps
1. **PR1:** write `tests/api/ai-chat-cache-removal.test.ts` cases 1–5 against `main` and confirm they fail (red). Record the output and report it to the parent for the joint case study.
2. Remove the cache code from `chat/route.ts` and `sources/[id]/route.ts`. Tests go green, and case 6 passes.
3. Run typecheck, lint, the focused tests, and the real-stack unified spec. Update the tracker and the optimization record (with a Mermaid flow of before and after). Do not write case-study files; the parent owns `docs/case-studies/2026-12-10-ai-chat-route-hardening/`.
4. Review: code-reviewer plus `security-reviewer-2`. Then merge.
5. **PR2:** add the migration (table drop only if approved), apply it locally, update the RLS test, regenerate types and SCHEMA_SUMMARY, and run `pnpm test:rls`.
6. Review: code-reviewer plus `security-reviewer-2`. Then the releaser runs the release gates, a dry run listing only this migration, and `pnpm db:migrate`.

## Recommended team
- **PR1** uses the Hotfix pipeline: `implementer-2` (Sonnet; mechanical deletion with exact line ranges and spec'd tests), verifier, code-reviewer, and `security-reviewer-2`.
- **PR2** uses `implementer` (Opus; the rule is that any new migration goes to Opus), verifier, code-reviewer, `security-reviewer-2`, and the releaser.
- **Split rationale:** split by risk class. PR1 closes all five gaps without a production database step and ships first. PR2 carries the migration and waits on the user's table-drop decision.

## Open questions (user)
1. Approve `DROP TABLE public.query_cache` in PR2? This deletes the 14 expired rows. If not approved, the table stays frozen and unread.
2. Can someone read LangWatch for the count of `ai.chat.outcome = cache_hit` traces? This is an optional independent check of the "no recorded reuse" reading of the retained rows; it does not block the work.

## ADR decisions (for the joint case study's `adr.md`)
| Date | Decision | Options | Choice | Rationale | Consequences |
|---|---|---|---|---|---|
| 2026-12-10 | Keep, scope, or remove the AI answer cache | A per-user; B shared first-turn exact-match tier+generation; C retrieval cache; D remove | D remove | 14 retained rows with no recorded reuse on them (a snapshot, not a lifetime count), while the cache carried cross-user and stale-answer risks | Repeat questions always regenerate; B kept on file |
| 2026-12-10 | Trust rule for any shared AI output | Trust DB-loaded history; trust first turn only; never share | Share only when generation saw no prior messages | Client and `ai_messages` RLS both allow user-authored `assistant` turns | Any future cache must gate on `priorMessages.length === 0` |
| 2026-12-10 | Key for a future shared cache | Semantic ≥0.95; exact normalized hash | Exact normalized hash | Semantic match serves Q1's answer to a different Q2, carrying injected text or names | Lower hit rate; lookup can skip the embedding call |
| 2026-12-10 | Invalidation for a future cache | TTL only; per-source `current_version`; corpus generation counter | Corpus generation via triggers | Covers edits, additions, access changes, deletes and re-embeds on every write path | Any KB change empties the cache |
| 2026-12-10 | Existing `query_cache` rows | Purge now; freeze table; drop with approval | Freeze now, drop on approval | Purging production data needs explicit approval; rows are expired and unreachable | Table lingers until approved |
| 2026-12-10 | PR split | One PR; code then migration | Code PR first, migration PR second | Risk-class split; the fix ships without a prod DB step | Two review and release cycles |
| 2026-12-10 | When to re-add a cache | Cost threshold; repeat rate + volume/latency | ≥20% exact repeats of first-turn knowledge questions and ≥~50 repeats/day or a p95 latency problem | Cost alone cannot justify it at gpt-4o-mini prices | Measure with count-only SQL on `unified_ai_turns` |
