# Unified RAG Assistant Optimization Record

Plan: [plan.md](plan.md) (§8 Latency). Tracker: [task-tracker.md](task-tracker.md).

The claim this record backs is "the v2 route streams instead of buffering" (plan §8, PR4). No
speed claim is made until the `after` numbers below exist.

## Entries

### 1. Stream the unified chat answer (PR4, v2 behind `UNIFIED_RAG_PIPELINE`; the flag was removed in PR6)
- **Status:** Reload measured before and after PR4 (no regression; no speed claim). Streaming TTFT not yet measured: it needs real model calls (owner approval) or PR5's Vercel preview, which gates the flip.
- **Problem / evidence:** the v1 `POST /api/ai/unified-chat` calls the knowledge, BSB and
  performance engines one after another and reads each with `response.text()`, then sends the
  whole answer as one `content` frame (`apps/web/src/app/api/ai/unified-chat/route.ts`). The
  client's time to first token is therefore the whole request time.
- **Solution:** the v2 handler sends `meta` first, then `status`, `sources` and `delta` frames as
  the model produces them (plan D19, §4).

#### What `performance:latency` can and cannot measure
`pnpm performance:latency` issues read-only `GET`s only. The chat turn is a `POST` that calls
OpenAI, so the sampler cannot measure time to first token (TTFT) for v1 or v2. Following plan §8,
TTFT is taken from the server's own `ttft` timing (`recordTiming`, `[unified_rag-timing]` events,
summarized with `pnpm performance:latency --log <server log>`), which v2 emits. v1 has no `ttft`
timing; because it buffers, its TTFT equals its total request time by construction. No v1 POST
was sampled: that would send real requests to OpenAI, which this PR does not do (no live runs
without owner approval). Resume command for a v1/v2 TTFT comparison, when approved:
`LATENCY_TIMING_ENABLED=true` on the server, one fixed fictional question per pipeline, then
`pnpm performance:latency --log <server log>`.

The sampler does measure the reload `GET`, which PR4 changes (v2 reload: answers read through
`read_unified_turn_answers`, meeting-note citations live-checked). That is the baseline below.

#### Measurements
Baseline, before any PR4 code:

| Field | Value |
|---|---|
| Date | 2026-12-12 |
| Commit | `c2c97c72` (branch `feat/unified-rag-pr4-route` from `d3bfe2b7`) |
| Environment | production build (`pnpm performance:serve`, port 3101), local Supabase, `AI_CHAT_SUPER_ADMIN_ONLY=false` so the bench account reaches the chat routes |
| User | local latency bench account, role `admin` |
| Samples | 30 per target, 3 warmups, interleaved |
| Fixture | one fictional thread with 4 v1 knowledge turns, inserted locally for the run |

| Target | p50 total ms | p95 total ms | p50 TTFB ms | p95 TTFB ms |
|---|---:|---:|---:|---:|
| `GET /api/ai/unified-chat/conversations/unified/[id]` (reload) | 72.5 | 114.6 | 72.3 | 114.3 |
| `GET /api/ai/unified-chat/conversations` (thread list) | 70.0 | 104.5 | 68.0 | 103.9 |
| `GET /api/notifications?limit=1` (control) | 66.9 | 125.4 | 66.6 | 125.2 |

All 90 responses were 200. Raw run: `perf-results/unified-rag-assistant/2026-12-12T04-10-56-561Z-before.json` (gitignored).

After, on the PR4 build:

| Field | Value |
|---|---|
| Date | 2026-12-12 |
| Commit | `a13ab8e3` plus the one-line `catalog.ts` export fix below (committed after the run) |
| Environment | same as before, plus `UNIFIED_RAG_PIPELINE=v2` |
| User, samples, fixture | same as before (the fixture thread was deleted after this run) |

| Target | Before p50 | After p50 | Δ p50 | Before p95 | After p95 | Δ p95 |
|---|---:|---:|---:|---:|---:|---:|
| reload (total) | 72.5 | 55.0 | −17.4 ms | 114.6 | 113.6 | −1.1 ms |
| thread list (total) | 70.0 | 58.3 | −11.7 ms | 104.5 | 95.5 | −9.0 ms |
| control `/api/notifications?limit=1` (total) | 66.9 | 54.3 | −12.6 ms | 125.4 | 94.3 | −31.1 ms |

All 90 responses were 200. Raw run: `perf-results/unified-rag-assistant/2026-12-12T05-25-24-306Z-after.json` (gitignored).

**Reading:** the control, which PR4 doesn't touch, moved by about as much as the reload, so the
drop is run-to-run variance on the machine, not a PR4 gain. The claim is only "no reload
regression". Limit: the fixture holds v1 turns, so these numbers cover the reload's v1 path and
the extra columns it now selects. A thread with v2 turns adds one `read_unified_turn_answers`
call, a knowledge title read and, for note-based answers, the parallel Drive checks (2.5 s
timeout each); that path wasn't sampled.

**Found by the build:** the first production build of PR4 failed. PR4 is the first route to
bundle the PR3 library, and webpack rejected `export { escapeInlineMarkdown };` placed before
its `import` in `rag/catalog.ts` ("has no internal name"). tsc and vitest accept that form, so no
earlier check caught it. It is now `export { escapeInlineMarkdown } from './markdown-escape';`.

