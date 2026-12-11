# Local Test Speed Optimization Record

## Scope

Wall time and reliability of local test runs on the shared Windows developer machine, where several
git worktrees run agents in parallel. Covers Playwright scheduling and ports, leftover servers, the
local Supabase stack, the Playwright dev server's bundler, and unit-test selection. CI is out of
scope and must not change. Task status: [task-tracker.md](./task-tracker.md). Case study:
[docs/case-studies/2026-12-11-local-test-speed](../../case-studies/2026-12-11-local-test-speed/01-problem.md).

## Status of measurements

**Waiting on quiet-machine conditions.** On 2026-12-11 the capacity scheduler (the agent the owner
put in charge of machine load) put all measurements and heavy runs on hold: free RAM was 0.1 GB,
CPU was at 100% and 7 test lanes were running in other worktrees. A baseline taken then would have
measured the other agents, not this change. A first baseline attempt was also stopped early for a
harness bug (results were written under `test-results/`, which Playwright empties at the start of
every run). No numbers from it are used.

Resume condition: the scheduler sends `GO`. Then run the method below, before and after, under
similar load.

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

- Spec: `e2e/marketing-report-platform-presets.spec.ts` (small, `@smoke`, mock auth, one route).
- Port: `--port 3950` for every run, so both sides use the same port and dist dir.
- **Before** = the same code with every switch off: `PLAYWRIGHT_TURBOPACK=0 PLAYWRIGHT_MAX_LANES=0`.
  Turning the switches off gives the `main` behaviour for a single run (webpack, no lane), so before
  and after can be taken back to back under the same load.
- **After** = defaults (Turbopack on, lane cap 1).
- The lane cap is judged on correctness (no overlapping runs, no cross-worktree server reuse), not
  single-run speed. Its speed effect is a queue-versus-contention comparison, recorded separately if
  it can be measured.

## Findings

| ID | Finding | Status |
| --- | --- | --- |
| O1 | No limit on concurrent Playwright runs across worktrees; memory pressure turns slow compiles into timeouts that look like failures | Implemented (lane cap); speed effect not yet measured |
| O2 | Shared default ports (3002/3003/3004) let a run silently reuse another worktree's server | Implemented (per-worktree ports) |
| O3 | Killed runs leave `next dev` servers behind (one 1.7 GB server with no runner was seen on 2026-12-11) | Implemented (`pnpm dev:cleanup`) |
| O4 | The local Supabase stack runs services no test uses | Implemented (`pnpm supabase:start:lean`); restart and verification deferred to the owner |
| O5 | `next dev` compiles with webpack | Implemented behind `PLAYWRIGHT_TURBOPACK=0`; kept or reverted once measured |
| O6 | Unit tests are all-or-nothing | Implemented (`pnpm test:affected`) |

### O1 — Machine-wide Playwright lane cap

- **Status:** Implemented. Speed: Planned (waiting on quiet machine).
- **Evidence:** 2026-12-11, three concurrent Playwright runs from three worktrees, 0.2–0.4 GB free,
  `next dev` servers of about 1,030, 730 and 320 MB.
- **Solution:** lock files in `<os tmpdir>/sn-connect-playwright-lanes/`, taken when the config loads,
  at most `PLAYWRIGHT_MAX_LANES` (default 1). Stale lanes (dead pid, or older than 3 h) are recovered.
- **Validation:** 16 unit tests (contention, N lanes, dead-pid and max-age recovery, unreadable lane
  file, abandoned guard, release ownership, skip rules, waiting message and timeout).

### O2 — Per-worktree ports

- **Status:** Implemented.
- **Evidence:** on 2026-12-11 one worktree held 3002 and two others had picked 3057 and 3012 by hand;
  later two different worktrees both used 3012.
- **Solution:** `3200 + (sha256(worktree path) mod 266) × 3`, three ports per worktree. Env vars
  still override; CI keeps 3002/3003/3004.
- **Validation:** port derivation unit tests (deterministic, in range, distinct paths differ,
  Windows path normalisation, CI ports).

### O3 — `pnpm dev:cleanup`

- **Status:** Implemented.
- **Evidence:** the first list-mode run found a 1.7 GB Next server in another worktree whose Playwright
  runner had exited 37 minutes earlier.
- **Validation:** 10 unit tests on synthetic process trees (orphan rules, kill roots through `cmd.exe`,
  home directory with spaces, never listing foreign or unrelated processes); list mode run against the
  real process table.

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

- **Status:** Implemented, pending measurement.
- **Compatibility:** Next.js 15.5.7; `apps/web/next.config.ts` has no `webpack()` hook, and `distDir`
  is a plain config value. The bundler is part of the dist-dir fingerprint, so switching clears the
  cache instead of mixing formats.
- **Resume condition:** after `GO`, measure spec and server metrics with and without
  `PLAYWRIGHT_TURBOPACK=0`, and run `pnpm test:e2e:smoke`. Revert if it isn't faster or the smoke set
  fails.

### O6 — `pnpm test:affected`

- **Status:** Implemented.
- **Validation:** 10 unit tests on the plan (related files, full-run triggers, skipped and deleted
  files, Windows separators); `--dry-run` on this branch picks a full run because `package.json`
  changed.

## Measurements

Pending. See "Status of measurements".

## Visual Guide

```mermaid
flowchart LR
    A["playwright test<br/>(any worktree)"] --> B{"lane free?"}
    B -->|no| C["wait; print holder"] --> B
    B -->|yes| D["per-worktree port<br/>next dev (Turbopack)"]
    D --> E["specs"] --> F["exit: lane released"]
    G["pnpm dev:cleanup"] -.->|"lists / stops orphans"| D
```

## Relevant Code Map

- [scripts/playwright/local-lanes.js](../../../scripts/playwright/local-lanes.js): lane lock and port derivation
- [scripts/playwright/start-playwright-web.js](../../../scripts/playwright/start-playwright-web.js): default port and Turbopack
- [playwright.config.ts](../../../playwright.config.ts), [playwright.integration.config.ts](../../../playwright.integration.config.ts), [playwright.tickets.local.config.ts](../../../playwright.tickets.local.config.ts), [playwright.tour.config.ts](../../../playwright.tour.config.ts): lane taken at config load
- [scripts/dev/cleanup.mjs](../../../scripts/dev/cleanup.mjs): `pnpm dev:cleanup`
- [scripts/test/affected-unit.mjs](../../../scripts/test/affected-unit.mjs): `pnpm test:affected`
- [scripts/performance/measure-test-speed.mjs](../../../scripts/performance/measure-test-speed.mjs): measurement harness
- [tests/scripts/local-test-speed/](../../../tests/scripts/local-test-speed/): unit tests

## Change Log

- 2026-12-11: Problem and design written. Lane cap, per-worktree ports, `dev:cleanup`,
  `supabase:start:lean`, Turbopack switch and `test:affected` implemented with unit tests.
  Supabase service audit done read-only. All measurements on hold until the machine is quiet.
