# Local Test Speed Optimization Record

## Scope

Wall time and reliability of local test runs on the shared Windows developer machine, where several
git worktrees run agents in parallel. Covers Playwright scheduling and ports, leftover servers, the
local Supabase stack, the Playwright dev server's bundler, and unit-test selection. CI is out of
scope and must not change. Task status: [task-tracker.md](./task-tracker.md). Case study:
[docs/case-studies/2026-12-11-local-test-speed](../../case-studies/2026-12-11-local-test-speed/01-problem.md).

## Status of measurements

**Measured on 2026-12-11, 13:59–14:20 UTC, on a quiet machine** (scheduler `GO`; 2.9–6.1 GB free,
4–8 `node` processes; the only other activity was a network-bound backfill script). Earlier the
same day, measurement was held: free RAM was 0.1 GB, CPU was at 100% and 7 test lanes were running.

Two earlier attempts produced no usable numbers and are excluded:

1. The first baseline wrote under `test-results/`, which Playwright empties at the start of every
   run. It was stopped.
2. The first post-`GO` run started before `pnpm install` had picked up a dependency that the rebase
   brought in (`remark-gfm` in `packages/ui`). Every page failed to compile, so every spec hit the
   180 s web-server timeout, and the server metric timed a failing compile, because the harness then
   accepted any HTTP status. The harness now treats a 5xx as "not ready".

## Method

`AGENTS.md` "Latency Measurement" (`pnpm performance:latency`) measures app response times. This
work measures tooling wall time, so it uses `scripts/performance/measure-test-speed.mjs`, which
records each sample's free memory and `node` process count next to its timing, appends JSON lines to
`<os tmpdir>/sn-connect-test-speed/results.jsonl`, and prints medians.

| Metric | Command (3 runs each, median reported) |
| --- | --- |
| Cold spec wall time | `node scripts/performance/measure-test-speed.mjs spec-cold --label <before\|after>` |
| Warm spec wall time | `... spec-warm --label <before\|after>` |
| `next dev` first response, first route compile, peak working set of the server tree | `... server-cold` and `... server-warm` |
| `vitest run` wall time (full unit suite) | `... vitest` |
| `vitest related` on one widely imported helper (`apps/web/src/lib/api/route.ts`) | `... vitest-related` |

- Spec: `e2e/marketing-report-platform-presets.spec.ts` (small, `@smoke`, mock auth, one route).
- Port: `--port 3950` for every run, so both sides use the same port and dist dir.
- **Before** = the same code with `PLAYWRIGHT_MAX_LANES=0`, which gives the `main` behaviour for a
  single run. **After** = defaults (lane cap 1). Before and after alternate within each round, so
  load drift hits both sides equally.
- Turbopack was planned as a third comparison and dropped before measurement because it does not
  compile this app (O5).
- The lane cap is judged on correctness (no overlapping runs, no cross-worktree server reuse), not
  single-run speed. Its speed effect is a queue-versus-contention comparison, recorded separately if
  it can be measured.

## Findings

| ID | Finding | Status |
| --- | --- | --- |
| O1 | No limit on concurrent Playwright runs across worktrees; memory pressure turns slow compiles into timeouts that look like failures | Implemented (lane cap); no measurable per-run cost; queueing verified with two real runs |
| O2 | Shared default ports (3002/3003/3004) let a run silently reuse another worktree's server | Implemented (per-worktree ports; local runs refuse an occupied port since review round 1) |
| O3 | Killed runs leave `next dev` servers behind (one 1.7 GB server with no runner was seen on 2026-12-11) | Implemented (`pnpm dev:cleanup`) |
| O4 | The local Supabase stack runs services no test uses | Implemented (`pnpm supabase:start:lean`); restart and verification deferred to the owner |
| O5 | `next dev` compiles with webpack | Audited and reverted: Turbopack fails to compile the app |
| O6 | Unit tests are all-or-nothing | Implemented (`pnpm test:affected`) |

### O1 — Machine-wide Playwright lane cap

- **Status:** Implemented. Per-run cost: none measurable (see Measurements). Queueing verified.
- **Evidence:** 2026-12-11, three concurrent Playwright runs from three worktrees, 0.2–0.4 GB free,
  `next dev` servers of about 1,030, 730 and 320 MB.
