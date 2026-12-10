# 06 — Results

## Status at time of writing (2026-12-10)

| Part | State |
|---|---|
| #67, conversation ownership | Merged (`e9dcf149`). Route code only, no migration. |
| PR1, answer-cache removal | Merged as #69 (`b7611fda`), with files 03–07 of this study. |
| PR2, drop the cache functions | `20261210000003_drop_ai_answer_cache_functions.sql`. Function-only; ships through the migration release gates (see F1). |
| Drop the `query_cache` table | Approved by the product owner on 2026-12-11. `20261211000001_drop_query_cache_table.sql` (see F1). |

The temporary `AI_CHAT_SUPER_ADMIN_ONLY` gate is still on. Today only super-admins reach these routes.
The exposure described in `01-problem.md` grows to every role when the gate is lifted, so both fixes
were needed before that.

## Shipped vs acceptance criteria

| # | Criterion (`01-problem.md`) | Result |
|---|---|---|
| 1 | Foreign or soft-deleted ids return 404 before any model call or write, on every AI chat route | **Met.** `/api/ai/chat` now checks ownership. `/api/ai/unified-chat` already did. The suggestion-click route records only an owned id. |
| 2 | No answer reaches a user unless it was generated for them | **Met by removal.** No answer is stored, so none is shared. |
| 3 | No cached answer is served after its sources change or to the wrong access level | **Met by removal.** No cached answer is served at all. |
| 4 | Each gap has a test that fails on the old code and passes on the new | **Met.** Gap 1: 4 red in `ai-chat-route.test.ts`. Gaps 2–5: 10 red in `ai-chat-cache-removal.test.ts` and 1 red in `ai-sources-delete-route.test.ts`. |
| 5 | The existing chat keeps working for allowed users | **Met.** Real-session saves pass through both chat routes. On PR1, 2 of 10 real-stack *denial* tests time out at login on clean `main` too (see `05-testing.md`). |

## Measured impact

- **Writes into another user's conversation:** before, any id was accepted. Now 0 succeed, at two
  layers.
- **Cost of a foreign-id probe:** before, an embedding call, a router call, a full generation and a
  rate-limit token. Now one indexed select, and a 404.
- **Answer reuse lost:** the production snapshot shows 14 retained rows and no recorded reuse on them.
  As an illustration of scale only, if each had been reused once, the saving would have been about
  $0.01–$0.22. Repeat questions now always run the full pipeline.
- **Latency:** not measured. We make no speed claim either way. A cache miss used to cost an extra RPC
  on every request, and a hit skipped generation. With no recorded hits, the removal most likely
  shortened the common path slightly, but no number backs that.

## What worked

- **Asking the data before designing.** The planner had two designs ready to build a scoped cache. A
  count-only production read, approved by the owner and returning no content, showed nothing to keep.
  The cheapest secure cache turned out to be none.
- **The two-layer fix cost one word per write.** The policies already existed, so moving three writes
  from `adminClient` to `supabase` bought a database-level guarantee for free.
- **Parallel PRs with a hunk list.** Two implementers edited the same 600-line route at the same
  time. The planner assigned hunks, test file names and the spec-map entry to one PR each. The only
  conflict was the CHANGELOG.
- **Narrow round-2 reviews.** Round 2 checked only the round-1 fixes and the rebase delta. Both
  reviewers returned no blockers in minutes, instead of re-reviewing 1,000 lines.

## What was harder than expected

- **The evidence wording.** The first draft said "14 lifetime writes". The source-delete handler had
  been removing cache rows all along, so 14 is what remained, not what was written. Review round 1
  caught it, and every document was corrected to "retained rows, no recorded reuse". The decision
  didn't change, but the claim had to shrink to fit the evidence.
- **How much to describe.** The first problem statement included an exact poisoning request. Review
  removed it. The docs describe the risk class, and only the tests hold the request shapes.
- **Real-stack flakiness under load.** Cold `next dev` compiles and three logins in one test pushed
  runs past the 120 s limit while other worktrees were building. Splitting tests per role and running
  specs alone fixed most of it. One second-login stall remains (F4).
