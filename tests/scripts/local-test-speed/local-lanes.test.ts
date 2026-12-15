// @vitest-environment node
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import lanes from '../../../scripts/playwright/local-lanes.js';

const CLIENT = path.join(__dirname, 'fixtures', 'lane-client.cjs');
let lockDir: string;
let portBase: number;
const children: Array<ChildProcess> = [];
const extraPids: Array<number> = [];

/** Binds synchronously (no host), as the lane code does; null when the port is taken. */
function bindNow(port: number) {
  const server = net.createServer();
  server.on('error', () => {});
  server.listen({ port, exclusive: true });
  return server.listening ? server : null;
}

/**
 * A base with `count` consecutive free ports: ask the OS for a free port, then check the ones after
 * it, and retry on any collision, so parallel suites and other software can't make the tests flaky.
 */
function freePortBase(count = 2) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = bindNow(0);
    const address = probe?.address();
    probe?.close();
    if (!address || typeof address === 'string') continue;
    const base = address.port;
    if (base < 1024 || base + count - 1 > 65535) continue;
    const servers = Array.from({ length: count }, (_, i) => bindNow(base + i));
    for (const server of servers) server?.close();
    if (servers.every(Boolean)) return base;
  }
  throw new Error('no free port range found');
}

beforeEach(() => {
  lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-test-'));
  portBase = freePortBase(2);
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const pid of extraPids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
  fs.rmSync(lockDir, { recursive: true, force: true });
});

function startClient(mode: string, name: string, arg = '') {
  const files = {
    ready: path.join(lockDir, `${name}.ready`),
    result: path.join(lockDir, `${name}.result`),
  };
  const goFile = path.join(lockDir, 'go');
  const child = spawn(
    process.execPath,
    [CLIENT, mode, files.ready, goFile, files.result, String(portBase), lockDir, arg],
    { stdio: 'ignore' }
  );
  children.push(child);
  return { child, ...files };
}

async function waitFor<T>(read: () => T | null, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const readResult = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);

