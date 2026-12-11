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
    CFG --> LANE{"lane free?<br/>(lock files in os.tmpdir())"}
    LANE -->|no| WAIT["wait, print holder:<br/>pid, worktree, port, age"]
    WAIT --> LANE
    LANE -->|yes| WS["webServer plugin setup<br/>start-playwright-web.js → next dev"]
    WS --> GS["globalSetup (warm-up, seed checks)"]
    GS --> W["workers load the config again<br/>(lane already held: skip)"]
    W --> END["process exit → lock removed<br/>(or stale-recovered if killed)"]
```

The order matters. In Playwright 1.60 the runner sets up plugins, including `webServer`, before it
runs `globalSetup` (`createGlobalSetupTasks` in the bundled runner lists plugin setup tasks before
global setup tasks). A lock taken in `globalSetup` would only start after the memory-heavy
`next dev` server was already compiling, so the lane is taken when the config module loads, in the
runner's main process.

## Part 1: the lane lock

### Chosen design

- **Slots as files.** `os.tmpdir()/sn-connect-playwright-lanes/lane-<n>.json` for
  `n = 1..PLAYWRIGHT_MAX_LANES` (default 1). A slot file holds the owner's pid, worktree path, port,
  config name and start time.
- **A short guard around every scan.** A `guard.lock` file created with the exclusive `wx` flag
  (atomic on Windows and POSIX) protects "scan slots, remove stale ones, claim a free one". The
  guard is held for milliseconds. A guard older than 10 s is treated as abandoned.
- **Stale recovery.** A slot is stale when its pid is gone (`process.kill(pid, 0)` throws `ESRCH`),
  or when it is older than a maximum age (default 3 h), which also covers Windows reusing a dead
  run's pid.
- **Release.** A `process.on('exit')` handler removes the slot if it still holds our pid. A hard
  kill skips that handler, and stale recovery covers it.
- **Inheritance.** After acquiring, the runner sets `PLAYWRIGHT_LANE_HELD` in its environment.
  Workers, which load the config again, and any child process inherit it and skip the lock.
- **Waiting.** A waiting run polls every 2 s and prints the holder when it starts waiting and every
  30 s after. It gives up after `PLAYWRIGHT_LANE_TIMEOUT_MIN` (default 30) with the holder in the
  error.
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

## Part 2: a port per worktree

The default port comes from a hash of the worktree's absolute path (lower-cased on Windows, with
forward slashes): `base = 3200 + (sha256(path) mod 266) × 3`. The worktree's three servers use
`base` (mock auth), `base + 1` (real-stack integration) and `base + 2` (real auth), which keeps
today's relative layout (3002, 3003, 3004). The range is 3200–3997, which stays clear of 3000/3001
(the dev servers) and 3101 (`pnpm performance:serve`).

`PLAYWRIGHT_WEB_PORT` and `PLAYWRIGHT_INTEGRATION_PORT` still win. In CI the defaults stay 3002,
3003 and 3004.

*Residual risk:* with 266 slots, two of five worktrees share a slot about 4% of the time. The lane
cap of 1 means two colliding runs can't run at once, and `pnpm dev:cleanup` shows which worktree
owns a server on a port.

## Part 3: `pnpm dev:cleanup`

- **Listing.** On Windows, one PowerShell call to `Get-CimInstance Win32_Process` for `node.exe`
  (pid, parent pid, command line, creation date, working set). Elsewhere, `ps`.
- **Scope.** A process is in scope only if its command line, or an ancestor's or descendant's,
  contains the repo root or a sibling worktree path, and it is a `next dev`, `next start`,
  `start-playwright-web.js` or Playwright runner process. Everything else is ignored, never killed.
- **Report.** Pid, kind, worktree, port (parsed from `--port`), age and memory, plus the current lane
  holders.
- **`--kill-orphans`** stops a process tree only if its worktree directory no longer exists, or if it
  is Playwright-owned (started by `start-playwright-web.js` or a Playwright runner), its worktree
  holds no live lane and has no running Playwright runner, and it is older than `--older-than` minutes (default 60). A plain
  `pnpm dev:web` server in a live worktree is never an orphan: a human may be using it.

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
| A crashed run blocks every worktree | Dead-pid and max-age stale recovery; the waiting message names the holder |
| Two runs both see a stale slot and both claim it | Every scan and claim happens under the exclusive `wx` guard |
| A lane is held while a human leaves Playwright UI mode open | Documented; `PLAYWRIGHT_MAX_LANES=0` opts out for one command |
| The derived port changes what docs and memory notes say | Docs updated; the start script prints the port it uses |
| `--kill-orphans` kills a human's server | Only Playwright-owned processes in live worktrees, and only past an age threshold |
| Turbopack renders something differently from webpack | Opt-out env var; CI keeps webpack; the mocked smoke set must pass. (It failed to compile instead, and was reverted.) |
| Measurements are swamped by other worktrees' load | Medians of 3+, load recorded per sample, conclusions stated with their noise |