- **Solution:** taken when the config loads, at most `PLAYWRIGHT_MAX_LANES` (default 1). Since review
  round 2, each lane is a TCP port (from 47321, `PLAYWRIGHT_LANE_PORT_BASE`, range validated) that
  the Playwright runner itself listens on, so the OS frees a crashed run's lane at once. Round 1 used
  a child holder process, which could die and leave the run going without a lane. `<os tmpdir>/sn-connect-playwright-lanes/lane-<port>.json` only says
  who holds a lane. The first version used lock files with dead-pid and 3 h age recovery; its
  read-then-delete steps could let two runs into one lane.
- **Validation:** 20 unit tests, including real-process tests: four processes released together by a
  readiness barrier (exactly one wins, no startup errors), a run killed with `SIGKILL` (the lane is
  free within 5 s while its detached child lives on), a run's child killed (the run keeps the lane),
  release by a live process, N lanes, range validation, unusable ports. 5 consecutive passes. Real
  queue check after round 1: the second run waited 934 s with the holder printed, then passed.

### O2 — Per-worktree ports

- **Status:** Implemented.
- **Evidence:** on 2026-12-11 one worktree held 3002 and two others had picked 3057 and 3012 by hand;
  later two different worktrees both used 3012.
- **Solution:** `3200 + (sha256(worktree path) mod 266) × 3`, three ports per worktree. Env vars
  still override; CI keeps 3002/3003/3004.
- **Round 1:** a hash collision used to mean silent reuse of another checkout's server. Local runs
  now fail on an occupied port with a message naming the port and its env var;
  `PLAYWRIGHT_REUSE_SERVER=1` opts in. CI keeps `reuseExistingServer: false`.
- **Validation:** port derivation unit tests (deterministic, in range, distinct paths differ,
  Windows path normalisation, CI ports); port-check tests (refuses, passes, skip cases, a real
  listener).

### O3 — `pnpm dev:cleanup`

- **Status:** Implemented.
- **Evidence:** the first list-mode run found a 1.7 GB Next server in another worktree whose Playwright
  runner had exited 37 minutes earlier.
- **Round 1:** a process is flagged only on its own evidence (its own command line names the
  worktree; the worktree is gone, or its own `--port` or listening port is one of that worktree's
  Playwright ports); never ports 3000/3001; ancestry is display-only and time-checked.
- **Round 2:** list-only. Automatic termination is removed (`--kill-orphans` fails with an
  explanation); each likely orphan gets a printed `taskkill /PID <pid> /F` or `kill <pid>`.
- **Validation:** 14 unit tests on synthetic process lists (own-evidence rules, recycled parent pid,
  `pnpm dev:web` on 3001 in a live and a deleted worktree, home directory with spaces, never listing
  foreign processes, the printed command, no kill code path); list mode run against the real process
  table, including during a real run (its 10 processes listed as owned, 0 orphans).

### O4 — Lean local Supabase

