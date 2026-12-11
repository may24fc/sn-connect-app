# 07 — Study guide

## Takeaways

1. **A timeout on a saturated machine is not evidence.** Before treating a slow failure as a bug,
   check what else was running. Then change the system so contention can't happen silently.
2. **Check the lifecycle, not the hook names.** `globalSetup` sounds like "before anything", but in
   Playwright 1.60 the `webServer` starts first. Reading the runner's task order moved the gate to
   config load.
3. **The lock is easy; recovery is the design.** Exclusive create (`'wx'`) gives mutual exclusion in
   one line. Dead owners, reused pids, half-written files and abandoned guards are where the work is.
4. **Derive per-agent values instead of allocating them.** A hash of the worktree path gives each
   worktree stable ports with no shared state to clean up.
5. **Destructive tools need positive proof.** `dev:cleanup` lists by default, acts only on processes
   it can trace to a checkout, and treats anything ambiguous as not an orphan.
6. **Measure under similar load, or not at all.** A number taken while seven other lanes run measures
   the other lanes.
7. **"Compatible on paper" is a hypothesis.** The config review found no Turbopack blocker; one real
   run found one. Try the cheap empirical check before building switches around it.
8. **Suspiciously uniform timings are a bug report.** Every spec ending at about 182 s was a 180 s
   timeout, not a measurement.

## Glossary

| Term | Meaning here |
| --- | --- |
| Worktree | A second working directory of the same git repository on its own branch; each agent works in one |
| Lane | Permission for one Playwright run to execute; `PLAYWRIGHT_MAX_LANES` lanes exist machine-wide |
| Guard | A short-lived lock file that serialises the scan-and-claim of lanes |
| Stale lock | A lock whose owner is gone (dead pid) or that is older than the maximum age |
| Pid reuse | The OS giving a dead process's id to a new, unrelated process |
| `reuseExistingServer` | Playwright option: use whatever already answers on the port instead of starting a server |
| Dist dir | The folder `next dev` compiles into; each Playwright mode has its own, so caches persist |
| Turbopack | Next.js's Rust-based bundler for `next dev`; tried here and reverted because it failed to resolve a pnpm transitive dependency |
| Orphan | A server whose worktree is gone, or a Playwright server with no lane and no runner past the age threshold |
| `vitest related` | Runs only the test files that import (directly or indirectly) the given source files |

## Practice exercises

### 1. Break the lock on purpose

Comment out the `withGuard` wrapper in `tryAcquireLane` and write a test that runs two claims
"at once" (two child processes started together, each calling `tryAcquireLane` against the same
directory with a stale lane present). How often do both succeed? What does that tell you about why
the guard exists?

### 2. Find the collision

Write a script that hashes every directory under your worktrees folder with `worktreePortBase`
and reports any two that share a base. Then work out the probability of a collision for 10 and
for 20 worktrees. At what count would you widen the range or add a collision check?

### 3. Prove `--kill-orphans` safely

Design a test that runs `pnpm dev:cleanup --kill-orphans` against a real process tree without risk
to other agents: start a fake `next dev`-shaped process in a temporary fake worktree, delete the
directory, and assert that only that tree is stopped.

### 4. A fairer queue

Lanes go to whichever waiter polls first after a release, not to the one that waited longest.
Sketch a ticket-based queue (a waiter writes `ticket-<time>-<pid>` and only the oldest live ticket
may claim) and list the new stale-recovery cases it adds.

## Self-check questions

1. Why is the lane taken at config load and not in `globalSetup`?
   <details><summary>Answer</summary>Playwright starts the <code>webServer</code> plugin before
   <code>globalSetup</code>, so a lane taken there would gate the run only after the memory-heavy
   <code>next dev</code> server had already started.</details>
2. Why isn't "is the pid alive?" enough to decide a lane is stale?
   <details><summary>Answer</summary>The OS can reuse a dead owner's pid for an unrelated process,
   so a dead lane could look alive forever. A maximum age covers that.</details>
3. How do Playwright workers avoid waiting for a lane their own run already holds?
   <details><summary>Answer</summary>The runner sets <code>PLAYWRIGHT_LANE_HELD</code> in its
   environment after acquiring. Workers inherit it, and <code>shouldSkipLane</code> returns true.
   Workers also have <code>TEST_WORKER_INDEX</code> set.</details>
4. Why does `pnpm dev:cleanup` never kill a `pnpm dev:web` server in a live worktree?
   <details><summary>Answer</summary>Only Playwright-owned servers can be age-based orphans. A
   human-started server may be in use, and the tool can't know, so it leaves it alone.</details>
5. Why does `pnpm test:affected` run the whole suite when `tsconfig.json` changes?
   <details><summary>Answer</summary>No test imports a tsconfig, so <code>vitest related</code>
   would select nothing, yet a compiler or path-alias change can affect every test.</details>
6. Why are per-worktree ports safe with `reuseExistingServer: true`?
   <details><summary>Answer</summary>The server on your derived port can only have been started
   from your worktree (barring a hash collision), so reusing it tests your own code.</details>

## Further reading

- Playwright: [Web server](https://playwright.dev/docs/test-webserver) and
  [Global setup and teardown](https://playwright.dev/docs/test-global-setup-teardown).
- Node.js: [File system flags](https://nodejs.org/api/fs.html#file-system-flags) (`'wx'`) and
  [`Atomics.wait`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Atomics/wait).
- Next.js: [Turbopack](https://nextjs.org/docs/app/api-reference/turbopack).
- Vitest: [CLI `related`](https://vitest.dev/guide/cli.html#vitest-related).
- Supabase CLI: [`supabase start`](https://supabase.com/docs/reference/cli/supabase-start) (`-x` to
  exclude services).
