/**
 * Local-only coordination for Playwright runs across git worktrees on one machine.
 *
 * Lane cap: at most PLAYWRIGHT_MAX_LANES (default 1) Playwright runs at once, machine-wide. Lane n
 * is the loopback port PLAYWRIGHT_LANE_PORT_BASE + n - 1 (default base 47321). A run holds a lane
 * while a small holder process (lane-holder.js) listens on that port. The OS frees the port the
 * moment the holder dies, and the holder exits when the runner that spawned it exits or crashes
 * (its stdin pipe closes). There are no lock files, pid checks or age limits to get wrong. A JSON
 * file per lane records who holds it, for the "waiting for ..." message only.
 *
 * Ports: each worktree defaults to its own three server ports, derived from its path. Local runs
 * never reuse a server they didn't start (see assertServerPortFree), so a hash collision fails
 * loudly instead of testing another checkout. PLAYWRIGHT_WEB_PORT / PLAYWRIGHT_INTEGRATION_PORT win.
 *
 * Everything here is skipped in CI, which keeps ports 3002/3003/3004 and no lane.
 */
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HOLDER = path.join(__dirname, 'lane-holder.js');
const CI_PORTS = Object.freeze({ mock: 3002, integration: 3003, real: 3004 });
// 3200-3997: clear of 3000/3001 (dev servers) and 3101 (`pnpm performance:serve`).
const PORT_BASE = 3200;
const PORT_SLOTS = 266;
// Outside this machine's Windows excluded port ranges; override with PLAYWRIGHT_LANE_PORT_BASE.
const DEFAULT_LANE_PORT_BASE = 47321;
// `pnpm dev:cleanup` probes this many lanes, whatever the current cap.
const LANE_PROBE_COUNT = 8;
const POLL_MS = 100;
const HOLDER_START_MS = 15_000;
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

