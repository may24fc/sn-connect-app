# 03 — Code walkthrough

> Branch `feat/local-test-speed`. Unpinned excerpts are from the final code (after review round 1).
> Excerpts marked `@ <sha>` show an earlier version.

## Reading order

1. `scripts/playwright/local-lanes.js`: port derivation (§1), taking a lane (§3), who skips it (§4),
   and the port check (§5).
2. `scripts/playwright/lane-holder.js`: the process that holds a lane (§2).
3. `playwright.config.ts`: where the lane is taken (§5).
4. `scripts/dev/cleanup.mjs`: what may be stopped, and the kill step (§6).
5. `scripts/test/affected-unit.mjs`: the run plan (§7).
6. The tests, in `05-testing.md`.

A local run after the change: config loads → derive this worktree's ports → **wait for a lane** →
check the server port is free → `webServer` starts `next dev` on the worktree's port →
`globalSetup` → workers (which skip the lane) → exit closes the holder's pipe and frees the lane.

---

## 1. A port per worktree

Before, every worktree's start script defaulted to the same port:

Source: scripts/playwright/start-playwright-web.js:22-25 @ f2e7ec22
```js
const rootDir = process.cwd();
const webDir = path.join(rootDir, 'apps', 'web');
const webPort = process.env.PLAYWRIGHT_WEB_PORT ?? '3002';
// `false` starts a real-auth server (playwright.integration.config.ts, or specs that sign in
```

Now the default comes from a hash of the checkout's path:

Source: scripts/playwright/local-lanes.js:47-58
```js
/** First of the worktree's three ports: 3200 + (sha256(path) mod 266) * 3. */
function worktreePortBase(rootDir, platform = process.platform) {
  const digest = crypto.createHash('sha256').update(normalizeRoot(rootDir, platform)).digest();
  return PORT_BASE + (digest.readUInt32BE(0) % PORT_SLOTS) * 3;
}

/** Default ports for this worktree: mock auth, real-stack integration, real auth. */
function playwrightPorts({ rootDir = REPO_ROOT, env = process.env, platform } = {}) {
  if (env.CI) return { ...CI_PORTS };
  const base = worktreePortBase(rootDir, platform);
  return { mock: base, integration: base + 1, real: base + 2 };
}
```

- **Why a hash and not a counter or a registry:** a hash needs no shared state. The same worktree
  gets the same ports every time, even after a reboot, and no file has to be cleaned up.
- **Why `× 3`:** each worktree owns three consecutive ports in the same layout as before (mock,
  integration, real auth), so `3002/3003/3004` becomes `base/base+1/base+2`.
- **Why `normalizeRoot`:** on Windows, `C:\Work` and `c:/work` are the same folder. Without
  lower-casing and slash conversion, a tool that reports the path differently would get a different
  port.
- `CI` short-circuits to the old ports, so GitHub Actions sees no change.

## 2. A lane is a socket the operating system releases

The first version used lock files: a guard file made with `open(path, 'wx')` and one JSON file per
lane, with "is the owner alive, is the file too old" checks to recover lanes left by crashed runs.
Review round 1 found the flaw: every recovery step was read-then-delete, so two waiters could both
decide a lane was stale, and one could delete the other's fresh claim (`adr.md`, round 1). The
replacement holds each lane as a listening TCP socket on a fixed loopback port:

Source: scripts/playwright/lane-holder.js:48-61
```js
async function hold(statusFile, ports) {
  // The runner holds the other end of stdin; EOF means it is gone, so the lane must be freed.
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
  process.stdin.resume();
  writeStatus(statusFile, 'waiting');
  for (;;) {
    for (const port of ports) {
      try {
        const server = await tryListen(port);
        if (server) {
          writeStatus(statusFile, `acquired:${port}`);
          return; // The open server keeps this process alive until stdin closes.
        }
```

- Only one process can listen on a port, and the kernel decides who, atomically. There is no file to
  read, compare and delete, so there is no race to get wrong.
- When the holder dies, for any reason, the operating system closes its socket. A crashed run frees
  its lane at once, with no age threshold and no pid check (Windows reuses pids).
- The holder is a child process because Playwright loads its config synchronously, and
  `server.listen()` only completes on a later event-loop turn. The config blocks; the child listens.
- `stdin` is the lifeline. The runner holds the other end of the pipe. When the runner exits or is
  killed, the pipe closes, the holder sees EOF and exits, and the port is free.

## 3. The runner side: wait, then record who holds the lane

Source: scripts/playwright/local-lanes.js:161-175
```js
      const status = latestStatus(statusFile);
      if (status.startsWith('acquired:')) {
        const port = Number(status.slice('acquired:'.length));
        const lane = port - portBase + 1;
        // Let this process exit normally; the holder dies with it when the pipe closes.
        holder.unref();
        holder.stdin.unref();
        const info = { ...owner, pid: process.pid, startedAt: new Date().toISOString() };
        fs.writeFileSync(advisoryPath(lockDir, port), `${JSON.stringify(info, null, 2)}\n`);
        const release = () => {
          if (readAdvisory(lockDir, port)?.pid === process.pid) {
            fs.rmSync(advisoryPath(lockDir, port), { force: true });
          }
          holder.kill();
        };
```

