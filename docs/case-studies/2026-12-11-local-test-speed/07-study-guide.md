# 07 — Study guide

## Takeaways

1. **A timeout on a saturated machine is not evidence.** Before treating a slow failure as a bug,
   check what else was running. Then change the system so contention can't happen silently.
2. **Check the lifecycle, not the hook names.** `globalSetup` sounds like "before anything", but in
   Playwright 1.60 the `webServer` starts first. Reading the runner's task order moved the gate to
   config load.
3. **Pick a lock the operating system releases.** Exclusive create (`'wx'`) gives mutual exclusion
   in one line, but recovering a dead holder's file takes read-judge-delete steps that race. Review
   round 1 found exactly that. A listening socket is released by the kernel when its holder dies, so
   there is nothing to recover, as long as the holder is the process that needs the lock (round 2).
4. **A test that simulates concurrency can't find a race.** The first lock tests used pre-written
   files and fake clocks and passed with the race in place. Real processes released at the same
   instant are the test that matters.
5. **Derive per-agent values instead of allocating them.** A hash of the worktree path gives each
   worktree stable ports with no shared state to clean up.
6. **Some destructive steps can't be made safe, only removed.** A process tree is not proof (pids
   are reused), and even a re-check right before a kill leaves a window. `dev:cleanup` now
   classifies from each process's own evidence and prints a command for a person to run.
7. **Measure under similar load, or not at all.** A number taken while seven other lanes run measures
   the other lanes.
8. **"Compatible on paper" is a hypothesis.** The config review found no Turbopack blocker; one real
   run found one. Try the cheap empirical check before building switches around it.
9. **Suspiciously uniform timings are a bug report.** Every spec ending at about 182 s was a 180 s
   timeout, not a measurement.

## Glossary

| Term | Meaning here |
| --- | --- |
| Worktree | A second working directory of the same git repository on its own branch; each agent works in one |
| Lane | Permission for one Playwright run to execute; `PLAYWRIGHT_MAX_LANES` lanes exist machine-wide |
| Lane holder | The Playwright runner process that listens on a lane port (round 1 used a separate child process) |
| Advisory file | A file that says who holds a lock, for messages only; never used to decide ownership |
| Stale lock | A lock whose owner is gone; the first version recovered these, the socket design has none |
| Pid reuse | The OS giving a dead process's id to a new, unrelated process |
| `reuseExistingServer` | Playwright option: use whatever already answers on the port instead of starting a server |
| Dist dir | The folder `next dev` compiles into; each Playwright mode has its own, so caches persist |
| Turbopack | Next.js's Rust-based bundler for `next dev`; tried here and reverted because it failed to resolve a pnpm transitive dependency |
| Likely orphan | A process whose own command line names a deleted worktree, or a server on its worktree's own Playwright port with no lane and no runner past the age threshold; listed with a stop command, never stopped automatically |
| `vitest related` | Runs only the test files that import (directly or indirectly) the given source files |

## Practice exercises

### 1. Reproduce the race the review found

Check out the first version (`git show 99256b1c:scripts/playwright/local-lanes.js`). Write a test
that starts four processes, releases them at the same instant with a "go" file (as
`fixtures/lane-client.cjs` does), and has each recover the same stale lane. How often do two
succeed? Then run the same test against the socket design.

### 2. Find the collision

Write a script that hashes every directory under your worktrees folder with `worktreePortBase`
and reports any two that share a base. Then work out the probability of a collision for 10 and
for 20 worktrees. At what count would you widen the range or add a collision check?

### 3. Find the window

Write down every step between "`dev:cleanup` decides pid 4242 is an orphan" and "the process is
gone" for the round-1 design (snapshot, re-query, compare, `taskkill`). Where can pid 4242 change
hands? Why can no amount of re-checking close that window, and what would need to change in the
operating system API for a kill to be safe (hint: Linux `pidfd`)?

### 4. A fairer queue

Lanes go to whichever waiter polls first after a release, not to the one that waited longest.
Sketch a ticket-based queue (a waiter writes `ticket-<time>-<pid>` and only the oldest live ticket
may claim) and list the new stale-recovery cases it adds. Could the socket design give the same
order without bringing stale files back?

## Self-check questions

1. Why is the lane taken at config load and not in `globalSetup`?
   <details><summary>Answer</summary>Playwright starts the <code>webServer</code> plugin before
   <code>globalSetup</code>, so a lane taken there would gate the run only after the memory-heavy
   <code>next dev</code> server had already started.</details>
2. Why did the lane move from lock files to a listening socket, and then into the runner itself?
   <details><summary>Answer</summary>Recovering a dead holder's file needs several steps (read, judge
   stale, delete, claim) that two waiters can interleave, so both could get the lane. The kernel
   lets only one process listen on a port and frees it when that process dies, so there is no stale
   state to recover. A helper process holding the socket protected only itself: if it died, the run
   went on without a lane. Binding without a host is synchronous, so the runner can hold it.</details>
3. How do Playwright workers avoid waiting for a lane their own run already holds?
   <details><summary>Answer</summary>The runner sets <code>PLAYWRIGHT_LANE_HELD</code> in its
   environment after acquiring. Workers inherit it, and <code>shouldSkipLane</code> returns true.
   Workers also have <code>TEST_WORKER_INDEX</code> set.</details>
4. Why does `pnpm dev:cleanup` print commands instead of stopping orphans?
   <details><summary>Answer</summary>Checking a pid and killing it are two steps, and on Windows a
   pid can be reused in between, so an automatic kill could hit someone else's process. A person can
   look at the listing and decide. The tool still never flags a 3000/3001 server.</details>
5. Why does `pnpm test:affected` run the whole suite when `tsconfig.json` changes?
   <details><summary>Answer</summary>No test imports a tsconfig, so <code>vitest related</code>
   would select nothing, yet a compiler or path-alias change can affect every test.</details>
6. Per-worktree ports make collisions rare. Why do local runs still refuse an occupied port?
   <details><summary>Answer</summary>Rare is not never: with 266 slots, two worktrees can share a
   port, and reusing that server would silently test another checkout's code. Failing with a clear
   message is cheap; `PLAYWRIGHT_REUSE_SERVER=1` opts back in.</details>

## Further reading

- Playwright: [Web server](https://playwright.dev/docs/test-webserver) and
  [Global setup and teardown](https://playwright.dev/docs/test-global-setup-teardown).
- Node.js: [`net.Server.listen`](https://nodejs.org/api/net.html#serverlisten), [File system flags](https://nodejs.org/api/fs.html#file-system-flags) (`'wx'`) and
  [`Atomics.wait`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Atomics/wait).
- Next.js: [Turbopack](https://nextjs.org/docs/app/api-reference/turbopack).
- Vitest: [CLI `related`](https://vitest.dev/guide/cli.html#vitest-related).
- Supabase CLI: [`supabase start`](https://supabase.com/docs/reference/cli/supabase-start) (`-x` to
  exclude services).
