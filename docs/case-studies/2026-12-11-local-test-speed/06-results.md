# 06 — Results

## Status at time of writing (2026-12-11)

Five of the six workstreams ship on `feat/local-test-speed`, rebased on `c52e9efd`: the lane cap,
per-worktree ports, `pnpm dev:cleanup`, `pnpm supabase:start:lean` and `pnpm test:affected`.
Turbopack was tried and reverted, because it does not compile this app. Measurements were taken
once the capacity scheduler declared the machine quiet (2.9–6.1 GB free, 4–8 `node` processes),
after being held while it was saturated (0.1 GB free, 100% CPU, 7 lanes).

## Review round 1

A code review of the first version found three blockers and three should-fix items, all fixed as new
commits:

| Finding | Fix |
| --- | --- |
| B1: stale-lock recovery could let two runs into one lane (read-then-delete races) | Lanes are loopback sockets held by a child process; the OS frees them when a run dies; the lane file is advisory only |
| B2: `--kill-orphans` could kill a misidentified process (ancestry, pid reuse) | Stops one pid only on its own command line and own Playwright port; never 3000/3001; identity re-checked just before the kill |
| B3: a port collision let a run reuse another checkout's server | Local runs refuse an occupied port with a message naming it; `PLAYWRIGHT_REUSE_SERVER=1` opts in; CI unchanged |
| S5: `test:affected` missed tests that read files from disk or run scripts | An explicit map plus a scan for tests that name the changed path; NUL-separated git output |
| S6: the harness deleted the shared dist dir before taking a lane | A bench-only dist dir; server metrics take a lane first |
| S7: tests faked concurrency | Real-process tests for simultaneous contention, a crash while holding, and release; cleanup identity fixtures; affected-selection cases |

The first version's tests passed with the race in place, because they simulated contention with
pre-written files and fake clocks. The lesson is in `07-study-guide.md`.

## Review round 2

The last full review round found two blockers in the round-1 design and four should-fix items:

| Finding | Fix |
| --- | --- |
| B1: if the holder process died, the run kept going without a lane | The runner binds the lane port itself (synchronous bind without a host); `lane-holder.js` is gone |
| B2 + B3: cleanup ownership proof and the pid-reuse window between check and kill | Decision: no automatic termination. `dev:cleanup` lists, and prints `taskkill /PID <pid> /F` or `kill <pid>` per likely orphan; `--kill-orphans` is removed |
| S4: no validation of the lane port range | Base, upper bound and overlap with server ports checked before binding; unusable ports skipped, all-unusable fails clearly |
| S5: one shared benchmark dist dir | Per invocation (`.next-playwright-bench-<pid>`), deleted at the end |
| S6: lane tests used a fixed delay, mixed startup errors with contention, covered one death direction, and used fixed port ranges | Readiness barrier; `busy` only on timeout; killed run and killed child; OS-assigned free ports |
| S6: nothing pinned `-z` | A real-collector test with a space and non-ASCII characters; it fails with `-z` removed |

## Shipped vs acceptance criteria

| # | Criterion (`01-problem.md`) | Status |
| --- | --- | --- |
| 1 | At most N runs at once; waiters say who holds the lane; crashes don't block forever | Done: real-process tests (contention, both death directions, release); real two-run queue checks after the first version and after round 1 (`05-testing.md`) |
| 2 | Every Playwright entry point respects the cap, on Windows | Done: all four configs; the mock config was exercised in real runs, the others by `--list` and a type check |
| 3 | Per-worktree default ports; env vars still win | Done |
| 4 | `pnpm dev:cleanup` lists, and kills only orphans on request | Changed in round 2: list-only, with a printed stop command per likely orphan. List mode run on the real process table, including during a real run (its processes listed as owned, 0 orphans) |
| 5 | Lean Supabase start exists; the full start is unchanged | Done; switching the shared stack is left to the owner |
| 6 | `pnpm test:affected` with a safe fallback | Done |
| 7 | Every kept change backed by numbers; anything that doesn't help is reverted | Done: Turbopack reverted; numbers below |
| 8 | CI unchanged | Done by construction: every new behavior checks `CI`; `pnpm precheck` and `pnpm typecheck` pass |

## Measured impact

Medians of 3, raw samples in `docs/features/local-test-speed/optimization.md`.

| Measure | Result |
| --- | --- |
| Lane cost per run, warm spec | 49.4 s off → 47.2 s on (−2.1 s, within noise) |
| Lane cost per run, cold spec | 61.9 s off → 57.8 s on (−4.1 s, within noise) |
| Peak working set of one Playwright `next dev` tree | about 2.5–2.8 GB (2,559 MB cold, 2,816 MB warm) |
| `next dev` first healthy response | 25.0 s cold, 12.4 s warm |
| Full `vitest run` vs `vitest related` on one shared helper | 99.8 s vs 7.6 s (about 13×) |
| Supabase services the lean start skips | about 582 MiB (`docker stats`) |
| Leftover server found by the first `dev:cleanup` run | 1,721 MB, 37 min after its runner exited |