### 2. Meeting-note search skipped its vector index (production incident, migration `20261212000005`)
- **Status:** Fixed and live on production (2026-12-12); re-timed below.
- **Incident (2026-12-12):** right after the v2 switch, every chat answer that searched meeting
  notes ended with *The assistant is unavailable right now*. The failure logging added in #96
  showed `[unified_rag] turn summarize failed { name: 'RetrievalError', code: '57014' }`:
  Postgres cancelled `match_unified_chunks_v2` at the statement timeout.
- **Evidence (production, read-only, owner-approved: counts, sizes and timings only, no content):**
  582 notes, 7,817 note chunks (119 MB table, 59 MB HNSW index), 1 knowledge chunk. One call per
  case with a random unit vector:

  | Case | ms | Result |
  |---|---:|---|
  | meeting notes + question text | 9,610 | `57014` timeout |
  | meeting notes, no text | 9,420 | `57014` timeout |
  | knowledge only + question text | 834–1,015 | rows returned |

  Cache hit rate on production is 99.99% (tables and indexes), so the time is work done, not disk.
- **Cause:** in `unified_rag_match_chunks_core`, `b_vec` and `b_fts` joined `b_live` (the
  eligible, current notes) *before* ordering by distance or rank. The planner estimated `b_live`
  at ~8 rows (it is ~580), so it chose to fetch every chunk of every eligible note through the
  `(source_id, revision)` index and compute a 1,536-dimension distance for each. The HNSW index
  was never used. With PR1's 2 local test notes this was invisible.
- **Reproduction:** the local stack was filled with synthetic notes and chunks at production
  counts (random vectors, no real content), then `EXPLAIN (ANALYZE, BUFFERS)` ran on the
  function body before and after the change. The synthetic rows were deleted afterwards.

  | Measure (local, production-scale synthetic data) | Before | After |
  |---|---:|---:|
  | Buffer pages per search | ~48,200 | ~3,450 (14× fewer) |
  | Plan for `b_vec` | index scan of every eligible chunk | HNSW top 100, then eligibility join |
  | Wall time | (fast only because local data fits in RAM) | 17–25 ms |

- **Solution:** rank first, filter second. The HNSW index (vector) and the GIN index on the
  stored `fts` column (full text) each pick the top 100 chunks; only those are joined to
  `b_live`, which is now `MATERIALIZED` so it is computed once. Same signature, columns and grants.
  Exact-match probes return the same rows as before.
- **Trade-off:** a chunk can be returned only if it is among the 100 nearest *before* the
  eligibility filter. The erasure sweep (every 6 h) deletes chunks of ineligible notes and
  publish replaces stale revisions, so nearly all chunks are live and 100 leaves a 2.5× margin
  over the 40 kept. Scoped searches (`source_ids` set) still scan their few notes exactly.
- **Not changed:** the knowledge branch (`k_vec`) has the same join-before-order shape. It holds
  one chunk today, so it is harmless; rewrite it the same way before the knowledge corpus grows.
- **Compute:** not the cause. A larger Supabase compute tier would have shortened the 9 s but kept
  a plan that grows with every note; the fix makes the search cost depend on the index, not the
  corpus size.

#### Production re-timing (after `20261212000005`)
Pushed to production on 2026-12-12 after the release gates (the dry run listed only this
migration). Same read-only method: one RPC per case from a developer machine, times include the
network round trip (about 0.4 s) and, on a process's first call, client connection setup
(about 1.5–2 s, seen as 2.6 s on a warm vector-only first call).

| Case | Before | After, warm | After, first call after 6 min idle |
|---|---:|---:|---:|
| meeting notes + broad text | 9,610 ms, `57014` | 437–461 ms | 4,778 ms (full text only, first call) |
| meeting notes, vector only | 9,420 ms, `57014` | 266–480 ms | 1,828 ms (second call) |
| knowledge only | 834–1,015 ms | 395–943 ms | not sampled |

No timeouts in 23 calls. A vector-only search with a random query vector returns 0 rows by design:
vector-only hits must reach similarity 0.25 (checked locally against a brute-force count).
**Reading:** warm, the search is now mostly network time. After an idle gap the first call is
still a few seconds slower: index and table pages have to come back into memory. That margin
(about 3 s of database time against a ~9 s limit) is the compute question: a larger instance keeps
more of the 119 MB of chunks and the 59 MB index in memory.

### 3. Retire the v1 chat path (PR6)
- **Status:** Implemented (2026-12-12, local; ships right after PR5 flips the default to v2).
- **Problem / evidence:** v1 ran three engines in series and kept two routes, a hook and a flag
  alive. Two of those still used a model family that shuts down on 2027-01-14, and each route was
  an extra attack surface. Complexity: the dispatch kept both pipelines importable from one file.
- **Solution:** delete the v1 body, `/api/ai/chat`, `/api/bsb/chat`, `useAIChat`, the flag and
  every export only they used. About 1,500 lines of application code and the five deleted test files (about 1,700 lines)
  are gone (`git diff --stat ae72bacf HEAD`). `/api/performance/insights/chat`, the
  kill switch and the v1 reload path stay.
- **No speed claim:** the deletion changes no hot path (v2 code is unchanged apart from moving
  into `route.ts`), so no latency measurement was taken.
- **Code paths:** [route.ts](../../../apps/web/src/app/api/ai/unified-chat/route.ts),
  [flags.ts](../../../apps/web/src/lib/ai/rag/flags.ts),
  [reload route](../../../apps/web/src/app/api/ai/unified-chat/conversations/[context]/[id]/route.ts).
- **Validation:** unit tests, typecheck, `pnpm precheck` and a production `next build` pass (see
  the tracker for counts). A production build matters here: PR4's only webpack failure was found
  that way.

