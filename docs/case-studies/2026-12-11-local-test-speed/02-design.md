# 02 · Design: one lane at a time, one port per worktree, measure before keeping

> Written before any code changed and corrected after the final code where the
> implementation differed (see `adr.md`). Line numbers refer to `main` at `f2e7ec22` unless stated
> otherwise.

## The shape of the fix

`01-problem.md` found six gaps. They fall into three groups:

| Group | Gaps | Fix | Kept only if |
|---|---|---|---|
| **Coordination** between worktrees | 1 (no cap), 2 (shared port), 3 (leftover servers) | A machine-wide lane lock, a per-worktree default port, `pnpm dev:cleanup` | Always: these fix correctness, not just speed |
| **Less work** per run | 4 (idle Supabase services), 5 (webpack compiles) | `pnpm supabase:start:lean`, Turbopack for the Playwright server (reverted: it does not compile the app) | Before/after numbers show a win |
| **Less work** per change | 6 (all-or-nothing unit tests) | `pnpm test:affected` | It runs fewer tests than the full suite and falls back safely |

All of it is local-only. Every new behavior is skipped when `CI` is set, so GitHub Actions keeps its
current ports, bundler and scheduling.

## Where a Playwright run can be gated

Illustrative (not from the repo):
```mermaid
flowchart TD
    CLI["pnpm test:e2e* / npx playwright test"] --> CFG["load playwright.config.ts<br/>(main runner process)"]
    CFG --> LANE{"lane free?<br/>(bind a lane port in the runner)"}
    LANE -->|no| WAIT["wait, print holder:<br/>pid, worktree, port"]
    WAIT --> LANE
    LANE -->|yes| WS["webServer plugin setup<br/>start-playwright-web.js → next dev"]
    WS --> GS["globalSetup (warm-up, seed checks)"]
    GS --> W["workers load the config again<br/>(lane already held: skip)"]
    W --> END["runner exits or is killed<br/>→ OS frees the lane port"]
```

The order matters. In Playwright 1.60 the runner sets up plugins, including `webServer`, before it
runs `globalSetup` (`createGlobalSetupTasks` in the bundled runner lists plugin setup tasks before
global setup tasks). A lock taken in `globalSetup` would only start after the memory-heavy
`next dev` server was already compiling, so the lane is taken when the config module loads, in the
runner's main process.

## Part 1: the lane lock

### Chosen design

> Revised in review rounds 1 and 2. The first version used lock files with stale recovery; round 1
> moved to a socket held by a child process; round 2 moved the socket into the runner. Why, in
> `adr.md` and `03-code-walkthrough.md` §2.

- **A lane is a listening socket in the runner.** Lane `n` is TCP port
  `PLAYWRIGHT_LANE_PORT_BASE + n - 1` (default base 47321, `n = 1..PLAYWRIGHT_MAX_LANES`, default 1).
  Only one process can listen on a port, and the kernel arbitrates. The runner binds it without a
  host, which Node does synchronously, so the blocking config load knows at once whether it holds it.
- **Release is automatic.** When the runner exits or is killed, the operating system frees the
  port. Sockets are not inherited, so a server the run started can't keep the lane. There is no
  stale state to recover: no age limit and no pid check.
- **Range validation.** Before binding, the range must be whole ports from 1024 to 65535 and must
  not cover the run's server port or 3000/3001. A lane port that can't be bound and has no listener
  is skipped with a warning; only an all-unusable range fails.
- **Advisory holder file.** `lane-<port>.json` records pid, worktree, port and config for the
  waiting message and `pnpm dev:cleanup`. Nothing reads it to decide ownership.
- **Inheritance.** After acquiring, the runner sets `PLAYWRIGHT_LANE_HELD` in its environment.
  Workers, which load the config again, and any child process inherit it and skip the lane.
- **Waiting.** The runner retries every 200 ms and prints the holders when it starts waiting and
  every 30 s after. It gives up after `PLAYWRIGHT_LANE_TIMEOUT_MIN` (default 30).
