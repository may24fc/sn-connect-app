/**
 * Local-only coordination for Playwright runs across git worktrees on one machine.
 *
 * Lane cap: at most PLAYWRIGHT_MAX_LANES (default 1) Playwright runs at once, machine-wide.
 * Each lane is a file `<os tmpdir>/sn-connect-playwright-lanes/lane-<n>.json` holding the owner's
 * pid, worktree, port, config and start time. Every scan-and-claim happens under a short exclusive
 * guard file (`wx` create is atomic on Windows and POSIX). A lane whose pid is gone, or that is
 * older than PLAYWRIGHT_LANE_MAX_AGE_MIN (default 180), is stale and reclaimed.
 *
 * Ports: each worktree defaults to its own three ports, derived from its path, so a run never
 * silently reuses another worktree's server. PLAYWRIGHT_WEB_PORT / PLAYWRIGHT_INTEGRATION_PORT win.
 *
 * Both are skipped in CI, which keeps ports 3002/3003/3004 and no lock.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CI_PORTS = Object.freeze({ mock: 3002, integration: 3003, real: 3004 });
// 3200-3997: clear of 3000/3001 (dev servers) and 3101 (`pnpm performance:serve`).
const PORT_BASE = 3200;
const PORT_SLOTS = 266;
const GUARD_STALE_MS = 10_000;
const POLL_MS = 2_000;
const REPORT_EVERY_MS = 30_000;

function defaultLockDir() {
  return path.join(os.tmpdir(), 'sn-connect-playwright-lanes');
}

/** Normalises a worktree path so the same checkout always hashes the same way. */
function normalizeRoot(rootDir, platform = process.platform) {
  const resolved = path.resolve(rootDir).replace(/\\/g, '/');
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
  const base = worktreePortBase(rootDir, platform);
  return { mock: base, integration: base + 1, real: base + 2 };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error.code === 'EPERM';
  }
}

/** Runs `fn` while holding the exclusive guard file; waits briefly if another process holds it. */
function withGuard(lockDir, fn, now = Date.now) {
  fs.mkdirSync(lockDir, { recursive: true });
  const guardPath = path.join(lockDir, 'guard.lock');
  const deadline = now() + 5 * GUARD_STALE_MS;
  for (;;) {
    let fd;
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
    try {
      fs.writeSync(fd, String(process.pid));
      return fn();
    } finally {
      fs.closeSync(fd);
      fs.rmSync(guardPath, { force: true });
    }
  }
}

function readLane(filePath) {
  try {
    const lane = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return lane && typeof lane === 'object' ? lane : null;
  } catch {
    return null;
  }
}

function isStale(lane, { isAlive, now, maxAgeMs }) {
  if (!lane) return true;
  if (!isAlive(lane.pid)) return true;
  const started = Date.parse(lane.startedAt);
  // Also covers Windows handing a dead run's pid to an unrelated process.
  return !Number.isFinite(started) || now() - started > maxAgeMs;
}

/**
 * One attempt to claim a lane. Returns `{ acquired: true, lanePath, recovered }` or
 * `{ acquired: false, holders, recovered }`, where `recovered` lists stale lanes that were removed.
 */
