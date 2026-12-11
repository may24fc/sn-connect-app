# 03 — Code walkthrough

> Branch `feat/local-test-speed`. Unpinned excerpts are from the final code. Excerpts marked
> `@ f2e7ec22` show `main` before the change.

## Reading order

1. `scripts/playwright/local-lanes.js`: port derivation (§1), the guard (§2), the lane claim and
   stale recovery (§3), and who skips the lock (§4).
2. `playwright.config.ts`: where the lane is taken (§5).
3. `scripts/dev/cleanup.mjs`: the orphan rule and kill roots (§6).
4. `scripts/test/affected-unit.mjs`: the run plan (§7).
5. The tests, in `05-testing.md`.

A local run after the change: config loads → derive this worktree's ports → **wait for a lane** →
`webServer` starts `next dev` on the worktree's port → `globalSetup` → workers (which skip the lock) →
exit releases the lane.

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

Source: scripts/playwright/local-lanes.js:39-50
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

## 2. The guard: one process at a time scans the lanes

Source: scripts/playwright/local-lanes.js:74-87
```js
    try {
      fd = fs.openSync(guardPath, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (now() - fs.statSync(guardPath).mtimeMs > GUARD_STALE_MS)
          fs.rmSync(guardPath, { force: true });
      } catch {
        // Removed by its owner between the open and the stat.
      }
      if (now() > deadline) throw new Error(`[playwright-lane] guard ${guardPath} stayed locked`);
      sleepSync(25);
      continue;
    }
```

- `fs.openSync(path, 'wx')` fails with `EEXIST` if the file exists. Create-if-absent is a single
  atomic filesystem operation on both NTFS and POSIX filesystems, and it's the only primitive this
  design relies on.
- The guard is held for milliseconds (one directory scan). A guard older than 10 s can only belong
  to a process that died mid-scan, so it is removed.
- `sleepSync` is `Atomics.wait` on a throwaway `SharedArrayBuffer`. It is a real sleep that blocks
  without spinning the CPU, which matters because the config module has to block (§5).

## 3. Claiming a lane, and recovering stale ones

Source: scripts/playwright/local-lanes.js:107-113
```js
function isStale(lane, { isAlive, now, maxAgeMs }) {
  if (!lane) return true;
  if (!isAlive(lane.pid)) return true;
  const started = Date.parse(lane.startedAt);
  // Also covers Windows handing a dead run's pid to an unrelated process.
  return !Number.isFinite(started) || now() - started > maxAgeMs;
}
```

A lane is stale when its owner is gone or when it is too old. The age check exists because Windows
reuses pids: a lane left by a run that was hard-killed could otherwise look alive forever if an
unrelated process later got the same pid.

Source: scripts/playwright/local-lanes.js:134-146
```js
        if (fs.existsSync(lanePath)) {
          const lane = readLane(lanePath);
          if (!isStale(lane, { isAlive, now, maxAgeMs })) {
            holders.push({ lane: n, ...lane });
            continue;
          }
          fs.rmSync(lanePath, { force: true });
          recovered.push({ lane: n, ...(lane ?? {}) });
        }
        const record = { ...owner, startedAt: new Date(now()).toISOString() };
        fs.writeFileSync(lanePath, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
        return { acquired: true, lane: n, lanePath, recovered };
      }
```

- Everything in this loop runs inside `withGuard`, so "see a stale lane, delete it, write ours" can't
  interleave with another process doing the same. Without the guard, two waiters could both delete
  the stale file, and the second delete could remove the first waiter's fresh lane.
- `recovered` goes back to the caller, which logs it. A silent recovery would hide crashed runs.
- Release (`releaseLane`) only deletes the file if it still holds our pid, for the same reason: a
  lane recovered by someone else is no longer ours to delete.

## 4. Who skips the lock

Source: scripts/playwright/local-lanes.js:181-185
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

## 5. Where the lane is taken

