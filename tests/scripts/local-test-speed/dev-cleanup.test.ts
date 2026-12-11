// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  classifyKind,
  classifyProcesses,
  parsePort,
  paseoBasesFor,
  sameProcess,
  stopTargets,
  worktreeFromCommandLine,
} from '../../../scripts/dev/cleanup.mjs';

// A home directory with spaces, as on the machine this was built for.
const HOME = 'C:/Users/Dev User';
const BASE = `${HOME}/.paseo/worktrees`;
const LIVE = `${BASE}/abc123/feature-live`;
const GONE = `${BASE}/abc123/feature-gone`;
const MAIN = `${HOME}/code/sn-connect-app`;
const NOW = Date.parse('2026-12-11T12:00:00Z');
const minutesAgo = (m: number) => NOW - m * 60_000;

interface Proc {
  pid: number;
  ppid: number;
  isNode: boolean;
  commandLine: string;
  memoryMb: number;
  startedAt: number | null;
}

function proc(pid: number, ppid: number, commandLine: string, age = 90, isNode = true): Proc {
  return { pid, ppid, isNode, commandLine, memoryMb: 100, startedAt: minutesAgo(age) };
}

/** runner → start-playwright-web.js → cmd.exe → pnpm → next dev → next server child. */
function playwrightTree(root: string, { withRunner = false, age = 90, pidBase = 100 } = {}) {
  const next = `"${root}/apps/web/node_modules/.bin/../next/dist/bin/next" "dev" "--port" "3872"`;
  const list: Array<Proc> = [
    proc(
      pidBase + 1,
      withRunner ? pidBase : 1,
      'node scripts/playwright/start-playwright-web.js',
      age
    ),
    proc(
      pidBase + 2,
      pidBase + 1,
      'C:\\Windows\\system32\\cmd.exe /d /s /c "pnpm ..."',
      age,
      false
    ),
    proc(
      pidBase + 3,
      pidBase + 2,
      '"C:/tools/pnpm/bin/pnpm.cjs" "--filter" "@hr-portal/web" "exec" "next" "dev" "--port" "3872"',
      age
    ),
    proc(pidBase + 4, pidBase + 3, `node ${next}`, age),
    proc(
      pidBase + 5,
      pidBase + 4,
      `"C:/Program Files/nodejs/node.exe" "${root}/node_modules/.pnpm/next@15.5.7/node_modules/next/dist/server/lib/start-server.js"`,
      age
    ),
  ];
  if (withRunner) {
    list.push(
      proc(
        pidBase,
        1,
        `node "${root}/node_modules/.bin/../@playwright/test/cli.js" "test" "e2e/x.spec.ts"`,
        age
      )
    );
  }
  return list;
}

/** The derived Playwright ports of the fixture worktrees (the real ones come from a hash). */
const PLAYWRIGHT_PORTS = [3872, 3873, 3874];
/** next-server (pid base + 5) listens on the port its parent was given. */
const LISTENERS = new Map([[105, [3872]]]);

function classify(processes: Array<Proc>, overrides: Record<string, unknown> = {}) {
  return classifyProcesses(processes, {
    knownRoots: [MAIN, LIVE],
    paseoBases: paseoBasesFor([MAIN, LIVE], HOME),
    listeners: LISTENERS,
    worktreePorts: () => PLAYWRIGHT_PORTS,
    lanes: [],
    now: NOW,
    olderThanMinutes: 60,
    exists: (dir: string) => dir !== GONE.toLowerCase() && dir !== GONE,
    platform: 'win32',
    ...overrides,
  });
}

describe('dev:cleanup parsing', () => {
  it('recognises each process kind it may report', () => {
    expect(classifyKind('node scripts/playwright/start-playwright-web.js')).toBe('playwright-web');
    expect(classifyKind('node "x/next/dist/bin/next" "dev" "--port" "3001"')).toBe('next-dev');
    expect(classifyKind('node "x/next/dist/bin/next" "start"')).toBe('next-start');
    expect(classifyKind('node "x/@playwright/test/cli.js" "test" "a.spec.ts"')).toBe(
      'playwright-runner'
    );
    expect(classifyKind('node x/playwright/lib/worker/workerProcessEntry.js')).toBe(
      'playwright-worker'
    );
    expect(classifyKind('node "x/typescript/bin/tsc" --noEmit')).toBeNull();
  });

  it('parses quoted and plain ports', () => {
    expect(parsePort('"next" "dev" "--port" "3057"')).toBe(3057);
    expect(parsePort('next dev -p 3001')).toBe(3001);
    expect(parsePort('next dev')).toBeNull();
  });

  it('finds worktrees under a home directory with spaces, including deleted ones', () => {
    const bases = paseoBasesFor([LIVE], HOME);
    expect(
      worktreeFromCommandLine(`node "${LIVE}/node_modules/x.js"`, [LIVE], bases, 'win32')
    ).toBe(LIVE.toLowerCase());
    expect(
      worktreeFromCommandLine(`node "${GONE}/node_modules/x.js"`, [LIVE], bases, 'win32')
    ).toBe(GONE.toLowerCase());
    expect(
      worktreeFromCommandLine('node "D:/other/project/next"', [LIVE], bases, 'win32')
    ).toBeNull();
  });
});

const stopped = (rows: Array<{ stop: string | null }>) => rows.filter((row) => row.stop);