- **Skipped** when `CI` is set, when `PLAYWRIGHT_MAX_LANES=0`, and for commands that start no tests
  (`--list`, `show-report`, `merge-reports`).

### Alternatives considered

**A. Take the lock in `globalSetup`.** It's the documented hook for one-time setup.
- *Not chosen:* it runs after the `webServer` is already up, so the memory spike it should prevent
  has already happened.

**B. Take the lock in `start-playwright-web.js`.** The server script is the memory hog.
- *Cons:* a run that reuses an already-running server never calls the script, so it isn't
  counted. `pnpm dev:web:e2e` would hold a lane for as long as a human leaves it open. Configs
  without a server (`playwright.tickets.local.config.ts`) aren't covered.
- *Not chosen.*

**C. A wrapper CLI in `package.json`.** `"test:e2e": "node lane.js playwright test"`.
- *Cons:* `npx playwright test` and IDE runners bypass it.
- *Not chosen:* the brief requires every entry point.

**D. An OS named mutex or a lock server.** Strong, but needs a native module or a long-lived daemon.
- *Not chosen:* no new heavy dependencies.

**F. A socket held by a child process (round 1).** It needed a pipe to tie the child to the runner.
- *Replaced in round 2:* if only the child died, the run carried on without a lane.

**E. Lock files with stale recovery (the first version).** `'wx'` slot files under a short guard,
recovered when the pid was gone or the file older than 3 h.
- *Replaced in review round 1:* "read, judge stale, delete, claim" is several steps, and two
  waiters could interleave them. A listening socket gives the same no-dependency portability with
  the kernel as the arbiter.

## Part 2: a port per worktree

The default port comes from a hash of the worktree's absolute path (lower-cased on Windows, with
forward slashes): `base = 3200 + (sha256(path) mod 266) × 3`. The worktree's three servers use
`base` (mock auth), `base + 1` (real-stack integration) and `base + 2` (real auth), which keeps
today's relative layout (3002, 3003, 3004). The range is 3200–3997, which stays clear of 3000/3001
(the dev servers) and 3101 (`pnpm performance:serve`).

`PLAYWRIGHT_WEB_PORT` and `PLAYWRIGHT_INTEGRATION_PORT` still win. In CI the defaults stay 3002,
3003 and 3004.

*Residual risk:* with 266 slots, two of five worktrees share a slot about 4% of the time. The lane
cap of 1 means two colliding runs can't run at once. A local run also refuses a port that is already
in use (round 1), so a collision fails with a message naming the port and its override instead of
silently reusing another checkout's server. `PLAYWRIGHT_REUSE_SERVER=1` opts back in.

## Part 3: `pnpm dev:cleanup`

- **Listing.** On Windows, one PowerShell call to `Get-CimInstance Win32_Process` for `node.exe`
  (pid, parent pid, command line, creation date, working set). Elsewhere, `ps`.
- **Scope.** A process is listed only if its command line, or that of a verified parent or child,
  contains the repo root or a sibling worktree path, and it is a `next dev`, `next start`,
  `start-playwright-web.js` or Playwright runner process. Everything else is ignored.
- **Report.** Pid, kind, worktree, port (parsed from `--port`), age and memory, plus the current lane
  holders.
- **List-only (round 2).** Nothing is stopped automatically. A likely orphan is decided only on the
  process's own evidence: its own command line names the worktree, and either the worktree
  directory is gone, or its own `--port` or listening port is one of that worktree's Playwright
  ports with no lane and no runner there and it is older than `--older-than` minutes (default 60).
  Ports 3000 and 3001 never count. For each likely orphan the tool prints `taskkill /PID <pid> /F`
  (or `kill <pid>`) for a person to run after checking the pid. Ancestry only labels rows.
  (Round 1 killed with an identity re-check; round 2 removed killing, because the check and the
  kill are two steps a reused pid can fall between.)

## Part 4: lean local Supabase