Source: playwright.config.ts:21-26
```ts
const mockAuth = process.env.PLAYWRIGHT_MOCK_AUTH !== 'false';
const ports = playwrightPorts();
const webPort = Number(process.env.PLAYWRIGHT_WEB_PORT ?? (mockAuth ? ports.mock : ports.real));
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? `http://localhost:${webPort}`;
const isCI = !!process.env.CI;
acquirePlaywrightLane({ config: 'playwright.config.ts', port: webPort });
```

The call sits at module top level and blocks. That is unusual for a config file, and it's
deliberate. Playwright 1.60 sets up plugins, and `webServer` is a plugin, before it runs
`globalSetup`. The natural hook would only take the lane after `next dev` had already started
compiling, which is the memory spike the lane exists to prevent. The same call is in the
integration, tickets and tour configs.

## 6. `pnpm dev:cleanup`: what counts as an orphan

Source: scripts/dev/cleanup.mjs:167-173
```js
  const result = [];
  for (const row of rows.values()) {
    if (!row.worktree) continue; // Not provably ours: never listed, never killed.
    const ageMinutes = row.startedAt ? Math.max(0, (now - row.startedAt) / 60_000) : 0;
    const playwrightOwned =
      PLAYWRIGHT_KINDS.has(row.kind) ||
      ancestors(row.pid).some((pid) => PLAYWRIGHT_KINDS.has(rows.get(pid)?.kind));
```

Source: scripts/dev/cleanup.mjs:174-186
```js
    let orphan = null;
    if (!exists(row.worktree)) {
      orphan = 'worktree directory is gone';
    } else if (
      SERVER_KINDS.has(row.kind) &&
      playwrightOwned &&
      !laneWorktrees.has(row.worktree) &&
      !runnerWorktrees.has(row.worktree) &&
      ageMinutes > olderThanMinutes
    ) {
      orphan = `Playwright server with no lane or runner, older than ${olderThanMinutes} min`;
    }
    result.push({ ...row, ancestorPids: ancestors(row.pid), ageMinutes, playwrightOwned, orphan });
```

- `if (!row.worktree) continue` is the safety boundary. A process that can't be traced to the main
  checkout or a worktree is never listed, so it can never be killed.
- A gone worktree makes anything an orphan: nobody can be using a server whose code was deleted.
- In a live worktree, only **Playwright-owned servers** can be orphans, and only when the worktree
  has no lane, no running Playwright runner, and the server is past the age threshold. A human's
  `pnpm dev:web` matches none of these, so it's never killed.

The start script's own command line, `node scripts/playwright/start-playwright-web.js`, contains no
path. Its worktree comes from its `next dev` grandchild, which is propagated up the process tree
earlier in the same function. Kill roots then pick the top orphan of each tree:

Source: scripts/dev/cleanup.mjs:191-198
```js
/**
 * Orphans with no orphan above them (shells such as cmd.exe can sit in between): killing these
 * trees covers every orphan.
 */
export function killRoots(rows) {
  const orphanPids = new Set(rows.filter((r) => r.orphan).map((r) => r.pid));
  return rows.filter((r) => r.orphan && !r.ancestorPids.some((pid) => orphanPids.has(pid)));
}
```

The first version compared only the direct parent. That missed the `pnpm` wrapper, whose parent is
a `cmd.exe` shell (Node's `shell: true` on Windows). The unit test caught it (see `adr.md`).

## 7. `pnpm test:affected`: the plan

Source: scripts/test/affected-unit.mjs:37-49
```js
export function planAffectedRun(changedFiles, exists = (file) => fs.existsSync(file)) {
  const files = [...new Set(changedFiles.map((f) => f.trim().replace(/\\/g, '/')).filter(Boolean))];
  const trigger = files.find((file) => FULL_RUN_TRIGGERS.some((pattern) => pattern.test(file)));
  if (trigger) return { mode: 'full', files: [], reason: `${trigger} changed` };
  const related = files.filter(
    (file) =>
      SOURCE_FILE.test(file) && !OUTSIDE_SUITE.some((pattern) => pattern.test(file)) && exists(file)
  );
  if (related.length === 0) {
    return { mode: 'none', files: [], reason: 'no unit-test-relevant files changed' };
  }
  return { mode: 'related', files: related, reason: `${related.length} changed source file(s)` };
}
```

- Full-run triggers come first. A change to Vitest config, setup, a `package.json`, the lockfile or a
  `tsconfig` can affect every test without being imported by any of them, so `vitest related` would
  miss it.
- Deleted files are filtered out because `vitest related` needs paths that exist.
- The script runs Vitest through `node vitest.mjs` instead of `pnpm exec`, so no shell sits in
  between. On Windows, `spawn(..., { shell: true })` joins arguments with spaces and no quoting.

## What stayed on purpose

- **CI behavior.** Every new behavior checks `process.env.CI`: fixed ports, webpack, no lane.
- **`workers: 1` and `fullyParallel: false`.** The lane cap works between runs, not inside one.
- **`reuseExistingServer: !isCI`.** With per-worktree ports, reuse is safe again: the server on your
  port is your own.
- **`pnpm supabase:start`.** Unchanged; `supabase:start:lean` is a new script next to it.