describe('dev:cleanup orphan rules', () => {
  it('stops only the servers whose own command line and port prove they are a Playwright run', () => {
    const rows = classify(playwrightTree(LIVE));
    expect(
      stopped(rows)
        .map((row) => row.kind)
        .sort()
    ).toEqual(['next-dev', 'next-server']);
    // Wrappers carry no path of their own: listed under the inferred worktree, never stopped.
    const web = rows.find((row) => row.kind === 'playwright-web');
    expect(web).toMatchObject({ worktree: LIVE.toLowerCase(), port: 3872, stop: null });
    expect(web?.keep).toMatch(/^not owned/);
  });

  it('leaves a server alone while its Playwright runner is still running', () => {
    expect(stopped(classify(playwrightTree(LIVE, { withRunner: true })))).toEqual([]);
  });

  it('leaves servers alone while a lane names the worktree or a lane holder is unknown', () => {
    const named = [{ lane: 0, port: 47321, holder: { pid: 9, worktree: LIVE } }];
    expect(stopped(classify(playwrightTree(LIVE), { lanes: named }))).toEqual([]);
    const unknown = [{ lane: 0, port: 47321, holder: null }];
    expect(stopped(classify(playwrightTree(LIVE), { lanes: unknown }))).toEqual([]);
  });

  it('leaves a recent server alone', () => {
    expect(stopped(classify(playwrightTree(LIVE, { age: 30 })))).toEqual([]);
  });

  it('leaves a server on a port that is not one of its worktree Playwright ports', () => {
    const other = proc(
      310,
      1,
      `node "${LIVE}/apps/web/node_modules/.bin/../next/dist/bin/next" "dev" "--port" "3057"`,
      600
    );
    expect(classify([other])[0]).toMatchObject({ stop: null, keep: /not a Playwright port/ });
  });

  it('never targets a `pnpm dev:web` server on :3001, even when its worktree is gone', () => {
    const devWeb = (root: string, pid: number) =>
      proc(
        pid,
        1,
        `node "${root}/apps/web/node_modules/.bin/../next/dist/bin/next" "dev" "--port" "3001"`,
        600
      );
    const child = proc(
      302,
      300,
      `"C:/Program Files/nodejs/node.exe" "${LIVE}/node_modules/next/dist/server/lib/start-server.js"`,
      600
    );
    const rows = classify([devWeb(LIVE, 300), child, devWeb(GONE, 301)], {
      listeners: new Map([[302, [3001]]]),
    });
    expect(rows).toHaveLength(3);
    expect(stopped(rows)).toEqual([]);
    expect(rows.every((row) => row.keep === 'dev server port (3000/3001)')).toBe(true);
  });

  it('stops a Playwright server whose worktree directory is gone, whatever its age', () => {
    const server = proc(
      400,
      1,
      `node "${GONE}/apps/web/node_modules/.bin/../next/dist/bin/next" "dev" "--port" "3872"`,
      1
    );
    expect(classify([server])[0].stop).toBe('worktree directory is gone');
  });

  it('ignores a recycled parent pid: a newer process cannot lend its worktree to an older child', () => {
    // The start script's real parent died; its pid now belongs to a newer next dev in LIVE.
    const script = proc(200, 201, 'node scripts/playwright/start-playwright-web.js', 120);
    const newer = proc(
      201,
      1,
      `node "${LIVE}/apps/web/node_modules/.bin/../next/dist/bin/next" "dev" "--port" "3872"`,
      5
    );
    const rows = classify([script, newer]);
    expect(rows.map((row) => row.pid)).toEqual([201]);
  });

  it('never lists processes outside the repo and its worktrees', () => {
    const foreign = proc(
      500,
      1,
      'node "D:/elsewhere/app/node_modules/next/dist/bin/next" "dev"',
      900
    );
    const unrelated = proc(501, 1, `node "${LIVE}/node_modules/typescript/bin/tsc" --noEmit`, 900);
    expect(classify([foreign, unrelated])).toEqual([]);
  });
});

describe('dev:cleanup kill step', () => {
  const target = { ...proc(104, 103, 'node next dev --port 3872'), stop: 'orphan', keep: null };

  it('kills a target only when a fresh lookup shows the same command line and creation time', () => {
    const killed: Array<number> = [];
    const outcomes = stopTargets([target], {
      lookup: () => ({ ...target }),
      kill: (pid: number) => killed.push(pid),
    });
    expect(killed).toEqual([104]);
    expect(outcomes[0].outcome).toBe('stopped');
  });

  it('skips a pid that was reused between the snapshot and the kill', () => {
    const killed: Array<number> = [];
    const reused = { ...target, startedAt: (target.startedAt ?? 0) + 1_000 };
    const changed = { ...target, commandLine: 'node "C:/elsewhere/server.js"' };
    for (const current of [reused, changed, null]) {
      const [outcome] = stopTargets([target], {
        lookup: () => current,
        kill: (pid: number) => killed.push(pid),
      });
      expect(outcome.outcome).toBe('skipped');
    }
    expect(killed).toEqual([]);
    expect(sameProcess(target, { ...target, startedAt: null })).toBe(false);
  });

  it('reports rows without a stop reason as left running', () => {
    const kept = { ...target, stop: null, keep: 'dev server port (3000/3001)' };
    const [outcome] = stopTargets([kept], { lookup: () => kept, kill: () => undefined });
    expect(outcome).toMatchObject({
      outcome: 'left running',
      reason: 'dev server port (3000/3001)',
    });
  });
});
