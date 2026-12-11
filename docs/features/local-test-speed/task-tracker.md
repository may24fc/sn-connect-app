# Local Test Speed Task Tracker

Optimization record: [optimization.md](./optimization.md). Case study:
[docs/case-studies/2026-12-11-local-test-speed](../../case-studies/2026-12-11-local-test-speed/01-problem.md).

## Current Status

Implemented, measured and committed on `feat/local-test-speed` (rebased on `c52e9efd`). Not pushed.
Turbopack was tried and reverted. The lean Supabase switch is left to the owner, because the stack is
shared. Review rounds 1 and 2 are fixed and committed; the round-1 queue check ran on the real machine.

## Tasks

### Done

- 2026-12-11 — Case study, all 8 files; `node scripts/case-studies/check.mjs` reports no errors.
- 2026-12-11 — Machine-wide Playwright lane cap (`scripts/playwright/local-lanes.js`, all four
  Playwright configs). Validation: 16 lane and port unit tests; two real concurrent runs (the second
  waited 40 s with the holder printed, then passed); no measurable per-run cost (3+3 alternating
  samples, warm and cold).
- 2026-12-11 — Per-worktree default ports (`local-lanes.js`, `start-playwright-web.js`, configs).
  Validation: port unit tests; spec runs on port 3950; `--list` of the integration config.
- 2026-12-11 — `pnpm dev:cleanup` (`scripts/dev/cleanup.mjs`). Validation: 10 unit tests; list mode
  against the real process table, before and after the measurement runs (0 leftovers after).
- 2026-12-11 — `pnpm test:affected` (`scripts/test/affected-unit.mjs`). Validation: 10 unit tests;
  `vitest related` 7.6 s versus 99.8 s for the full suite (medians of 3).
- 2026-12-11 — Supabase service audit (read-only) and `pnpm supabase:start:lean`.
- 2026-12-11 — Measurements (`optimization.md` "Measurements").
- 2026-12-11 — `pnpm typecheck` (all packages), `pnpm precheck`, scoped Biome: pass.
- 2026-12-11 — Review round 1: B1 socket lanes (`lane-holder.js`), B2 own-evidence `dev:cleanup`,
  B3 no local server reuse, S5 file-reading tests in `test:affected`, S6 bench dist dir, S7
  real-process and identity tests. Validation: 44 unit tests in `tests/scripts/local-test-speed`
  (lane tests 5 consecutive passes); case-study check; Biome; precheck.
- 2026-12-11 — Lane-queue check after round 1 (two real runs 8 s apart, port 3872, machine loaded
  by another worktree's `pnpm test:rls`, about 0.8 GB free): the second run waited 934 s printing
  the holder, then passed; the first hit the 180 s web-server timeout under load. `pnpm dev:cleanup`
  during the first run listed its processes as owned, 0 orphans.
- 2026-12-11 — Review round 2: B1 runner-owned lane socket (`lane-holder.js` removed), B2/B3
  list-only `dev:cleanup`, S4 lane range validation, S5 per-invocation bench dist dir, S6 lane test
  barrier, death directions, OS-assigned ports, and a `-z` test. Validation: 49 unit tests (lane
  tests 5 consecutive passes); case-study check; precheck.

### In Progress


### Deferred

- **Lean Supabase switch and verification** (`pnpm test:rls`, one real-stack spec on the lean stack).
  Reason: the local stack is shared by every worktree, and restarting it would interrupt other agents.
  Resume: the owner runs `pnpm supabase:stop`, then `pnpm supabase:start:lean`, when no other worktree
  is testing.
- **Concurrent-versus-queued timing.** Reason: it needs three dev servers at once, which breaks the
  scheduler's one-heavy-command limit. Resume: only if the scheduler allows a deliberate contention test.

### Skipped

- **Turbopack for the Playwright server.** `next dev --turbopack` fails with `Module not found:
  '@radix-ui/react-dismissable-layer'` (a dependency of `@radix-ui/react-select`, reached through
  `packages/ui`) until Playwright's web-server timeout, while webpack passes. Reverted. Resume
  condition: in `optimization.md` O5.

### Blocked

## Session History

- 2026-12-11 — Planned and implemented all six workstreams. The lane is taken at config load
  because Playwright 1.60 starts the `webServer` before `globalSetup`. Measurement was held by the
  capacity scheduler (0.1 GB free, 7 lanes).
- 2026-12-11 (after `GO`) — Rebased on `c52e9efd` (conflicts in the agent README, the CHANGELOG and a
  spec that main had already fixed the same way). The first measurement run was invalid: the rebase
  brought in `remark-gfm`, and the worktree needed `pnpm install`. The harness now treats a 5xx as not
  ready. Turbopack was reverted on evidence. Measured results are in `optimization.md`. Risks: with five
  worktrees there is about a 4% chance that two share derived ports (the lane cap stops colliding runs
  from running together).
- 2026-12-11 (review round 1) — Fixed three blockers and three should-fix items as new commits. The
  lock-file lane raced on recovery, so lanes became loopback sockets held by a child process; a
  Windows `EPERM` on renaming the holder's status file made it append-only. `dev:cleanup` no longer
  trusts the process tree. Runtime re-check held for `GO`.
- 2026-12-11 (review round 2) — The holder process went away once a synchronous bind (no host)
  turned out to work, so the runner holds its own lane. Automatic termination was removed from
  `dev:cleanup` by owner decision. A Windows job-object detail (children die with their parent)
  briefly broke the run-killed test until its grandchild was spawned detached.
