// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  classifyKind,
  classifyProcesses,
  killRoots,
  parsePort,
  paseoBasesFor,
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

function classify(processes: Array<Proc>, overrides: Record<string, unknown> = {}) {
  return classifyProcesses(processes, {
    knownRoots: [MAIN, LIVE],
    paseoBases: paseoBasesFor([MAIN, LIVE], HOME),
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

describe('dev:cleanup orphan rules', () => {
  it('flags a Playwright server whose runner is gone, and kills it from the top of its tree', () => {
    const rows = classify(playwrightTree(LIVE));
    const orphans = rows.filter((row) => row.orphan);
    expect(orphans.map((row) => row.kind).sort()).toEqual(
      ['next-dev', 'next-server', 'playwright-web', 'pnpm-wrapper'].sort()
    );
    // The start script carries no path; it inherits the worktree and port from its children.
    expect(rows.find((row) => row.kind === 'playwright-web')).toMatchObject({
      worktree: LIVE.toLowerCase(),
      port: 3872,
    });
    expect(killRoots(rows).map((row) => row.pid)).toEqual([101]);
  });

  it('leaves a server alone while its Playwright runner is still running', () => {
    expect(classify(playwrightTree(LIVE, { withRunner: true })).some((row) => row.orphan)).toBe(
      false
    );
  });

  it('leaves a server alone while its worktree holds a live lane', () => {
    const rows = classify(playwrightTree(LIVE), { lanes: [{ pid: 9, worktree: LIVE }] });
    expect(rows.some((row) => row.orphan)).toBe(false);
  });

  it('leaves a recent server alone', () => {
    expect(classify(playwrightTree(LIVE, { age: 30 })).some((row) => row.orphan)).toBe(false);
  });

  it('never flags a human-started `pnpm dev:web` server in a live worktree', () => {
    const devWeb = proc(
      300,
      1,
      `node "${LIVE}/apps/web/node_modules/.bin/../next/dist/bin/next" "dev" "--port" "3001"`,
      600
    );
    const rows = classify([devWeb]);
    expect(rows).toHaveLength(1);
    expect(rows[0].orphan).toBeNull();
  });

  it('flags any server whose worktree directory is gone, whatever its age', () => {
    const devWeb = proc(
      400,
      1,
      `node "${GONE}/apps/web/node_modules/.bin/../next/dist/bin/next" "dev" "--port" "3001"`,
      1
    );
    expect(classify([devWeb])[0].orphan).toBe('worktree directory is gone');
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
