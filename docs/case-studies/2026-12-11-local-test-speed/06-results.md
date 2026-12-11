# 06 — Results

## Status at time of writing (2026-12-11)

All six workstreams are implemented and unit-tested on `feat/local-test-speed`. **No speed numbers
are claimed yet.** The capacity scheduler held all measurement and heavy runs, because free RAM was
0.1 GB, CPU was at 100% and seven test lanes were running in other worktrees. This file will be
updated with before/after medians once the machine is quiet. Until then, every "faster" below is a
hypothesis.

## Shipped vs acceptance criteria

| # | Criterion (`01-problem.md`) | Status |
| --- | --- | --- |
| 1 | At most N runs at once; waiters say who holds the lane; crashes don't block forever | Done (unit-tested); a runtime check with two real runs is pending |
| 2 | Every Playwright entry point respects the cap, on Windows | Done: all four configs; tested on Windows |
| 3 | Per-worktree default ports; env vars still win | Done |
| 4 | `pnpm dev:cleanup` lists, and kills only orphans on request | Done; list mode run on the real process table |
| 5 | Lean Supabase start exists; the full start is unchanged | Done; switching the shared stack is left to the owner |
| 6 | `pnpm test:affected` with a safe fallback | Done |
| 7 | Every kept change backed by before/after numbers | **Pending** (measurement hold) |
| 8 | CI unchanged | Done by construction: every new behavior checks `CI`; `pnpm precheck` passed |

## Measured impact

What is measured so far:

| Measure | Value | Source |
| --- | --- | --- |
| Memory of the Supabase services the lean start skips | about 582 MiB (analytics 266.9, studio 136.0, pg_meta 119.1, imgproxy 60.4) | `docker stats --no-stream`, 2026-12-11 |
| Leftover server found by the first `dev:cleanup` run | 1,721 MB, 37 min after its Playwright runner exited | `pnpm dev:cleanup` list mode |
| Servers and wrappers from other worktrees at that moment | 12 processes, 2,371 MB | same |

Pending, with the method in `docs/features/local-test-speed/optimization.md`: cold and warm spec wall
time, `next dev` first response and first route compile, the server's peak working set (webpack
versus Turbopack), and `vitest run` wall time.

## What worked

- **Reading the runner's source before choosing a hook.** The Playwright task order settled the
  lane's location in one grep, before any code was written.
- **Testing with real files and a real dead pid.** The lock tests exercise `fs` and
  `process.kill(pid, 0)` for real, so they test what Windows actually does, not a mock of it.
- **Running the cleanup lister on the live machine early.** It confirmed the classifier against real
  command lines (the start script has no path in its own) and immediately found a real leftover.

## What was harder than expected

- **Measuring on a machine that is the problem.** The thing being fixed (contention) is also what
  makes measurement meaningless, so the work had to wait for a quiet window.
- **Windows process trees.** `shell: true` puts `cmd.exe` between Node processes, which broke the
  first version of kill-root selection, and a home directory with spaces nearly made live worktrees
  look deleted.
- **Hidden exclusions.** The test folder name `playwright/` was excluded by the root Vitest config,
  and Playwright silently empties `test-results/`.

## What we would change next time

- Write the measurement harness to `os.tmpdir()` from the start, and ask the capacity scheduler for
  a quiet window before starting the baseline.
- Grep the test runner's `exclude` list before naming a test folder.

## Tech debt

### F1 — Measurements and the Turbopack decision (high)

Run the harness before and after under similar load, record the medians, and keep or revert Turbopack
on the numbers and a passing `pnpm test:e2e:smoke`.

### F2 — Lean Supabase runtime verification (medium)

When no other worktree uses the stack, the owner runs `pnpm supabase:stop`, then
`pnpm supabase:start:lean`, `pnpm test:rls` and one real-stack spec.

### F3 — A fair queue (low)

Lanes go to whichever waiter polls first after a release. A ticket queue would serve the longest
waiter first (see `07-study-guide.md`, exercise 4).

### F4 — Port collision detection (low)

With about a 4% chance of a collision across five worktrees, a run could check that the server on
its port belongs to its worktree (for example, a marker endpoint or the server's pid owner) before
reusing it.