/** The last complete line the holder appended to its status file, or an empty string. */
function latestStatus(statusFile) {
  let text = '';
  try {
    text = fs.readFileSync(statusFile, 'utf8');
  } catch {
    return '';
  }
  const lines = text.split('\n');
  lines.pop(); // An unterminated last line may still be being written.
  return lines.at(-1) ?? '';
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readPositiveInt(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function lanePorts(maxLanes, portBase) {
  return Array.from({ length: maxLanes }, (_, i) => portBase + i);
}

function advisoryPath(lockDir, port) {
  return path.join(lockDir, `lane-${port}.json`);
}

/** Who says they hold a lane. Advisory only: never used to decide whether a lane is free. */
function readAdvisory(lockDir, port) {
  try {
    const info = JSON.parse(fs.readFileSync(advisoryPath(lockDir, port), 'utf8'));
    return info && typeof info === 'object' ? info : null;
  } catch {
    return null;
  }
}

/** Lane ports that something is listening on right now (one short-lived probe process). */
function probeBusyPorts(ports) {
  const result = spawnSync(process.execPath, [HOLDER, '--probe', ...ports.map(String)], {
    encoding: 'utf8',
    windowsHide: true,
  });
  try {
    const busy = JSON.parse(result.stdout);
    return Array.isArray(busy) ? busy : [];
  } catch {
    return [];
  }
}

/** Held lanes with their advisory holder info, for `pnpm dev:cleanup` and waiting messages. */
function listLanes({
  portBase = readPositiveInt(process.env.PLAYWRIGHT_LANE_PORT_BASE, DEFAULT_LANE_PORT_BASE),
  count = LANE_PROBE_COUNT,
  lockDir = defaultLockDir(),
} = {}) {
  return probeBusyPorts(lanePorts(count, portBase)).map((port) => ({
    lane: port - portBase + 1,
    port,
    holder: readAdvisory(lockDir, port),
  }));
}

function describeHolders(lanes, now = Date.now) {
  return lanes
    .map(({ lane, port, holder }) => {
      if (!holder) return `lane ${lane} (port ${port}): holder unknown`;
      const minutes = Math.max(0, Math.round((now() - Date.parse(holder.startedAt)) / 60_000));
      return `lane ${lane}: pid ${holder.pid}, worktree ${path.basename(holder.worktree ?? '?')}, port ${holder.serverPort ?? '?'}, ${holder.config ?? 'playwright'}, ${minutes} min (advisory)`;
    })
    .join('; ');
}

/**
 * Blocks until this process holds a lane, then returns `{ lane, port, release }`. The lane stays
 * held until `release()` or until this process exits, whichever comes first.
 */
function acquireLane({
  maxLanes = 1,
  portBase = DEFAULT_LANE_PORT_BASE,
  owner = {},
  lockDir = defaultLockDir(),
  timeoutMs = 30 * 60_000,
  log = () => {},
}) {
  fs.mkdirSync(lockDir, { recursive: true });
  const ports = lanePorts(maxLanes, portBase);
  const statusFile = path.join(lockDir, `status-${process.pid}-${Date.now()}.txt`);
  const holder = spawn(process.execPath, [HOLDER, statusFile, ...ports.map(String)], {
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  });
  const started = Date.now();
  let lastReport = 0;
  try {
    for (;;) {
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
        process.on('exit', release);
        if (lastReport) {
          log(
            `[playwright-lane] Lane ${lane}/${maxLanes} acquired after ${Math.round((Date.now() - started) / 1000)} s.`
          );
        }
        return { lane, port, release };
      }
      if (status.startsWith('error:')) {
        const [, code, port] = status.split(':');
        throw new Error(
          `[playwright-lane] Lane port ${port} can't be used (${code}). Set PLAYWRIGHT_LANE_PORT_BASE to a free range.`
        );
      }
      // The event loop is blocked here, so `holder.exitCode` never updates: use a startup deadline.
      if (!status && Date.now() - started > HOLDER_START_MS) {
        throw new Error('[playwright-lane] The lane holder did not start.');
      }
      if (status === 'waiting' && (!lastReport || Date.now() - lastReport >= REPORT_EVERY_MS)) {
        lastReport = Date.now();
        const held = ports.map((port) => ({
          lane: port - portBase + 1,
          port,
          holder: readAdvisory(lockDir, port),
        }));
        log(
          `[playwright-lane] Waiting for one of ${maxLanes} lane(s). Held by: ${describeHolders(held)}`
        );
      }
      if (Date.now() - started >= timeoutMs) {
        throw new Error(
          `[playwright-lane] No free lane after ${Math.round(timeoutMs / 60_000)} min. Run \`pnpm dev:cleanup\` to see the holders, raise PLAYWRIGHT_MAX_LANES, or set PLAYWRIGHT_MAX_LANES=0 to skip the cap.`
        );
      }
      sleepSync(POLL_MS);
    }
  } catch (error) {
    holder.kill();
    throw error;
  } finally {
    fs.rmSync(statusFile, { force: true });
  }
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
 * @returns {{ lane: number, port: number, release: () => void } | null} null when the cap does not apply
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
  const held = acquireLane({
    maxLanes,
    portBase: readPositiveInt(env.PLAYWRIGHT_LANE_PORT_BASE, DEFAULT_LANE_PORT_BASE),
    owner: { worktree: REPO_ROOT, serverPort: port, config },
    lockDir,
    timeoutMs: readPositiveInt(env.PLAYWRIGHT_LANE_TIMEOUT_MIN, 30) * 60_000,
    log,
  });
  // Workers and child processes inherit this and skip the lane.
  env.PLAYWRIGHT_LANE_HELD = String(held.port);
  return held;
}

/** True when something accepts TCP connections on localhost:<port> (IPv4 or IPv6). */
function isPortListening(port) {
  const script = `
const net = require('node:net');
const hosts = ['127.0.0.1', '::1'];
let pending = hosts.length;
for (const host of hosts) {
  const socket = net.connect({ port: ${Number(port)}, host });
  socket.setTimeout(1000);
  socket.once('connect', () => process.exit(0));
  const done = () => { socket.destroy(); if (--pending === 0) process.exit(1); };
  socket.once('error', done);
  socket.once('timeout', done);
}`;
  return spawnSync(process.execPath, ['-e', script], { windowsHide: true }).status === 0;
}

/**
 * Local runs never reuse a server they didn't start: a listener on the port could belong to another
 * checkout (a port-hash collision) or another auth mode. Fails with the port and the fix instead.
 * PLAYWRIGHT_REUSE_SERVER=1 opts back into reuse for a server you started yourself.
 */
function assertServerPortFree({
  port,
  envVar,
  env = process.env,
  argv = process.argv,
  isListening = isPortListening,
}) {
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

/** Matches the configs' `reuseExistingServer`: never in CI (unchanged), opt-in locally. */
function reuseExistingServer(env = process.env) {
  return !env.CI && env.PLAYWRIGHT_REUSE_SERVER === '1';
}

module.exports = {
  CI_PORTS,
  DEFAULT_LANE_PORT_BASE,
  REPO_ROOT,
  acquireLane,
  acquirePlaywrightLane,
  assertServerPortFree,
  defaultLockDir,
  isPortListening,
  listLanes,
  normalizeRoot,
  playwrightPorts,
  reuseExistingServer,
  shouldSkipLane,
  worktreePortBase,
};