/** Readiness barrier: wait until every client is loaded and spinning, then release them together. */
async function releaseTogether(clients: Array<{ ready: string }>) {
  await Promise.all(clients.map(({ ready }) => waitFor(() => readResult(ready))));
  fs.writeFileSync(path.join(lockDir, 'go'), '');
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('worktree port derivation', () => {
  it('is deterministic and inside 3200-3997, three ports per worktree', () => {
    const base = lanes.worktreePortBase('/repo/worktrees/feature-a', 'linux');
    expect(lanes.worktreePortBase('/repo/worktrees/feature-a', 'linux')).toBe(base);
    expect(base).toBeGreaterThanOrEqual(3200);
    expect(base + 2).toBeLessThanOrEqual(3997);
    expect((base - 3200) % 3).toBe(0);
    expect(
      lanes.playwrightPorts({ rootDir: '/repo/worktrees/feature-a', env: {}, platform: 'linux' })
    ).toEqual({ mock: base, integration: base + 1, real: base + 2 });
  });

  it('gives different worktrees different ports', () => {
    const a = lanes.worktreePortBase('/repo/worktrees/feature-a', 'linux');
    const b = lanes.worktreePortBase('/repo/worktrees/feature-b', 'linux');
    expect(a).not.toBe(b);
  });

  it('ignores drive-letter case and slash style on Windows', () => {
    expect(lanes.worktreePortBase('C:\\Work\\Repo', 'win32')).toBe(
      lanes.worktreePortBase('c:/work/repo', 'win32')
    );
  });

  it('keeps the fixed ports in CI', () => {
    expect(lanes.playwrightPorts({ rootDir: '/anything', env: { CI: 'true' } })).toEqual({
      mock: 3002,
      integration: 3003,
      real: 3004,
    });
  });
});

describe('lane lock (real processes, real sockets)', () => {
  it('lets exactly one of several simultaneous runs in, with no startup errors', async () => {
    const clients = [1, 2, 3, 4].map((n) => startClient('contend', `c${n}`, '4000'));
    await releaseTogether(clients);
    const outcomes = await Promise.all(
      clients.map(({ result }) => waitFor(() => readResult(result)))
    );
    expect(outcomes.filter((o) => o.startsWith('error:'))).toEqual([]);
    expect(outcomes.filter((o) => o === 'acquired')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'busy')).toHaveLength(3);
  }, 30_000);

  it('frees the lane at once when the run is killed, even if its child process lives on', async () => {
    const holder = startClient('hold', 'holder');
    await releaseTogether([holder]);
    const result = await waitFor(() => readResult(holder.result));
    expect(result).toMatch(/^acquired \d+$/);
    const childPid = Number(result.split(' ')[1]);
    extraPids.push(childPid);
    expect(lanes.listLanes({ portBase, count: 1, lockDir })).toHaveLength(1);

    holder.child.kill('SIGKILL');
    const held = lanes.acquireLane({ maxLanes: 1, portBase, lockDir, timeoutMs: 5_000 });
    expect(held.port).toBe(portBase);
    expect(isAlive(childPid)).toBe(true); // The run's child did not inherit the lane.
    held.release();
  }, 30_000);

  it("keeps the lane while the run lives, even when the run's child process is killed", async () => {
    const holder = startClient('hold', 'holder');
    await releaseTogether([holder]);
    const childPid = Number((await waitFor(() => readResult(holder.result))).split(' ')[1]);
    process.kill(childPid, 'SIGKILL');
    await waitFor(() => (isAlive(childPid) ? null : true));
    expect(() => lanes.acquireLane({ maxLanes: 1, portBase, lockDir, timeoutMs: 1_000 })).toThrow(
      expect.objectContaining({ code: 'LANE_TIMEOUT' })
    );
  }, 30_000);

  it('frees the lane on release, while the releasing process is still alive', async () => {
    const client = startClient('release', 'releaser');
    await releaseTogether([client]);
    expect(await waitFor(() => readResult(client.result))).toBe('released');
    const held = lanes.acquireLane({ maxLanes: 1, portBase, lockDir, timeoutMs: 3_000 });
    expect(held.lane).toBe(1);
    held.release();
  }, 30_000);

  it('uses N lanes when the cap is N, then waits, naming the advisory holder', () => {
    const owner = { worktree: '/work/other', serverPort: 3300, config: 'playwright.config.ts' };
    const first = lanes.acquireLane({ maxLanes: 2, portBase, lockDir, owner, timeoutMs: 5_000 });
    const second = lanes.acquireLane({ maxLanes: 2, portBase, lockDir, owner, timeoutMs: 5_000 });
    expect([first.lane, second.lane].sort()).toEqual([1, 2]);

    const messages: Array<string> = [];
    expect(() =>
      lanes.acquireLane({
        maxLanes: 2,
        portBase,
        lockDir,
        timeoutMs: 1_000,
        log: (m: string) => messages.push(m),
      })
    ).toThrow(/No free lane/);
    expect(messages[0]).toMatch(/Held by: lane \d: pid \d+, worktree other, port 3300/);
    expect(lanes.listLanes({ portBase, count: 2, lockDir }).map((l) => l.lane)).toEqual([1, 2]);

    first.release();
    second.release();
  }, 30_000);
});

describe('lane port range', () => {
  it('rejects a base of 0, a range past 65535, and an overlap with a server port', () => {
    expect(() => lanes.validateLanePorts({ maxLanes: 1, portBase: 0 })).toThrow(/out of range/);
    expect(() => lanes.validateLanePorts({ maxLanes: 1, portBase: Number.NaN })).toThrow(
      /out of range/
    );
    expect(() => lanes.validateLanePorts({ maxLanes: 2, portBase: 65535 })).toThrow(/out of range/);
    expect(() =>
      lanes.validateLanePorts({ maxLanes: 3, portBase: 3871, reservedPorts: [3872] })
    ).toThrow(/include port 3872/);
    expect(() => lanes.validateLanePorts({ maxLanes: 2, portBase: 3000 })).toThrow(
      /include port 3000/
    );
    expect(lanes.validateLanePorts({ maxLanes: 2, portBase: 47321 })).toEqual([47321, 47322]);
  });

  it('refuses an invalid PLAYWRIGHT_LANE_PORT_BASE before binding anything', () => {
    const argv = ['node', 'playwright', 'test'];
    const run = (base: string, port?: number) => () =>
      lanes.acquirePlaywrightLane({
        env: { PLAYWRIGHT_LANE_PORT_BASE: base },
        argv,
        port,
        lockDir,
      });
    expect(run('0')).toThrow(/out of range/);
    expect(run('abc')).toThrow(/out of range/);
    expect(run('3872', 3872)).toThrow(/include port 3872/);
  });

  it('skips a lane port that is unusable (bound, nothing listening) and takes the next one', () => {
    // Stand-in for a reserved port: bound here, while the probe reports no listener on it.
    const blocker = bindNow(portBase);
    const messages: Array<string> = [];
    const held = lanes.acquireLane({
      maxLanes: 2,
      portBase,
      lockDir,
      timeoutMs: 5_000,
      probe: () => [],
      log: (m: string) => messages.push(m),
    });
    expect(held.port).toBe(portBase + 1);
    held.release();
    blocker?.close();
  });

  it('fails clearly when every lane port is unusable', () => {
    const blocker = bindNow(portBase);
    expect(() =>
      lanes.acquireLane({ maxLanes: 1, portBase, lockDir, timeoutMs: 5_000, probe: () => [] })
    ).toThrow(/No lane port in \d+-\d+ can be used/);
    blocker?.close();
  });
});

