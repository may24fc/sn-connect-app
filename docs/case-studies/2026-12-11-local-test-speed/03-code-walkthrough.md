# 03 — Code walkthrough

> Branch `feat/local-test-speed`. Unpinned excerpts are from the final code (after review round 2).
> Excerpts marked `@ <sha>` show an earlier version.

## Reading order

1. `scripts/playwright/local-lanes.js`: port derivation (§1), the lane (§2, §3), who skips it (§4),
   and the port check (§5).
2. `playwright.config.ts`: where the lane is taken (§5).
3. `scripts/dev/cleanup.mjs`: what counts as an orphan, and why nothing is stopped (§6).
4. `scripts/test/affected-unit.mjs`: the run plan (§7).
5. The tests, in `05-testing.md`.

A local run after the change: config loads → derive this worktree's ports → **bind a lane port, or
wait** → check the server port is free → `webServer` starts `next dev` on the worktree's port →
`globalSetup` → workers (which skip the lane) → the runner exits and the OS frees the lane port.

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
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** First of the worktree's three ports: 3200 + (sha256(path) mod 266) * 3. */
function worktreePortBase(rootDir, platform = process.platform) {
  const digest = crypto.createHash('sha256').update(normalizeRoot(rootDir, platform)).digest();
  return PORT_BASE + (digest.readUInt32BE(0) % PORT_SLOTS) * 3;
}