- **A shared worktree.** Writing this study in PR1's worktree changed the working tree mid-review,
  and the code reviewer correctly refused to report on a moving snapshot. Pinning the review to the
  commit (`git diff origin/main...c612a900`) resolved it.

## What we would change next time

- Write review briefs against a commit, never the working tree, from the start.
- Put the count-only data read before the first design draft, not after it.
- Give each real-stack test one login. A test that needs two roles should use two browser contexts,
  not log out and in again.

## Tech debt ### F1 — PR2: drop the cache database functions (done)

`20261210000003_drop_ai_answer_cache_functions.sql` drops `match_query_cache(vector, double precision,
integer)` and `increment_cache_hit_count(uuid)` with exact signatures and `IF EXISTS`, under a 5 s
`lock_timeout`. Before writing it, the implementer checked locally that these are the only two overloads, that
`pg_depend` shows nothing depending on them, and that no view, policy or function references them.
The `query_cache` table, its trigger, policy and indexes are untouched.

- **Red/green:** `tests/rls/ai-rpc-execute.rls.test.ts` now asserts that both functions are gone for
  anon, signed-in and service-role callers. Before the migration that check failed 2 of 6 (the functions
  still existed and refused browser roles with `42501`); after it, 6/6. Full `pnpm test:rls`: 160/160
  (two old refuse-and-serve cases became one "gone" case each).
- **Release gates:** applied and tested locally, then a production dry run that had to list only this
  migration, then the push.
- **Not in this PR:** `database.types.ts` still lists the two functions. The generated file has drifted
  from the schema across many earlier migrations (+846 lines on regeneration), so refreshing it is a
  separate PR (F8).
- **The table, afterwards:** once the product owner approved deleting the rows, `20261211000001_drop_query_cache_table.sql`
  dropped `query_cache` itself. A local inventory found no views, foreign keys or function bodies that
  depend on it, so the migration uses no `CASCADE` and fails instead if another environment differs.
  The trigger's shared `handle_updated_at()` function, used by 69 triggers, is kept.
  `tests/rls/ai-rpc-execute.rls.test.ts` checks that the table is gone even for the service role: red
  before the migration (1 failed, 6 passed), green 7/7 after. Full `pnpm test:rls`: 161/161.

er's approval.

### F2 — LangWatch traces carry chat content (medium)

The route still sends the question, the full prompt (including retrieved chunks) and the answer to
the trace exporter. A redaction PR should keep only metadata on chat spans: counts, ids, outcome and
durations. It's independent of where LangWatch ends up hosted.

### F3 — One ownership helper, not three (low)

The same "owned and not deleted" query now exists in `chat`, `unified-chat` and `suggestions/click`.
A shared helper in `apps/web/src/app/api/ai/_lib.ts` keeps the three in step.

### F4 — Second login in one real-stack test stalls (low)

`loginAs` called twice in one test can hang on "Checking your session". It reproduces on clean `main`.
Fix the helper, or use a separate browser context per role.

### F5 — Client-supplied history still steers the caller's own answer (low)

It can no longer reach other users, but the server should load history from `ai_messages` rather than
trust the request. That's planned as `refactor/ai-chat-server-history`.

### F6 — Refused turns are not saved (product choice)

When a question asks about another person's data, the route returns a fixed refusal before the save
code runs, so neither the question nor the refusal appears in history. That may be intended. It's
recorded here so that it's a decision, not an accident.

### F7 — Cache-named telemetry (cleanup)

`cache_hit: false` and `ai.chat.cache_hit` are now constants. Remove them once no dashboard or audit
query reads them.

### F8 — Generated database types are stale (low)

`pnpm db:generate` against the local schema adds about 846 lines: tables and functions from earlier
migrations (unified AI threads, rate-limit buckets, Xero and BSB tables, storage-key helpers) and the
post-#62 `match_knowledge_embeddings` signature. Code that touches those objects is typed by hand or
untyped today. Refresh the file in its own PR and fix whatever typecheck finds.