- The holder appends status lines (`waiting`, `acquired:<port>`) to a file that the runner polls with
  a real blocking sleep (`Atomics.wait`). Appending, not replacing, matters on Windows: renaming over
  a file another process has open fails with `EPERM`, which crashed the holder in an early test run.
- `unref()` lets the runner exit normally while the holder is still alive; the closing pipe then
  ends the holder.
- The JSON file written next to the lane is **advisory only**: it says who holds the lane so a waiting
  run can print it. Nothing reads it to decide ownership. `release` deletes it only if it still names
  this process.
- Because the runner's event loop is blocked while it polls, `holder.exitCode` never updates. A
  holder that never writes a status line is caught by a 15-second startup deadline instead.

## 4. Who skips the lane

Source: scripts/playwright/local-lanes.js:221-225
```js
function shouldSkipLane(env, argv) {
  if (env.CI || env.PLAYWRIGHT_LANE_HELD || env.TEST_WORKER_INDEX !== undefined) return true;
  if (!argv.includes('test')) return true;
  return argv.includes('--list');
}
```

- `PLAYWRIGHT_LANE_HELD` is set in `process.env` right after a lane is acquired. Playwright forks
  its workers with the parent's environment, and each worker loads the config again. The env var is
  how a worker knows its run already holds a lane. `TEST_WORKER_INDEX` (set by Playwright in
  workers) is a second check.
- `--list` (used by IDE test explorers) and non-`test` commands load the config but start nothing.

## 5. Where the lane is taken, and why a busy port is an error

Source: playwright.config.ts:26-34
```ts
const mockAuth = process.env.PLAYWRIGHT_MOCK_AUTH !== 'false';
const ports = playwrightPorts();
const webPort = Number(process.env.PLAYWRIGHT_WEB_PORT ?? (mockAuth ? ports.mock : ports.real));
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? `http://localhost:${webPort}`;
const isCI = !!process.env.CI;
acquirePlaywrightLane({ config: 'playwright.config.ts', port: webPort });
// A PLAYWRIGHT_BASE_URL server is someone else's by design; otherwise never reuse a stranger's server.
const externalServer = !!process.env.PLAYWRIGHT_BASE_URL;
if (!externalServer) assertServerPortFree({ port: webPort, envVar: 'PLAYWRIGHT_WEB_PORT' });
```

The lane call sits at module top level and blocks. That is unusual for a config file, and it's
deliberate. Playwright 1.60 sets up plugins, and `webServer` is a plugin, before it runs
`globalSetup`. The natural hook would only take the lane after `next dev` had already started
compiling, which is the memory spike the lane exists to prevent.

The port check came from review round 1. Per-worktree ports make a collision unlikely, not
impossible: 266 slots, many worktrees. With `reuseExistingServer: true`, a collision meant this run
silently tested another checkout's code. Now a local run refuses a port that is already in use:

Source: scripts/playwright/local-lanes.js:295-304
```js
  if (!argv.includes('test') || argv.includes('--list')) return;
  if (env.PLAYWRIGHT_REUSE_SERVER === '1') return;
  if (isListening(port)) {
    throw new Error(
      `[playwright-port] Port ${port} is already in use, and local runs don't reuse a server they didn't start (it may belong to another checkout or auth mode). Stop it (\`pnpm dev:cleanup\` shows who owns it), set ${envVar} to a free port, or set PLAYWRIGHT_REUSE_SERVER=1 to reuse a server you started from this checkout.`
    );
  }
  env.PLAYWRIGHT_PORT_CHECKED = String(port);
}

