# Local Test Speed Task Tracker

Optimization record: [optimization.md](./optimization.md). Case study:
[docs/case-studies/2026-12-11-local-test-speed](../../case-studies/2026-12-11-local-test-speed/01-problem.md).

## Current Status

Implemented, measured and committed on `feat/local-test-speed` (rebased on `c52e9efd`). Not pushed.
Turbopack was tried and reverted. The lean Supabase switch is left to the owner, because the stack is
shared.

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
