# Local Test Speed Task Tracker

Optimization record: [optimization.md](./optimization.md). Case study:
[docs/case-studies/2026-12-11-local-test-speed](../../case-studies/2026-12-11-local-test-speed/01-problem.md).

## Current Status

Code and unit tests are done. All measurements, the Turbopack keep-or-revert decision, the
browser smoke run and the lean Supabase switch are waiting for a quiet machine (`GO` from the
capacity scheduler).

## Tasks

### Done

- 2026-12-11 — Case study `01-problem.md`, `02-design.md`.
- 2026-12-11 — Machine-wide Playwright lane cap (`scripts/playwright/local-lanes.js`, all four
  Playwright configs). Validation: `pnpm exec vitest run tests/scripts/local-test-speed`, 16 lane
  and port tests pass.
- 2026-12-11 — Per-worktree default ports (`local-lanes.js`, `start-playwright-web.js`, configs,
  `e2e/uhp-wellness-evaluation.spec.ts` now uses the project `baseURL`). Validation: port unit
  tests; a scoped `tsc` check of the four configs.
- 2026-12-11 — `pnpm dev:cleanup` (`scripts/dev/cleanup.mjs`). Validation: 10 unit tests; list mode
  against the real process table.
- 2026-12-11 — `pnpm test:affected` (`scripts/test/affected-unit.mjs`). Validation: 10 unit tests;
  `--dry-run`.
- 2026-12-11 — Supabase service audit (read-only) and `pnpm supabase:start:lean`.

### In Progress

### Deferred

- **Baseline and after measurements.** Reason: machine at 0.1 GB free, 100% CPU, 7 lanes running
  (scheduler hold). Resume: scheduler sends `GO`.
- **Turbopack keep or revert.** Depends on the measurements and `pnpm test:e2e:smoke`
  (`ui-mocked`). Resume: after `GO`.
- **Runtime check of the lane cap** with two real Playwright runs. Resume: after `GO`.
- **Lean Supabase switch and verification** (`pnpm test:rls`, one real-stack spec). Reason: the
  shared stack is in use by other worktrees. Resume: the owner restarts it when idle.
- **`pnpm typecheck`** (all packages). Reason: heavy run during the hold; the change touches no
  package source. Resume: after `GO`.

### Skipped

### Blocked

## Session History

- 2026-12-11 — Planned and implemented all six workstreams. The lane is taken at config load
  because Playwright 1.60 starts the `webServer` before `globalSetup`. A first baseline was stopped
  (harness wrote under `test-results/`, which Playwright clears) and then all measurement was put
  on hold by the capacity scheduler. Risks: with five worktrees there is about a 4% chance
  that two share derived ports (the lane cap stops colliding runs from running together); Turbopack is on by
  default locally until measured.