**A later slowdown, checked (2026-12-12).** After round 2, solo runs of the same spec took 162 s
and then 186 s (warm), well above the 47 s warm median. Under the same conditions, `main` in a
throwaway worktree could not even start its server within 180 s. The slowdown is environmental, not
the branch; details are in `docs/features/local-test-speed/optimization.md` ("Re-check after review
round 2"). The medians above come from the quiet-machine rounds and still compare like with like.

What these numbers support, and what they don't:

- **The lane is free for a single run.** It was never meant to make one run faster. Its value is
  that three runs no longer stack three ~2.6 GB servers onto a 15.7 GB machine. That claim rests on
  the memory figure and the day's symptoms, not on a timed three-way contention test. That test would
  have broken the one-heavy-command limit this lane ran under.
- **`test:affected` is the clearest speed win** for agents, who mostly change one or a few files.
- **Turbopack: no number exists.** It failed before it could be timed.

## What worked

- **Reading the runner's source before choosing a hook.** The Playwright task order settled the
  lane's location in one grep, before any code was written.
- **Testing with real processes and sockets (after round 1).** The lane tests start several real
  processes and release them at the same instant, and kill a holder with `SIGKILL`. The first
  version's file-based tests used real files but simulated time and contention, and missed the race.
- **Alternating before and after within each round.** Load drift (free memory moved from 2.9 to
  6.1 GB during the run) hit both sides equally. The within-side spread (up to 27 s) made it obvious
  that the 2–4 s differences are noise.
- **A capacity hold instead of noisy numbers.** Waiting for `GO` cost time, but every number in this
  study comes from a quiet machine.

## What was harder than expected

- **Measuring on a machine that is the problem.** Contention, the thing being fixed, also makes
  measurement meaningless, so the work had to wait for a quiet window.
- **Two invalid measurement runs.** The first wrote into `test-results/`, which Playwright empties.
  The second ran before `pnpm install` had picked up a dependency the rebase brought in, so every
  page failed to compile, and the harness counted a 5xx as "responding". Both were caught from exit
  codes and timings that were too uniform (every spec at about 182 s), not from a test.
- **Turbopack on paper versus in practice.** The config review found no blocker (no `webpack()`
  hook, plain `distDir`). The real run failed on module resolution through pnpm's store.
- **Windows process trees.** `shell: true` puts `cmd.exe` between Node processes, and a home
  directory with spaces nearly made live worktrees look deleted. Review then showed the tree itself
  is not evidence: pids are reused, so kills now rely only on a process's own properties.
- **Synchronous config, asynchronous lock.** Playwright doesn't await a config that returns a
  Promise, and `listen()` with a host completes later, so round 1 used a holder process (and
  learned that on Windows its status file had to be append-only). Round 2 found that `listen()`
  without a host binds synchronously, and the holder could go.

## What we would change next time

- Run `pnpm install` after every rebase, before any timing, and have the harness fail on any 5xx or
  non-zero exit instead of recording it.
- Try the cheap empirical check (one spec with the new bundler) before writing the opt-out plumbing.
- Grep the test runner's `exclude` list before naming a test folder.
- Start from a lock the operating system releases, held by the process that needs it, and write a
  real multi-process contention test before the implementation, not after.
- Ask early whether a destructive feature is needed at all. Two rounds went into making
  `--kill-orphans` safe before it was removed.

## Tech debt

### F1 — Lean Supabase runtime verification (medium)

When no other worktree uses the stack, the owner runs `pnpm supabase:stop`, then
`pnpm supabase:start:lean`, `pnpm test:rls` and one real-stack spec.

### F2 — Turbopack root cause (low)

Re-test `next dev --turbopack` from a short path to check the path-length hypothesis. Then try a
Next.js upgrade. Until then the Playwright server stays on webpack.

### F3 — A fair queue (low)

Lanes go to whichever waiter polls first after a release. A ticket queue would serve the longest
waiter first (see `07-study-guide.md`, exercise 4).

### F4 — Port collision detection (done in round 1)

Local runs now refuse an occupied port instead of reusing it.

### F5 — `--kill-orphans` on a real process tree (closed in round 2)

Killing was removed; `dev:cleanup` only lists.

### F6 — Listening-port evidence outside Windows (low)

`ps` gives no listening ports, so on macOS and Linux only a server's own `--port` argument proves it
is a Playwright server; Next's server child is then not flagged. `lsof -iTCP -sTCP:LISTEN` would
close the gap.