function tryAcquireLane({
  owner,
  maxLanes = 1,
  lockDir = defaultLockDir(),
  isAlive = isPidAlive,
  now = Date.now,
  maxAgeMs = 180 * 60_000,
}) {
  return withGuard(
    lockDir,
    () => {
      const holders = [];
      const recovered = [];
      for (let n = 1; n <= maxLanes; n += 1) {
        const lanePath = path.join(lockDir, `lane-${n}.json`);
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
      return { acquired: false, holders, recovered };
    },
    now
  );
}

/** Removes the lane only if it still belongs to `pid` (a recovered lane may have a new owner). */
function releaseLane(lanePath, pid = process.pid) {
  const lane = readLane(lanePath);
  if (lane && lane.pid === pid) fs.rmSync(lanePath, { force: true });
}

/** Live lanes, for `pnpm dev:cleanup` and waiting messages. */
function listLanes({ lockDir = defaultLockDir(), isAlive = isPidAlive } = {}) {
  if (!fs.existsSync(lockDir)) return [];
  return fs
    .readdirSync(lockDir)
    .filter((name) => /^lane-\d+\.json$/.test(name))
    .map((name) => readLane(path.join(lockDir, name)))
    .filter((lane) => lane && isAlive(lane.pid));
}

function describeHolder(holder, now = Date.now) {
  const minutes = Math.max(0, Math.round((now() - Date.parse(holder.startedAt)) / 60_000));
  return `lane ${holder.lane}: pid ${holder.pid}, worktree ${path.basename(holder.worktree ?? '?')}, port ${holder.port ?? '?'}, ${holder.config ?? 'playwright'}, ${minutes} min`;
}

function readPositiveInt(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Commands that load the config but run no tests (and the workers of a run already holding a lane). */
function shouldSkipLane(env, argv) {
  if (env.CI || env.PLAYWRIGHT_LANE_HELD || env.TEST_WORKER_INDEX !== undefined) return true;
  if (!argv.includes('test')) return true;
  return argv.includes('--list');
}

/**
 * Blocks until this run holds a lane. Call at the top of a Playwright config: the runner starts the
 * `webServer` before `globalSetup`, so a later hook would only gate the run after the server started.
 *
 * @param {{
 *   config?: string,
 *   port?: number,
 *   env?: Record<string, string | undefined>,
 *   argv?: Array<string>,
 *   log?: (message: string) => void,
 *   lockDir?: string,
 * }} [options]
 * @returns {string | null} the lane file, or null when the cap does not apply
 */
function acquirePlaywrightLane({
  config,
  port,
  env = process.env,
  argv = process.argv,
  log = (message) => console.warn(message),
  lockDir = defaultLockDir(),
} = {}) {
  if (shouldSkipLane(env, argv)) return null;
  const maxLanes = readPositiveInt(env.PLAYWRIGHT_MAX_LANES, 1);
  if (maxLanes === 0) return null;
  const timeoutMs = readPositiveInt(env.PLAYWRIGHT_LANE_TIMEOUT_MIN, 30) * 60_000;
  const maxAgeMs = readPositiveInt(env.PLAYWRIGHT_LANE_MAX_AGE_MIN, 180) * 60_000;
  const owner = { pid: process.pid, worktree: REPO_ROOT, port, config };
  const started = Date.now();
  let lastReport = 0;
  for (;;) {
    const result = tryAcquireLane({ owner, maxLanes, lockDir, maxAgeMs });
    for (const lane of result.recovered) {
      log(`[playwright-lane] Recovered stale lane ${lane.lane} (pid ${lane.pid ?? '?'} is gone).`);
    }
    if (result.acquired) {
      env.PLAYWRIGHT_LANE_HELD = result.lanePath;
      process.on('exit', () => releaseLane(result.lanePath));
      if (lastReport)
        log(
          `[playwright-lane] Lane ${result.lane}/${maxLanes} acquired after ${Math.round((Date.now() - started) / 1000)} s.`
        );
      return result.lanePath;
    }
    const holders = result.holders.map((holder) => describeHolder(holder)).join('; ');
    if (!lastReport || Date.now() - lastReport >= REPORT_EVERY_MS) {
      lastReport = Date.now();
      log(`[playwright-lane] Waiting for one of ${maxLanes} lane(s). Held by: ${holders}`);
    }
    const waited = Date.now() - started;
    if (waited >= timeoutMs) {
      const advice =
        'Run `pnpm dev:cleanup`, raise PLAYWRIGHT_MAX_LANES, or set PLAYWRIGHT_MAX_LANES=0 to skip the cap.';
      throw new Error(
        `[playwright-lane] No free lane after ${Math.round(waited / 60_000)} min. Held by: ${holders}. ${advice}`
      );
    }
    sleepSync(POLL_MS);
  }
}

module.exports = {
  CI_PORTS,
  REPO_ROOT,
  acquirePlaywrightLane,
  defaultLockDir,
  isPidAlive,
  listLanes,
  normalizeRoot,
  playwrightPorts,
  releaseLane,
  shouldSkipLane,
  tryAcquireLane,
  worktreePortBase,
};