```

`PLAYWRIGHT_REUSE_SERVER=1` opts back in for a server you started yourself. CI never reaches this
code and keeps `reuseExistingServer: false`.

## 6. `pnpm dev:cleanup`: what may be stopped

The first version decided kills from the process tree: a server under a Playwright start script
was "Playwright-owned", and the top orphan of each tree was killed with `taskkill /T`. Review round
1 showed why that is unsafe on Windows: a dead parent's pid can be reused by an unrelated process,
and a process tree is a snapshot that can be stale by the time of the kill. The rule now uses only
the process's own evidence:

Source: scripts/dev/cleanup.mjs:120-134
```js
function decide(row, ageMinutes, context) {
  if (!row.ownWorktree) return { keep: 'not owned: worktree inferred from a parent or child' };
  const ports = [...new Set([parsePort(row.commandLine), ...row.listening].filter(Boolean))];
  if (ports.some((port) => PROTECTED_PORTS.has(port)))
    return { keep: 'dev server port (3000/3001)' };
  if (!context.exists(row.ownWorktree)) return { stop: 'worktree directory is gone' };
  if (!SERVER_KINDS.has(row.kind)) return { keep: 'not a server' };
  const derived = new Set(context.worktreePorts(row.ownWorktree));
  const playwrightPort = ports.find((port) => derived.has(port));
  if (!playwrightPort) return { keep: 'not a Playwright port of its worktree' };
  if (context.unknownLane) return { keep: 'a lane is held by an unknown run' };
  if (context.laneWorktrees.has(row.ownWorktree)) return { keep: 'its worktree holds a lane' };
  if (context.runnerWorktrees.has(row.ownWorktree)) {
    return { keep: 'a Playwright runner is running there' };
  }
```

- **Own command line:** `ownWorktree` comes from the process's own command line. A wrapper whose
  worktree was only inferred from a relative is shown but never stopped.
- **Own port:** the `--port` it was started with, or the port it is listening on (Windows
  `Get-NetTCPConnection`). It must be one of that worktree's derived Playwright ports, so a
  `pnpm dev:web` server on 3001 can't match; 3000 and 3001 are also refused outright, even in a
  deleted worktree.
- An unknown lane holder blocks every kill in a live worktree: when in doubt, leave it running.

Ancestry is still used, but only to label rows in the listing, and every link must go to a parent
that was created no later than its child:

Source: scripts/dev/cleanup.mjs:154-163
```js
  const verifiedParent = (row) => {
    let child = byPid.get(row.pid) ?? row;
    for (let depth = 0; depth < 5; depth += 1) {
      const parent = byPid.get(child.ppid);
      if (!parent || parent.pid === child.pid || !startedNoLater(parent, child)) return null;
      if (rows.has(parent.pid)) return rows.get(parent.pid);
      child = parent;
    }
    return null;
  };
```

The kill step looks each target up again and compares its command line and creation time with the
snapshot. A pid that changed hands in between is skipped, and only that one pid is killed:

Source: scripts/dev/cleanup.mjs:240-248
```js
export function sameProcess(snapshot, current) {
  return (
    !!current &&
    current.commandLine === snapshot.commandLine &&
    current.startedAt != null &&
    current.startedAt === snapshot.startedAt
  );
}

```

## 7. `pnpm test:affected`: the plan

`vitest related` follows imports. Review round 1 found tests it can't see: a test that reads every
migration from disk, and tests that run a script as a subprocess. A migration-only change ran
nothing. The plan now adds those tests explicitly:

Source: scripts/test/affected-unit.mjs:42-53
```js
export const FILE_READING_TESTS = [
  { reads: /^supabase\/migrations\//, test: 'tests/migrations/privileged-policy-parity.test.ts' },
  { reads: /^scripts\/ui\//, test: 'tests/scripts/ui-guard.test.ts' },
  { reads: /^apps\/web\/src\/.*\.tsx$/, test: 'tests/components/uhp-modern-selects.test.ts' },
  { reads: /^apps\/web\/src\//, test: 'tests/lib/optimistic-mutation-contract.test.ts' },
  {
    reads:
      /^(apps\/(?!www\/)|packages\/|scripts\/|supabase\/functions\/|n8n\/|\.github\/workflows\/)/,
    test: 'tests/lib/ai-model-ids.test.ts',
  },
  { reads: /^scripts\/playwright\//, test: 'tests/scripts/local-test-speed/local-lanes.test.ts' },
];
```

Source: scripts/test/affected-unit.mjs:64-72
```js
export function fileReadingTests(files, testSources = new Map()) {
  const tests = new Set();
  for (const file of files) {
    for (const { reads, test } of FILE_READING_TESTS) if (reads.test(file)) tests.add(test);
    if (isSuiteTest(file)) continue;
    for (const [test, source] of testSources) if (source.includes(file)) tests.add(test);
  }
  return [...tests];
}
```

- The map covers what tests read today; the text scan catches a test that names a changed file's
  repo path (for example a fixture or a script run with `spawnSync`). `vitest related` runs a test
  file passed to it directly, so the extra tests go into the same command.
- Full-run triggers still come first: Vitest config, setup, a `package.json`, the lockfile or a
  `tsconfig` can affect every test without being imported by any of them.
- Git output is read with `-z` (NUL-separated), so a path with spaces or quotes stays one path.
- Vitest runs through `node vitest.mjs`, not `pnpm exec`, so no shell sits in between. On Windows,
  `spawn(..., { shell: true })` joins arguments with spaces and no quoting.

## What stayed on purpose

- **CI behavior.** Every new behavior checks `process.env.CI`: fixed ports, webpack, no lane, no
  port check, `reuseExistingServer: false`.
- **`workers: 1` and `fullyParallel: false`.** The lane cap works between runs, not inside one.
- **`pnpm supabase:start`.** Unchanged; `supabase:start:lean` is a new script next to it.