- **Status:** Implemented as a script; switching the shared stack is deferred to the owner.
- **Evidence:** which services the tests use was audited by reading `supabase/config.toml`, `tests/`,
  `e2e/` and the app (see the case study's design, Part 4). Realtime stays because app screens open
  channels. `docker stats --no-stream` on 2026-12-11, for the excluded services:

  | Container | Memory |
  | --- | --- |
  | analytics (logflare) | 266.9 MiB |
  | studio | 136.0 MiB |
  | pg_meta | 119.1 MiB |
  | imgproxy | 60.4 MiB |
  | edge runtime, vector | not running (vector already excluded) |
  | **Total** | **about 582 MiB** |

- **Resume condition:** when no other worktree uses the stack, the owner runs `pnpm supabase:stop`
  then `pnpm supabase:start:lean`, and verifies with `pnpm test:rls` and one real-stack spec.

### O5 — Turbopack for the Playwright server

- **Status:** Audited; reverted. Not shipped.
- **Compatibility on paper:** Next.js 15.5.7; `apps/web/next.config.ts` has no `webpack()` hook, and
  `distDir` is a plain config value.
- **Evidence against:** with `next dev --turbopack`, the mocked spec never got a page: the server
  logged `Module not found: Can't resolve '@radix-ui/react-dismissable-layer'` on every request until
  Playwright's 180 s web-server timeout. No app code imports that package. It is a dependency of
  `@radix-ui/react-select`, reached through `packages/ui`. The pnpm symlink exists and Node resolves
  it, and webpack compiled and passed the same spec in the same worktree minutes earlier. The root cause
  is not established. One hypothesis is path length: the resolved file path is about 270 characters
  (a deep worktree path plus pnpm's hashed store folder names), although `LongPathsEnabled` is on.
- **Decision:** reverted to webpack, the `main` behaviour. No `PLAYWRIGHT_TURBOPACK` switch is
  shipped: an opt-in that fails to compile helps nobody.
- **Resume condition:** a Next.js upgrade, or a fix for pnpm symlink resolution under Turbopack on
  Windows. Re-test with `next dev --turbopack` from a short path (for example a worktree directly
  under a drive root) to test the path-length hypothesis first.

### O6 — `pnpm test:affected`

- **Status:** Implemented.
- **Round 1:** `vitest related` follows imports only, so a migration-only change ran nothing.
  Tests that read files from disk or run scripts as subprocesses are now added from a map
  (`FILE_READING_TESTS`) and from a scan for tests that name the changed path. Git output is read
  NUL-separated (`-z`).
- **Validation:** 14 unit tests on the plan (related files, full-run triggers, skipped and deleted
  files, Windows separators, a migration-only change, a subprocess script, a test naming a changed
  file); `--dry-run` on this branch picks a full run because `package.json` changed.

## Measurements

Date 2026-12-11, commit `feat/local-test-speed` rebased on `c52e9efd`, local mock-auth server on port
3950, webpack, 3 runs each (medians). Load per sample: 2.9–6.1 GB free, 4–8 `node` processes. Every
spec run passed (exit 0).

| Metric | Before (`PLAYWRIGHT_MAX_LANES=0`) | After (lane cap 1) | Delta | Raw samples (before / after, s) |
| --- | --- | --- | --- | --- |
| Spec wall time, warm compile cache | 49.4 s | 47.2 s | −2.1 s (noise) | 72.9, 49.4, 46.1 / 49.1, 46.6, 47.2 |
| Spec wall time, cold (dist dir deleted) | 61.9 s | 57.8 s | −4.1 s (noise) | 74.9, 61.9, 54.6 / 75.2, 57.8, 54.1 |

The lane adds no measurable cost to a single run. Paired before/after samples differ by −23.8 to
+1.2 s, and the spread within one side (up to 27 s) is far larger than any difference between the
sides. No speed-up is claimed for a single run, and none was expected: the lane changes what runs
together, not how one run works.

Same code on both sides (server metrics, webpack):

| Metric | Median | Raw samples |
| --- | --- | --- |
| `next dev` first healthy response (`/login`), cold | 25.0 s | 23.6, 25.0, 25.0 |
| `next dev` first healthy response, warm | 12.4 s | 13.7, 12.4, 11.4 |
| Peak working set of one server tree, cold | 2,559 MB | 2,559, 2,497, 2,595 |
| Peak working set of one server tree, warm | 2,816 MB | 2,747, 2,816, 2,827 |

`routeCompileMs` (the first request to `/reports/new`) is recorded in the raw data but not used. An
unauthenticated request there is answered by the auth redirect, so it doesn't time the page compile.

Unit tests:

| Metric | Median | Raw samples |
| --- | --- | --- |
| `vitest run` (full suite) | 99.8 s | 100.5, 99.8, 97.8 |
| `vitest related --run apps/web/src/lib/api/route.ts` | 7.6 s | 7.6, 7.6, 7.4 |

For a one-file change to a widely imported helper, `pnpm test:affected` runs in about 1/13 of the
full-suite time.

**What the numbers say about contention.** One Playwright server tree peaks at about 2.5–2.8 GB. Three
at once (what was running when the problem was reported) is about 7.5–8.4 GB on a 15.7 GB machine that
also runs Docker (about 1.45 GB) and the agents themselves. That is consistent with the 0.1–0.4 GB free
and the timeouts that day. A direct "three runs at once versus three queued" timing was not taken: the
scheduler limited this lane to one heavy command at a time, and running three servers at once would
have broken that limit.

**Queueing check (runtime).** Two runs of the same spec started 8 s apart with the default cap. The
second printed `Waiting for one of 1 lane(s). Held by: lane 1: pid …, worktree local-test-speed, port
3950, playwright.config.ts`, acquired the lane 40 s later when the first exited, and passed. The first
took 50 s and the second 87 s end to end. Only one dev server ran at any moment, and the lane directory
was empty afterwards.

### Re-check after review round 2 (2026-12-12)

A solo run of the round-2 code took 162 s against the earlier 47 s warm median, so it was repeated
and then compared with `main` under the same conditions: one run at a time, no `test:rls` or other
Playwright run active, 3.5–4.1 GB free.

| Run | Code | Dist dir | Result | Wall time |
| --- | --- | --- | --- | --- |
| Solo 1 | Branch, round 2 (`ef5fa513`) | Reused cache | Passed | 161.9 s |
| Solo 2, immediately after | Branch, round 2 | Reused cache (warm) | Passed | 185.6 s |
| A/B | `main` (`c52e9efd`), throwaway worktree, `pnpm install --offline` | Fresh (cold) | Failed: web server not ready within 180 s | 187.2 s |
| Earlier medians (quiet machine) | Branch, lane on | Warm / cold | Passed | 47.2 s / 57.8 s |

**Outcome: environmental.** The warm repeat did not come back to about 47 s, so the first run was
not just a cold recompile. `main` was slower still: its cold server never answered within 180 s,
where the earlier cold first response took 25 s. The A/B is not perfectly matched (`main` ran cold
in a fresh worktree, the branch ran warm), but the branch's runs passed where `main` could not even
start, so the slowdown is not caused by the branch. The machine is slower than during the original
measurements for a reason this check does not identify. The earlier numbers still stand as the
quiet-machine comparison; none of the branch's claims depend on absolute spec times (the lane's
per-run cost was compared within the same rounds, and `test:affected` is a ratio).

## Visual Guide

```mermaid
flowchart LR
    A["playwright test<br/>(any worktree)"] --> B{"lane free?"}
    B -->|no| C["wait; print holder"] --> B
    B -->|yes| D["per-worktree port<br/>next dev"]
    D --> E["specs"] --> F["exit: lane released"]
    G["pnpm dev:cleanup"] -.->|"lists / stops orphans"| D
```

## Relevant Code Map

- [scripts/playwright/local-lanes.js](../../../scripts/playwright/local-lanes.js): lane lock, port derivation and the port check
- [scripts/playwright/start-playwright-web.js](../../../scripts/playwright/start-playwright-web.js): default port
- [playwright.config.ts](../../../playwright.config.ts), [playwright.integration.config.ts](../../../playwright.integration.config.ts), [playwright.tickets.local.config.ts](../../../playwright.tickets.local.config.ts), [playwright.tour.config.ts](../../../playwright.tour.config.ts): lane taken at config load
- [scripts/dev/cleanup.mjs](../../../scripts/dev/cleanup.mjs): `pnpm dev:cleanup`
- [scripts/test/affected-unit.mjs](../../../scripts/test/affected-unit.mjs): `pnpm test:affected`
- [scripts/performance/measure-test-speed.mjs](../../../scripts/performance/measure-test-speed.mjs): measurement harness
- [tests/scripts/local-test-speed/](../../../tests/scripts/local-test-speed/): unit tests

## Change Log

- 2026-12-11: Problem and design written. Lane cap, per-worktree ports, `dev:cleanup`,
  `supabase:start:lean`, Turbopack switch and `test:affected` implemented with unit tests.
  Supabase service audit done read-only. All measurements on hold until the machine is quiet.
- 2026-12-11 (after `GO`): rebased on `c52e9efd`. Measured on a quiet machine. Turbopack fails to
  compile the app, so it was reverted. Lane cost: none measurable; queueing verified with two real runs.
  `test:affected` is about 13× faster than the full suite for a one-file change. The lean Supabase
  switch is still left to the owner.
- 2026-12-11 (review round 1): lanes moved from lock files to OS-released loopback sockets;
  `dev:cleanup` stops only processes with their own evidence and re-checks identity before each
  kill; local runs refuse an occupied port; `test:affected` adds tests that read changed files; the
  harness uses `.next-playwright-bench` and takes a lane before deleting it. Earlier measurements
  stay valid: the lane's per-run cost is a child-process spawn, and cold and warm mean the same with
  the bench dir. The lane-queue check is re-run after `GO` (see the task tracker).
- 2026-12-11 (review round 2): the runner binds its lane port itself (no holder process); the lane
  range is validated; `dev:cleanup` is list-only and prints stop commands; each harness invocation
  uses its own `.next-playwright-bench-<pid>` and deletes it; lane tests use a readiness barrier,
  both death directions and OS-assigned ports; a real-collector test pins `-z`. Measurements stay
  valid: a synchronous bind costs less than the earlier child-process spawn.
- 2026-12-11 (narrow re-check): the harness stops its own server and memory sampler only while they
  are provably alive (no `exit` seen); a self-exited server is logged and left alone.
- 2026-12-12: a slow solo run (162 s) was checked: a warm repeat took 186 s and `main` failed to
  start its server within 180 s under the same conditions, so the slowdown is environmental, not
  the branch.

