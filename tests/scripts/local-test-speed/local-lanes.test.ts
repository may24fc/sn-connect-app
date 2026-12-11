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

beforeEach(() => {
  lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-test-'));
  // A private range per test, away from the real lanes (47321+).
  portBase = 48_000 + Math.floor(Math.random() * 900);
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  fs.rmSync(lockDir, { recursive: true, force: true });
});

function startClient(mode: string, goFile: string, resultFile: string, arg = '') {
  const child = spawn(
    process.execPath,
    [CLIENT, mode, goFile, resultFile, String(portBase), lockDir, arg],
    { stdio: 'ignore' }
  );
  children.push(child);
  return child;
}

async function waitFor<T>(read: () => T | null, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const readResult = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);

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
  it('lets exactly one of several simultaneous runs in', async () => {
    const goFile = path.join(lockDir, 'go');
    const results = [1, 2, 3, 4].map((n) => path.join(lockDir, `result-${n}`));
    for (const file of results) startClient('contend', goFile, file, '4000');
    // Give every client time to start and spin on the go file, then release them together.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    fs.writeFileSync(goFile, '');
    const outcomes = await Promise.all(results.map((file) => waitFor(() => readResult(file))));
    expect(outcomes.filter((o) => o === 'acquired')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'busy')).toHaveLength(3);
  }, 30_000);

  it('frees the lane at once when the holder is killed (no stale state)', async () => {
    const goFile = path.join(lockDir, 'go');
    fs.writeFileSync(goFile, '');
    const result = path.join(lockDir, 'held');
    const child = startClient('hold', goFile, result);
    expect(await waitFor(() => readResult(result))).toBe('acquired');
    expect(lanes.listLanes({ portBase, count: 1, lockDir })).toHaveLength(1);

    child.kill('SIGKILL');
    // The killed run's holder sees its stdin close and exits; the port is free within a moment.
    const held = lanes.acquireLane({ maxLanes: 1, portBase, lockDir, timeoutMs: 5_000 });
    expect(held.port).toBe(portBase);
    held.release();
  }, 30_000);

  it('frees the lane on release, while the releasing process is still alive', async () => {
    const goFile = path.join(lockDir, 'go');
    fs.writeFileSync(goFile, '');
    const result = path.join(lockDir, 'released');
    startClient('release', goFile, result);
    expect(await waitFor(() => readResult(result))).toBe('released');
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
        timeoutMs: 1_500,
        log: (m: string) => messages.push(m),
      })
    ).toThrow(/No free lane/);
    expect(messages[0]).toMatch(/Held by: lane \d: pid \d+, worktree other, port 3300/);
    expect(lanes.listLanes({ portBase, count: 2, lockDir }).map((l) => l.lane)).toEqual([1, 2]);

    first.release();
    second.release();
  }, 30_000);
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