/** Default ports for this worktree: mock auth, real-stack integration, real auth. */
function playwrightPorts({ rootDir = REPO_ROOT, env = process.env, platform } = {}) {
  if (env.CI) return { ...CI_PORTS };
```

- **Why a hash and not a counter or a registry:** a hash needs no shared state. The same worktree
  gets the same ports every time, even after a reboot, and no file has to be cleaned up.
- **Why `× 3`:** each worktree owns three consecutive ports in the same layout as before (mock,
  integration, real auth), so `3002/3003/3004` becomes `base/base+1/base+2`.
- **Why `normalizeRoot`:** on Windows, `C:\Work` and `c:/work` are the same folder. Without
  lower-casing and slash conversion, a tool that reports the path differently would get a different
  port.
- `CI` short-circuits to the old ports, so GitHub Actions sees no change.

## 2. A lane is a port the runner itself listens on

The lane went through three designs, each one fixing the previous design's flaw that review found:

1. **Lock files** (first version): a guard file made with `open(path, 'wx')` and one JSON file per
   lane, with "is the owner alive, is the file too old" recovery. Round 1 found that every recovery
   step was read-then-delete, so two waiters could both reclaim a lane.
2. **A socket held by a child process** (round 1): the OS frees a socket when its owner dies, so
   nothing needs recovering. A child held it because `listen()` looked asynchronous. Round 2 found
   the new gap: if only the child died, the run carried on without a lane.
3. **A socket held by the runner** (round 2, final):

Source: scripts/playwright/local-lanes.js:130-137
```js
function bindLanePort(port) {
  const server = net.createServer((socket) => socket.destroy());
  server.on('error', () => {});
  server.listen({ port, exclusive: true });
  if (!server.listening) return null;
  server.unref(); // Holds the port without keeping the process alive.
  return server;
}
```

- With a host argument, `listen()` first resolves the address, which is asynchronous. Without one,
  Node binds before `listen()` returns, so `server.listening` is already the answer. That is what
  lets a config file, which Playwright loads synchronously, take the lane in its own process.
- The lane is held exactly as long as the runner lives. Kill it, crash it or let it finish: the OS
  closes the socket. Sockets are not inherited by child processes, so a `next dev` the run started
  can't keep the lane alive after the runner is gone (a test checks both directions).
- `unref()` keeps the socket from holding the process open; `exit` still releases it.
- The trade-off: without a host, the port is bound on all interfaces, not only loopback. Any
  connection is closed at once, and `next dev` already listens on all interfaces, so it adds no new
  kind of exposure. `adr.md` records the decision.

## 3. Waiting, and refusing a bad range

Source: scripts/playwright/local-lanes.js:234-246
```js
    for (const port of ports) {
      const server = bindLanePort(port);
      if (!server) continue;
      const lane = port - portBase + 1;
      const info = { ...owner, pid: process.pid, startedAt: new Date().toISOString() };
      fs.writeFileSync(advisoryPath(lockDir, port), `${JSON.stringify(info, null, 2)}\n`);
      const release = () => {
        if (readAdvisory(lockDir, port)?.pid === process.pid) {
          fs.rmSync(advisoryPath(lockDir, port), { force: true });
        }
        server.close();
      };
      process.once('exit', release);
```

- Every 200 ms the runner tries each lane port; the first bind that succeeds is the lane. The JSON
  file written next to it is **advisory only**: it tells a waiting run whom it waits for. Nothing
  reads it to decide ownership, and `release` deletes it only if it still names this process.
- A port that can't be bound is either held (something listens) or unusable (reserved, blocked).
  Every 30 s a probe tells them apart. Unusable ports are skipped with a warning, and only an
  all-unusable range fails.
- Before any of this, the whole range is validated (round 2):

Source: scripts/playwright/local-lanes.js:107-120
```js
  const last = portBase + maxLanes - 1;
  if (!Number.isInteger(portBase) || portBase < MIN_LANE_PORT || last > MAX_PORT) {
    throw new Error(
      `[playwright-lane] Lane ports ${portBase}-${last} are out of range: PLAYWRIGHT_LANE_PORT_BASE must be a whole number from ${MIN_LANE_PORT} to ${MAX_PORT - maxLanes + 1}.`
    );
  }
  const clash = [...DEV_SERVER_PORTS, ...reservedPorts].find(
    (port) => Number.isInteger(port) && port >= portBase && port <= last
  );
  if (clash !== undefined) {
    throw new Error(
      `[playwright-lane] Lane ports ${portBase}-${last} include port ${clash}, which a server uses. Set PLAYWRIGHT_LANE_PORT_BASE to another range.`
    );
  }
```

A base of 0, a range past 65535, or a range covering the run's own server port or 3000/3001 fails
with a message naming `PLAYWRIGHT_LANE_PORT_BASE`.

## 4. Who skips the lane

Source: scripts/playwright/local-lanes.js:279-283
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

Source: scripts/playwright/local-lanes.js:353-362
```js
  if (env.CI || env.TEST_WORKER_INDEX !== undefined || env.PLAYWRIGHT_PORT_CHECKED) return;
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

## 6. `pnpm dev:cleanup`: list, never stop

The first version killed process trees it judged orphaned. Round 1 narrowed that to single
processes with their own evidence and an identity re-check before each kill. Round 2 removed killing
altogether: a check and a `taskkill` are two steps, a pid can change hands between them, and no
amount of re-checking closes that window. The classification stays, decided only from the process's
own evidence:

Source: scripts/dev/cleanup.mjs:119-133
```js
function decide(row, ageMinutes, context) {
  if (!row.ownWorktree) return { keep: 'not owned: worktree inferred from a parent or child' };
  const ports = [...new Set([parsePort(row.commandLine), ...row.listening].filter(Boolean))];
  if (ports.some((port) => PROTECTED_PORTS.has(port)))
    return { keep: 'dev server port (3000/3001)' };
  if (!context.exists(row.ownWorktree)) return { orphan: 'worktree directory is gone' };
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
  worktree was only inferred from a relative is listed but never flagged.
- **Own port:** the `--port` it was started with, or the port it is listening on (Windows
  `Get-NetTCPConnection`). It must be one of that worktree's derived Playwright ports, so a
  `pnpm dev:web` server on 3001 can't match; 3000 and 3001 are also refused outright.
- An unknown lane holder means no server in a live worktree is flagged: when in doubt, it isn't an
  orphan.

For each likely orphan, the tool prints the command and leaves the decision to a person:

Source: scripts/dev/cleanup.mjs:389-398
```js
  const orphans = rows.filter((row) => row.orphan);
  console.info(`\n${rows.length} process(es), ${totalMb} MB; ${orphans.length} likely orphan(s).`);
  if (orphans.length === 0) return;
  console.info(
    '\nTo stop a likely orphan, first check the pid is still the process listed above (pids are reused), then run:'
  );
  for (const row of orphans) {
    console.info(
      `  ${killCommand(row.pid)}    # ${row.kind}, ${path.basename(row.worktree)}: ${row.orphan}`
    );
```

A unit test reads the script's source and fails if a `process.kill` call or a spawned
`taskkill`/`kill` ever comes back.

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
- Git output is read with `-z` (NUL-separated), so a path with spaces, quotes or non-ASCII characters
  stays one path. A test runs the real collector on a throwaway repository to pin this (round 2).
- Vitest runs through `node vitest.mjs`, not `pnpm exec`, so no shell sits in between. On Windows,
  `spawn(..., { shell: true })` joins arguments with spaces and no quoting.

## What stayed on purpose

- **CI behavior.** Every new behavior checks `process.env.CI`: fixed ports, webpack, no lane, no
  port check, `reuseExistingServer: false`.
- **`workers: 1` and `fullyParallel: false`.** The lane cap works between runs, not inside one.
- **`pnpm supabase:start`.** Unchanged; `supabase:start:lean` is a new script next to it.