| Service | Used by tests? | Lean start |
|---|---|---|
| Postgres, PostgREST, GoTrue (auth), Kong | Yes: every RLS test and real-stack spec | Keep |
| Storage API | Yes: storage RLS tests and the import spec | Keep |
| Realtime | Indirectly: several app screens subscribe to channels; a failed socket can trip the page guard | Keep |
| Inbucket (mail catcher) | Auth emails; about 8 MB | Keep |
| Studio, postgres-meta | No (human UI) | Exclude |
| imgproxy | No test transforms images | Exclude |
| Logflare (analytics), vector | No | Exclude |
| Edge runtime | No test invokes functions | Exclude |

`pnpm supabase:start:lean` becomes the documented start for tests. `pnpm supabase:start` is unchanged.
The shared stack is not restarted while other worktrees use it; until it can be, the saving is
measured per container with `docker stats --no-stream`.

## Part 5: Turbopack for the Playwright server

`apps/web/next.config.ts` has no `webpack()` hook, and `distDir` is a plain config value, which
Turbopack supports. The start script adds `--turbopack` unless `PLAYWRIGHT_TURBOPACK=0` or `CI` is
set. The bundler joins the dist-dir fingerprint, so switching bundlers clears the cache instead of
mixing the two output formats. It stays only if it is faster on cold and warm runs and the mocked
smoke set passes.

**Outcome (corrected after measurement):** it did not compile the app. Every request failed with
`Module not found: Can't resolve '@radix-ui/react-dismissable-layer'` (a dependency of
`@radix-ui/react-select`, reached through `packages/ui`), while webpack passed the same spec in the
same worktree. Turbopack was reverted before any timing, and no switch ships. See `adr.md` and
`06-results.md`.

## Part 6: `pnpm test:affected`

1. Collect changed files: `git diff --name-only <merge-base with origin/main>...HEAD`, plus staged,
   unstaged and untracked files.
2. If any of them is Vitest config, test setup, `package.json`, the lockfile or a `tsconfig`, run the
   full suite.
3. Otherwise run `vitest related --run` on the changed files that still exist, or report that nothing
   is affected.

## Measurement plan

`AGENTS.md` "Latency Measurement" is written for app response times (`pnpm performance:latency`).
This work measures tooling wall time, so a small harness (`scripts/performance/measure-test-speed.mjs`)
records, three times each and as medians:

- cold and warm wall time for one small `@smoke` spec (`e2e/marketing-report-platform-presets.spec.ts`),
- `vitest run` wall time for the full unit suite,
- time from starting the Playwright server to its first HTTP response,
- peak working set of the server's process tree,

plus free memory and the `node` process count at each sample. Before and after are taken on the same
port and dist dir under the load at the time, and the noise is recorded instead of hidden.

### Comparison

Scores run 1–5; higher is better.

| Lane gate location | Complexity | Reliability | Coverage of entry points | Maintainability |
|---|---|---|---|---|
| A. `globalSetup` | 5 | 2 (too late) | 4 | 5 |
| B. Server script | 4 | 2 | 2 | 4 |
| C. Wrapper CLI | 4 | 4 | 2 | 4 |
| D. OS mutex / daemon | 1 | 5 | 5 | 2 |
| **Config load (chosen)** | **3** | **4** | **5** | **4** |

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| A crashed run blocks every worktree | The OS frees the lane socket when the runner dies; the waiting message names the holder |
| Two runs both claim one lane | Only one process can listen on a port; tested with four processes released at the same instant |
| A lane is held while a human leaves Playwright UI mode open | Documented; `PLAYWRIGHT_MAX_LANES=0` opts out for one command |
| The derived port changes what docs and memory notes say | Docs updated; the start script prints the port it uses |
| Cleanup kills a human's server or a reused pid | Nothing is killed automatically; the tool prints a command for a person to run after checking the pid |
| The run continues after losing its lane | The runner holds the socket itself; there is no separate process to lose |
| A colliding port makes a run test another checkout | Local runs refuse an occupied port unless `PLAYWRIGHT_REUSE_SERVER=1` |
| Turbopack renders something differently from webpack | Opt-out env var; CI keeps webpack; the mocked smoke set must pass. (It failed to compile instead, and was reverted.) |
| Measurements are swamped by other worktrees' load | Medians of 3+, load recorded per sample, conclusions stated with their noise |
