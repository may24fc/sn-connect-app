# 01 · The problem: parallel worktrees starve one laptop, and timeouts look like bugs

> Local developer tooling, not product code. Written during planning, before any code changed.
> Line references are at `main` commit `f2e7ec22`.

## Why this matters now

Feature work in this repo runs as a team of agents. Each feature gets its own git worktree, and
several worktrees run at the same time on one Windows laptop. Every agent validates its own change,
and for UI work that means a Playwright run. A Playwright run here is not just a browser: it starts
a full `next dev` server for the Control Hub app, which compiles each route the first time it is
visited.

On the day this study started, the machine looked like this:

| Measure | Value |
| --- | --- |
| Physical memory | 15.7 GB, 12 cores |
| Free memory | 0.2–0.4 GB |
| `node` processes | 37–38, using about 3.8–4.1 GB of working set |
| Local Supabase (Docker) | 11 containers, about 1.45 GB together |
| Concurrent Playwright runs | 3, from three different worktrees |
| Largest `next dev` servers | about 1,030 MB, 730 MB and 320 MB |

Two things went wrong that day:

- **Specs timed out because of memory pressure.** A spec that waits 120 s for a cold route
  compile fails when three compilers share the CPU and the machine is paging. The failure looks
  exactly like a real regression, so an agent either chases a bug that doesn't exist or retries
  until the timeout passes by luck.
- **Agent calls timed out.** The agent orchestrator gave up on agents whose test commands ran
  for many minutes.

The cost is not just wall time. A timeout that looks like a failure makes the test evidence
unreliable, and test evidence is what every review step in the pipeline trusts.

## How a local Playwright run works today

Every Playwright config in the repo is serial within one run:

- `playwright.config.ts:25-26` and `playwright.integration.config.ts:17-18` set
  `fullyParallel: false` and `workers: 1`.
- Tests wait up to 120 s each (`playwright.config.ts:28`) and the web server gets 180 s to come up
  (`:49`), because cold `next dev` compiles are slow.

The web server comes from `scripts/playwright/start-playwright-web.js`, which runs
`next dev --port <port>` with its own dist dir per auth mode. The port is fixed by default:

Source: scripts/playwright/start-playwright-web.js:22-25 @ f2e7ec22
```js
const rootDir = process.cwd();
const webDir = path.join(rootDir, 'apps', 'web');
const webPort = process.env.PLAYWRIGHT_WEB_PORT ?? '3002';
// `false` starts a real-auth server (playwright.integration.config.ts, or specs that sign in
```

The config matches it (`playwright.config.ts:16`, 3002 for mock auth and 3004 for real auth;
`playwright.integration.config.ts:10`, 3003), and both configs set `reuseExistingServer: !isCI`
(`playwright.config.ts:48`, `playwright.integration.config.ts:42`).

## The gaps

### Gap 1: nothing limits how many runs share the machine

Within a run, Playwright is careful: one worker, one server. Across worktrees, nothing coordinates.
Three agents that start UI checks at the same time get three `next dev` compilers, three Chromium
instances and three test runners on a machine that already has under 0.5 GB free. Each run is
slower than it would be alone, and each is more likely to hit its timeouts. Running them one at a
time would finish the same three runs sooner and without false failures, but no agent can see what
the others are doing.

### Gap 2: a shared default port silently tests someone else's code

`reuseExistingServer` is a convenience: if something already answers on the port, Playwright uses it
instead of starting a server. With one default port for every worktree, "something" can be another
worktree's server. The run then passes or fails against a different branch's code, and nothing in
the output says so. On the day of this study, one worktree's server held 3002 while two others had
set `PLAYWRIGHT_WEB_PORT` by hand (to 3057 and 3012) to avoid exactly this. An agent memory note
already records the collision as a known trap. A rule that each agent must remember is a weak
guard.

### Gap 3: finished runs leave servers behind

A Playwright run that is killed (for example, when the orchestrator times out an agent) can leave
its `next dev` server and the `pnpm` wrapper processes running. A worktree that has been archived
can leave processes whose directory no longer exists. They hold hundreds of megabytes each, and the
only way to find them is to read raw process command lines.

### Gap 4: the local Supabase stack runs services the tests never use

`pnpm supabase:start` excludes only `vector` (`package.json:49`). The stack also runs Studio (the
web UI), its metadata API, the image-transformation proxy and the analytics/log service. Together
those used about 580 MB on the day of this study, and no test talks to them.

### Gap 5: route compilation is the slow part of every run

`next dev` compiles each route on first visit with webpack. A cold run of a single small spec
spends most of its time compiling. Next.js 15.5 ships Turbopack for `next dev`, but the Playwright
server doesn't use it.

### Gap 6: unit tests are all-or-nothing

`pnpm test` runs the whole Vitest suite. `pnpm e2e:affected` already lists the specs for a change set
(`package.json:38`), but there's no equivalent for unit tests, so a one-file change either runs every
unit test or relies on the agent picking the right file by hand.

## What "done" looks like (acceptance criteria)

1. At most `PLAYWRIGHT_MAX_LANES` (default 1) local Playwright runs execute at once across all
   worktrees. Others wait, and say who holds the lane. A crashed run never blocks the queue for good.
2. Every Playwright entry point (`pnpm test:e2e*`, `npx playwright test`) respects the cap. It works
   on Windows.
3. Each worktree defaults to its own port, derived from its path. `PLAYWRIGHT_WEB_PORT` still wins.
4. `pnpm dev:cleanup` lists dev and test servers by worktree, port, age and memory, and only kills
   orphans when asked. It never touches a process outside the repo and its worktrees.
5. A lean Supabase start exists for tests, and the full start is unchanged.
6. `pnpm test:affected` runs only the unit tests related to the change set, with a safe fallback.
7. Every change that stays is backed by before/after numbers under similar machine load. Anything
   that doesn't help is reverted and recorded.
8. GitHub Actions behaves exactly as before.

## Constraints

- **Stack:** Next.js 15.5.7, Playwright 1.60, Vitest 2.1, Supabase CLI 1.226, Node 20+, pnpm 9,
  Windows 11 with PowerShell 5.1 as the main developer machine.
- **No new heavy dependencies.** Locks and process listing use Node built-ins and PowerShell
  `Get-CimInstance`.
- **CI must not change.** Everything new is gated on `!process.env.CI`.
- **Shared resources:** the local Supabase stack is shared by every worktree. It must not be
  restarted while other agents are using it.
- **Noise:** the machine stays busy with other worktrees during measurement, so every number is a
  median of at least three runs, recorded with the machine load at the time.

## Assumptions and open questions

- **Is serialising faster overall, or only safer?** Three runs in a queue might take longer end to
  end than three runs together, if the machine had memory to spare. On a machine that pages, the
  queue should win, but this needs measuring, not assuming.
- **Does Turbopack work with this app and the per-run dist dir?** `apps/web/next.config.ts` has no
  `webpack()` hook, which is the usual blocker, but `distDir` comes from an env var.
- **Which Supabase services do the real-stack specs touch indirectly?** The app subscribes to
  Realtime channels on several screens, so excluding Realtime could turn into console errors that
  the spec fixture's page guard treats as failures.
- **Can the lean stack be verified today?** Only if no other worktree is using the shared stack
  when it would restart.
