// @vitest-environment node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { stopOwnChild, trackExit } from '../../../scripts/performance/measure-test-speed.mjs';

describe('speed harness teardown', () => {
  it('never kills a server that already exited by itself (its pid may be reused)', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const state = trackExit(child);
    await once(child, 'exit');
    const killed: Array<number> = [];
    const logs: Array<string> = [];
    const stopped = stopOwnChild(child, state, {
      kill: (pid: number) => killed.push(pid),
      log: (message: string) => logs.push(message),
    });
    expect(stopped).toBe(false);
    expect(killed).toEqual([]);
    expect(logs[0]).toMatch(/exited by itself/);
  });

  it('stops a server that is still running', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    const state = trackExit(child);
    const killed: Array<number> = [];
    try {
      expect(stopOwnChild(child, state, { kill: (pid: number) => killed.push(pid) })).toBe(true);
      expect(killed).toEqual([child.pid]);
    } finally {
      child.kill();
      await once(child, 'exit');
    }
  });
});
