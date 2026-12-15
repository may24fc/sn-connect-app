/**
 * Local-only coordination for Playwright runs across git worktrees on one machine.
 *
 * Lane cap: at most PLAYWRIGHT_MAX_LANES (default 1) Playwright runs at once, machine-wide. Lane n
 * is TCP port PLAYWRIGHT_LANE_PORT_BASE + n - 1 (default base 47321). The runner process itself
 * listens on that port for as long as it runs, so the lane is held exactly as long as the run is
 * alive: the OS frees the port when the process exits or is killed, and no other process is
 * involved. There are no lock files, pid checks or age limits to get wrong. A JSON file per lane
 * records who holds it, for the "waiting for ..." message only.
 *
 * Ports: each worktree defaults to its own three server ports, derived from its path. Local runs
 * never reuse a server they didn't start (see assertServerPortFree), so a hash collision fails
 * loudly instead of testing another checkout. PLAYWRIGHT_WEB_PORT / PLAYWRIGHT_INTEGRATION_PORT win.
 *
 * Everything here is skipped in CI, which keeps ports 3002/3003/3004 and no lane.
 */
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CI_PORTS = Object.freeze({ mock: 3002, integration: 3003, real: 3004 });
// 3200-3997: clear of 3000/3001 (dev servers) and 3101 (`pnpm performance:serve`).
const PORT_BASE = 3200;
const PORT_SLOTS = 266;
// Outside this machine's Windows excluded port ranges; override with PLAYWRIGHT_LANE_PORT_BASE.
const DEFAULT_LANE_PORT_BASE = 47321;
// Lane ports may not take a privileged port or one of the dev servers' ports.
const MIN_LANE_PORT = 1024;
const MAX_PORT = 65535;
const DEV_SERVER_PORTS = [3000, 3001];
// `pnpm dev:cleanup` probes this many lanes, whatever the current cap.
const LANE_PROBE_COUNT = 8;
const POLL_MS = 200;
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