describe('acquirePlaywrightLane', () => {
  const argv = ['node', 'playwright', 'test', 'e2e/x.spec.ts'];

  it('skips CI, workers, listing, non-test commands and runs that already hold a lane', () => {
    expect(lanes.shouldSkipLane({ CI: 'true' }, argv)).toBe(true);
    expect(lanes.shouldSkipLane({ TEST_WORKER_INDEX: '0' }, argv)).toBe(true);
    expect(lanes.shouldSkipLane({ PLAYWRIGHT_LANE_HELD: '47321' }, argv)).toBe(true);
    expect(lanes.shouldSkipLane({}, [...argv, '--list'])).toBe(true);
    expect(lanes.shouldSkipLane({}, ['node', 'playwright', 'show-report'])).toBe(true);
    expect(lanes.shouldSkipLane({}, argv)).toBe(false);
  });

  it('acquires, marks the environment for workers, and is disabled by PLAYWRIGHT_MAX_LANES=0', () => {
    const env: Record<string, string | undefined> = { PLAYWRIGHT_LANE_PORT_BASE: String(portBase) };
    const held = lanes.acquirePlaywrightLane({ env, argv, lockDir, log: () => {} });
    expect(env.PLAYWRIGHT_LANE_HELD).toBe(String(portBase));
    expect(lanes.acquirePlaywrightLane({ env, argv, lockDir })).toBeNull();
    held?.release();
    expect(lanes.acquirePlaywrightLane({ env: { PLAYWRIGHT_MAX_LANES: '0' }, argv })).toBeNull();
  }, 30_000);
});

describe('server port ownership', () => {
  const argv = ['node', 'playwright', 'test'];

  it('refuses an occupied port with the port and the fix in the message', () => {
    expect(() =>
      lanes.assertServerPortFree({
        port: 3872,
        envVar: 'PLAYWRIGHT_WEB_PORT',
        env: {},
        argv,
        isListening: () => true,
      })
    ).toThrow(/Port 3872 is already in use.*PLAYWRIGHT_WEB_PORT/);
  });

  it('passes a free port and marks it checked for child processes', () => {
    const env: Record<string, string | undefined> = {};
    lanes.assertServerPortFree({ port: 3872, envVar: 'X', env, argv, isListening: () => false });
    expect(env.PLAYWRIGHT_PORT_CHECKED).toBe('3872');
  });

  it('does not check in CI, in workers, when listing, or with an explicit reuse opt-in', () => {
    const busy = () => true;
    for (const env of [
      { CI: 'true' },
      { TEST_WORKER_INDEX: '0' },
      { PLAYWRIGHT_REUSE_SERVER: '1' },
    ]) {
      expect(() =>
        lanes.assertServerPortFree({ port: 1, envVar: 'X', env, argv, isListening: busy })
      ).not.toThrow();
    }
    expect(() =>
      lanes.assertServerPortFree({
        port: 1,
        envVar: 'X',
        env: {},
        argv: [...argv, '--list'],
        isListening: busy,
      })
    ).not.toThrow();
  });

  it('ignores the reuse opt-in when the caller never allows reuse', () => {
    expect(() =>
      lanes.assertServerPortFree({
        port: 3872,
        envVar: 'X',
        env: { PLAYWRIGHT_REUSE_SERVER: '1' },
        argv,
        isListening: () => true,
        allowReuse: false,
      })
    ).toThrow(/Port 3872 is already in use.*PLAYWRIGHT_REUSE_SERVER is ignored/);
  });

  it('never reuses a server in CI and only reuses locally on opt-in', () => {
    expect(lanes.reuseExistingServer({ CI: 'true', PLAYWRIGHT_REUSE_SERVER: '1' })).toBe(false);
    expect(lanes.reuseExistingServer({})).toBe(false);
    expect(lanes.reuseExistingServer({ PLAYWRIGHT_REUSE_SERVER: '1' })).toBe(true);
  });

  it('detects a real listener', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    expect(lanes.isPortListening(port)).toBe(true);
    await new Promise((resolve) => server.close(resolve));
    expect(lanes.isPortListening(port)).toBe(false);
  });
});
