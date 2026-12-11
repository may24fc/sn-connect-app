// @vitest-environment node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import lanes from '../../../scripts/playwright/local-lanes.js';

let lockDir: string;

beforeEach(() => {
  lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-test-'));
});

afterEach(() => {
  fs.rmSync(lockDir, { recursive: true, force: true });
});

function owner(pid: number, worktree = 'C:/work/a') {
  return { pid, worktree, port: 3200, config: 'playwright.config.ts' };
}

/** A pid that existed a moment ago and has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  });
  return Number(child.stdout);
}

describe('worktree port derivation', () => {
  it('is deterministic and inside 3200-3997, three ports per worktree', () => {
    const base = lanes.worktreePortBase('/repo/worktrees/feature-a', 'linux');
    expect(lanes.worktreePortBase('/repo/worktrees/feature-a', 'linux')).toBe(base);
    expect(base).toBeGreaterThanOrEqual(3200);
    expect(base + 2).toBeLessThanOrEqual(3997);
    expect((base - 3200) % 3).toBe(0);

    const ports = lanes.playwrightPorts({
      rootDir: '/repo/worktrees/feature-a',
      env: {},
      platform: 'linux',
    });
    expect(ports).toEqual({ mock: base, integration: base + 1, real: base + 2 });
  });

  it('gives different worktrees different ports', () => {
    const a = lanes.worktreePortBase('/repo/worktrees/feature-a', 'linux');
    const b = lanes.worktreePortBase('/repo/worktrees/feature-b', 'linux');
    expect(a).not.toBe(b);
  });

  it('ignores drive-letter case and slash style on Windows', () => {
    const upper = lanes.worktreePortBase('C:\\Work\\Repo', 'win32');
    const lower = lanes.worktreePortBase('c:/work/repo', 'win32');
    expect(upper).toBe(lower);
  });

  it('keeps the fixed ports in CI', () => {
    expect(lanes.playwrightPorts({ rootDir: '/anything', env: { CI: 'true' } })).toEqual({
      mock: 3002,
      integration: 3003,
      real: 3004,
    });
  });
});

describe('lane lock', () => {
  it('lets one run in and reports the holder to the next one', () => {
    const first = lanes.tryAcquireLane({ owner: owner(process.pid), lockDir });
    expect(first.acquired).toBe(true);

    const second = lanes.tryAcquireLane({ owner: owner(process.ppid, 'C:/work/b'), lockDir });
    expect(second.acquired).toBe(false);
    expect(second.holders).toHaveLength(1);
    expect(second.holders[0]).toMatchObject({ lane: 1, pid: process.pid, worktree: 'C:/work/a' });
  });

  it('allows N concurrent runs when PLAYWRIGHT_MAX_LANES is N', () => {
    expect(lanes.tryAcquireLane({ owner: owner(process.pid), lockDir, maxLanes: 2 }).acquired).toBe(
      true
    );
    const second = lanes.tryAcquireLane({ owner: owner(process.ppid), lockDir, maxLanes: 2 });
    expect(second).toMatchObject({ acquired: true, lane: 2 });
    expect(
      lanes.tryAcquireLane({ owner: owner(process.ppid), lockDir, maxLanes: 2 }).acquired
    ).toBe(false);
  });

  it('recovers a lane whose pid has exited', () => {
    const gone = deadPid();
    expect(lanes.isPidAlive(gone)).toBe(false);
    lanes.tryAcquireLane({ owner: owner(gone), lockDir });

    const next = lanes.tryAcquireLane({ owner: owner(process.pid), lockDir });
    expect(next.acquired).toBe(true);
    expect(next.recovered).toEqual([expect.objectContaining({ lane: 1, pid: gone })]);
  });

  it('recovers a lane older than the maximum age even if its pid is alive (pid reuse)', () => {
    const start = Date.parse('2026-12-11T00:00:00Z');
    lanes.tryAcquireLane({ owner: owner(process.ppid), lockDir, now: () => start });

    const later = () => start + 181 * 60_000;
    const next = lanes.tryAcquireLane({ owner: owner(process.pid), lockDir, now: later });
    expect(next.acquired).toBe(true);
    expect(next.recovered).toHaveLength(1);
  });

  it('recovers an unreadable lane file', () => {
    fs.writeFileSync(path.join(lockDir, 'lane-1.json'), '{not json');
    expect(lanes.tryAcquireLane({ owner: owner(process.pid), lockDir }).acquired).toBe(true);
  });

  it('breaks a guard file abandoned by a crashed process', () => {
    const guard = path.join(lockDir, 'guard.lock');
    fs.writeFileSync(guard, '999999');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(guard, old, old);

    expect(lanes.tryAcquireLane({ owner: owner(process.pid), lockDir }).acquired).toBe(true);
    expect(fs.existsSync(guard)).toBe(false);
  });

  it('releases only a lane it still owns', () => {
    const result = lanes.tryAcquireLane({ owner: owner(process.pid), lockDir });
    lanes.releaseLane(result.lanePath, process.ppid);
    expect(fs.existsSync(result.lanePath)).toBe(true);
    lanes.releaseLane(result.lanePath, process.pid);
    expect(fs.existsSync(result.lanePath)).toBe(false);
  });

  it('lists only live lanes', () => {
    lanes.tryAcquireLane({ owner: owner(deadPid()), lockDir, maxLanes: 2 });
    lanes.tryAcquireLane({ owner: owner(process.pid), lockDir, maxLanes: 2 });
    // The dead lane was recovered by the second call, so one live lane remains.
    expect(lanes.listLanes({ lockDir }).map((lane: { pid: number }) => lane.pid)).toEqual([
      process.pid,
    ]);
  });
});

describe('acquirePlaywrightLane', () => {
  const argv = ['node', 'playwright', 'test', 'e2e/x.spec.ts'];

  it('skips CI, workers, listing, non-test commands and runs that already hold a lane', () => {
    expect(lanes.shouldSkipLane({ CI: 'true' }, argv)).toBe(true);
    expect(lanes.shouldSkipLane({ TEST_WORKER_INDEX: '0' }, argv)).toBe(true);
    expect(lanes.shouldSkipLane({ PLAYWRIGHT_LANE_HELD: 'x' }, argv)).toBe(true);
    expect(lanes.shouldSkipLane({}, [...argv, '--list'])).toBe(true);
    expect(lanes.shouldSkipLane({}, ['node', 'playwright', 'show-report'])).toBe(true);
    expect(lanes.shouldSkipLane({}, argv)).toBe(false);
  });

  it('acquires, marks the environment, and is skipped by the workers that inherit it', () => {
    const env: Record<string, string | undefined> = {};
    const lanePath = lanes.acquirePlaywrightLane({ env, argv, lockDir, log: () => {} });
    expect(lanePath).toBe(path.join(lockDir, 'lane-1.json'));
    expect(env.PLAYWRIGHT_LANE_HELD).toBe(lanePath);
    expect(lanes.acquirePlaywrightLane({ env, argv, lockDir, log: () => {} })).toBeNull();
    lanes.releaseLane(lanePath);
  });

  it('is disabled by PLAYWRIGHT_MAX_LANES=0', () => {
    expect(
      lanes.acquirePlaywrightLane({ env: { PLAYWRIGHT_MAX_LANES: '0' }, argv, lockDir })
    ).toBeNull();
  });

  it('waits, names the holder, and gives up after the timeout', () => {
    lanes.tryAcquireLane({ owner: owner(process.ppid, 'C:/work/other'), lockDir });
    const messages: Array<string> = [];
    expect(() =>
      lanes.acquirePlaywrightLane({
        env: { PLAYWRIGHT_LANE_TIMEOUT_MIN: '0' },
        argv,
        lockDir,
        log: (message: string) => messages.push(message),
      })
    ).toThrow(/No free lane .*pid \d+, worktree other/);
    expect(messages[0]).toMatch(/Waiting for one of 1 lane\(s\)\. Held by: lane 1: pid \d+/);
  });
});
