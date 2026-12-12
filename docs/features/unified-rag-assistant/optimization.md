# Unified RAG Assistant Optimization Record

Plan: [plan.md](plan.md) (§8 Latency). Tracker: [task-tracker.md](task-tracker.md).

The claim this record backs is "the v2 route streams instead of buffering" (plan §8, PR4). No
speed claim is made until the `after` numbers below exist.

## Entries

### 1. Stream the unified chat answer (PR4, v2 behind `UNIFIED_RAG_PIPELINE`)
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