function readPositiveInt(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** PLAYWRIGHT_LANE_PORT_BASE as given (validated later), or the default when unset. */
function readPortBase(value) {
  if (value === undefined || value === '') return DEFAULT_LANE_PORT_BASE;
  return Number(value);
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

/**
 * Checks the whole lane range before anything is bound: a base of 0 or below 1024, a range past
 * port 65535, and a range that covers the run's own server port or a dev server port are refused.
 */
function validateLanePorts({ maxLanes, portBase, reservedPorts = [] }) {
  if (!Number.isInteger(maxLanes) || maxLanes < 1) {
    throw new Error(
      `[playwright-lane] PLAYWRIGHT_MAX_LANES must be a whole number (got ${maxLanes}).`
    );
  }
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
  return lanePorts(maxLanes, portBase);
}

/**
 * Tries to take a lane port in this process. Without a host, Node binds synchronously (with a host
 * it resolves the address first, which is asynchronous), so a blocking config load knows at once
 * whether it holds the lane. The bind's error event still arrives later; it is ignored because the
 * result is already known. Returns the server, or null when the port can't be bound.
 */
function bindLanePort(port) {
  const server = net.createServer((socket) => socket.destroy());
  server.on('error', () => {});
  server.listen({ port, exclusive: true });
  if (!server.listening) return null;
  server.unref(); // Holds the port without keeping the process alive.
  return server;
}

/** Which of these ports something is listening on (one short-lived probe process). */
function probeListening(ports) {
  const script = `
const net = require('node:net');
const ports = ${JSON.stringify(ports.map(Number))};
const check = (port, host) => new Promise((resolve) => {
  const socket = net.connect({ port, host });
  socket.setTimeout(1000);
  const done = (value) => { socket.destroy(); resolve(value); };
  socket.once('connect', () => done(true));
  socket.once('error', () => done(false));
  socket.once('timeout', () => done(false));
});
Promise.all(ports.map(async (port) => (await check(port, '127.0.0.1')) || (await check(port, '::1'))))
  .then((open) => process.stdout.write(JSON.stringify(ports.filter((_, i) => open[i]))));`;
  const result = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    windowsHide: true,
  });
  try {
    const open = JSON.parse(result.stdout);
    return Array.isArray(open) ? open : [];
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
  return probeListening(lanePorts(count, portBase)).map((port) => ({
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
 * A lane port that can't be bound is either held (something listens on it) or unusable (reserved
 * or blocked). Adds newly unusable ports to `unusable`, and fails when no port is left.
 */
function markUnusable(ports, listening, unusable, log) {
  for (const port of ports) {
    if (listening.has(port) || unusable.has(port)) continue;
    const freed = bindLanePort(port); // Released between the failed bind and the probe?
    if (freed) {
      freed.close();
      continue;
    }
    unusable.add(port);
    log(`[playwright-lane] Lane port ${port} can't be used (reserved or blocked); skipping it.`);
  }
  if (unusable.size === ports.length) {
    throw new Error(
      `[playwright-lane] No lane port in ${ports[0]}-${ports.at(-1)} can be used. Set PLAYWRIGHT_LANE_PORT_BASE to a free range.`
    );
  }
}

/**
 * Blocks until this process holds a lane, then returns `{ lane, port, release }`. The lane is a port
 * this process listens on, so it is held until `release()` or until this process ends, however it
 * ends. A port that can't be bound and that nothing listens on (reserved, excluded) is skipped with
 * a warning; only when every lane port is unusable does this fail.
 */
function acquireLane({
  maxLanes = 1,
  portBase = DEFAULT_LANE_PORT_BASE,
  reservedPorts = [],
  owner = {},
  lockDir = defaultLockDir(),
  timeoutMs = 30 * 60_000,
  log = () => {},
  probe = probeListening,
}) {
  const ports = validateLanePorts({ maxLanes, portBase, reservedPorts });
  fs.mkdirSync(lockDir, { recursive: true });
  const started = Date.now();
  const unusable = new Set();
  let lastCheck = 0;
  let waited = false;
  for (;;) {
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
      if (waited) {
        log(
          `[playwright-lane] Lane ${lane}/${maxLanes} acquired after ${Math.round((Date.now() - started) / 1000)} s.`
        );
      }
      return { lane, port, release };
    }
    if (!lastCheck || Date.now() - lastCheck >= REPORT_EVERY_MS) {
      lastCheck = Date.now();
      const listening = new Set(probe(ports));
      markUnusable(ports, listening, unusable, log);
      const held = ports
        .filter((port) => listening.has(port))
        .map((port) => ({ lane: port - portBase + 1, port, holder: readAdvisory(lockDir, port) }));
      waited = true;
      log(
        `[playwright-lane] Waiting for one of ${maxLanes - unusable.size} lane(s). Held by: ${describeHolders(held)}`
      );
    }
    if (Date.now() - started >= timeoutMs) {
      throw Object.assign(
        new Error(
          `[playwright-lane] No free lane after ${Math.round(timeoutMs / 60_000)} min. Run \`pnpm dev:cleanup\` to see the holders, raise PLAYWRIGHT_MAX_LANES, or set PLAYWRIGHT_MAX_LANES=0 to skip the cap.`
        ),
        { code: 'LANE_TIMEOUT' }
      );
    }
    sleepSync(POLL_MS);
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
    portBase: readPortBase(env.PLAYWRIGHT_LANE_PORT_BASE),
    reservedPorts: port ? [port] : [],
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
 * PLAYWRIGHT_REUSE_SERVER=1 opts back into reuse for a server you started yourself, unless the
 * caller passes `allowReuse: false` (the real-stack config, which must start its own server so it
 * can pin the Supabase settings).
 */
function assertServerPortFree({
  port,
  envVar,
  env = process.env,
  argv = process.argv,
  isListening = isPortListening,
  allowReuse = true,
}) {
  if (env.CI || env.TEST_WORKER_INDEX !== undefined || env.PLAYWRIGHT_PORT_CHECKED) return;
  if (!argv.includes('test') || argv.includes('--list')) return;
  if (allowReuse && env.PLAYWRIGHT_REUSE_SERVER === '1') return;
  if (isListening(port)) {
    const optIn = allowReuse
      ? ', or set PLAYWRIGHT_REUSE_SERVER=1 to reuse a server you started from this checkout'
      : '. This config always starts its own server, so PLAYWRIGHT_REUSE_SERVER is ignored';
    throw new Error(
      `[playwright-port] Port ${port} is already in use, and local runs don't reuse a server they didn't start (it may belong to another checkout or auth mode). Stop it (\`pnpm dev:cleanup\` shows who owns it) or set ${envVar} to a free port${optIn}.`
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
  validateLanePorts,
  normalizeRoot,
  playwrightPorts,
  reuseExistingServer,
  shouldSkipLane,
  worktreePortBase,
};
