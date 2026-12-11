#!/usr/bin/env node
/**
 * Lists the dev and test servers that this repo and its worktrees left running, and optionally
 * stops orphans.
 *
 *   pnpm dev:cleanup                       list only (default)
 *   pnpm dev:cleanup --kill-orphans        stop orphans (see below)
 *   pnpm dev:cleanup --kill-orphans --older-than 30
 *
 * In scope: node processes whose command line (or an ancestor's or descendant's) is inside the main
 * checkout or a sibling worktree, and that are `next dev`, `next start`, Next's server child,
 * `start-playwright-web.js`, or a Playwright runner or worker. Nothing else is listed or killed.
 *
 * An orphan is a process whose worktree directory no longer exists, or a Playwright-owned server
 * (started by `start-playwright-web.js` or a Playwright runner) in a worktree with no live lane
 * and no running Playwright runner, older than --older-than minutes (default 60). A plain
 * `pnpm dev:web` server in a live worktree is never an orphan.
 *
 * Windows lists processes with PowerShell `Get-CimInstance Win32_Process`; elsewhere with `ps`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { listLanes } = require('../playwright/local-lanes.js');

const KINDS = [
  { kind: 'playwright-web', pattern: /start-playwright-web\.js/ },
  {
    kind: 'playwright-runner',
    pattern: /[\\/]@?playwright[\\/](test[\\/])?cli\.js["']?\s+["']?test\b/,
  },
  { kind: 'playwright-worker', pattern: /playwright[\\/]lib[\\/]worker[\\/]workerProcessEntry/ },
  { kind: 'next-server', pattern: /next[\\/]dist[\\/]server[\\/]lib[\\/]start-server\.js/ },
  { kind: 'next-dev', pattern: /next[\\/]dist[\\/]bin[\\/]next["']?\s+["']?dev\b/ },
  { kind: 'next-start', pattern: /next[\\/]dist[\\/]bin[\\/]next["']?\s+["']?start\b/ },
  // The pnpm wrapper between start-playwright-web.js and `next dev`; listed so the tree is whole.
  {
    kind: 'pnpm-wrapper',
    pattern: /pnpm\.c?js["']?\s+.*\b(next["']?\s+["']?(dev|start)|playwright["']?\s+["']?test)\b/,
  },
];
const PLAYWRIGHT_KINDS = new Set(['playwright-web', 'playwright-runner', 'playwright-worker']);
const SERVER_KINDS = new Set([
  'next-dev',
  'next-start',
  'next-server',
  'playwright-web',
  'pnpm-wrapper',
]);

/** Lower-cases on Windows and uses forward slashes, so paths compare reliably. */
export function normalizePath(value, platform = process.platform) {
  const slashed = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? slashed.toLowerCase() : slashed;
}

export function classifyKind(commandLine) {
  return KINDS.find(({ pattern }) => pattern.test(commandLine))?.kind ?? null;
}

export function parsePort(commandLine) {
  const match = commandLine.match(/(?:--port|-p)["']?\s+["']?(\d{2,5})\b/);
  return match ? Number(match[1]) : null;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The worktree a command line points into: the longest known root it contains, or a
 * `<paseo base>/<id>/<name>` path under a known worktrees base (which may no longer exist).
 * Bases are matched literally because home directories can contain spaces.
 */
export function worktreeFromCommandLine(
  commandLine,
  knownRoots,
  paseoBases = [],
  platform = process.platform
) {
  const normalized = normalizePath(commandLine, platform);
  const known = knownRoots
    .map((root) => normalizePath(root, platform))
    .filter((root) => normalized.includes(`${root}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (known) return known;
  for (const base of paseoBases.map((b) => normalizePath(b, platform))) {
    const match = normalized.match(new RegExp(`${escapeRegExp(base)}/[^/"'\\s]+/[^/"'\\s]+`));
    if (match) return match[0];
  }
  return null;
}

/** `.paseo/worktrees` directories: under the home directory and above any known root. */
export function paseoBasesFor(knownRoots, homeDir) {
  const bases = new Set([path.join(homeDir, '.paseo', 'worktrees')]);
  for (const root of knownRoots) {
    const slashed = root.replace(/\\/g, '/');
    const index = slashed.indexOf('/.paseo/worktrees/');
    if (index !== -1) bases.add(slashed.slice(0, index + '/.paseo/worktrees'.length));
  }
  return [...bases];
}

/**
 * Turns raw processes into report rows. Pure: every input (process list, roots, lanes, clock,
 * filesystem check) is passed in.
 */
export function classifyProcesses(
  processes,
  { knownRoots, paseoBases = [], lanes, now, olderThanMinutes, exists, platform = process.platform }
) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const rows = new Map();
  for (const proc of processes) {
    if (!proc.isNode || !proc.commandLine) continue;
    const kind = classifyKind(proc.commandLine);
    if (!kind) continue;
    rows.set(proc.pid, {
      ...proc,
      kind,
      worktree: worktreeFromCommandLine(proc.commandLine, knownRoots, paseoBases, platform),
      port: parsePort(proc.commandLine),
    });
  }

  const ancestors = (pid) => {
    const chain = [];
    const seen = new Set();
    let current = byPid.get(pid)?.ppid;
    while (current && byPid.has(current) && !seen.has(current)) {
      seen.add(current);
      chain.push(current);
      current = byPid.get(current).ppid;
    }
    return chain;
  };

  // Commands such as `node scripts/playwright/start-playwright-web.js` carry no path: take the
  // worktree and port from a descendant (upward) or an ancestor (downward).
  for (let pass = 0; pass < 2; pass += 1) {
    for (const row of rows.values()) {
      for (const ancestorPid of ancestors(row.pid)) {
        const ancestor = rows.get(ancestorPid);
        if (!ancestor) continue;
        if (row.worktree && !ancestor.worktree) ancestor.worktree = row.worktree;
        if (!row.worktree && ancestor.worktree) row.worktree = ancestor.worktree;
        if (row.port && !ancestor.port) ancestor.port = row.port;
        if (!row.port && ancestor.port) row.port = ancestor.port;
      }
    }
  }

  const laneWorktrees = new Set(
    lanes.filter((lane) => lane.worktree).map((lane) => normalizePath(lane.worktree, platform))
  );
  const runnerWorktrees = new Set(
    [...rows.values()].filter((r) => r.kind === 'playwright-runner').map((r) => r.worktree)
  );

  const result = [];
  for (const row of rows.values()) {
    if (!row.worktree) continue; // Not provably ours: never listed, never killed.
    const ageMinutes = row.startedAt ? Math.max(0, (now - row.startedAt) / 60_000) : 0;
    const playwrightOwned =
      PLAYWRIGHT_KINDS.has(row.kind) ||
      ancestors(row.pid).some((pid) => PLAYWRIGHT_KINDS.has(rows.get(pid)?.kind));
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
  }
  return result.sort((a, b) => (a.worktree ?? '').localeCompare(b.worktree ?? '') || a.pid - b.pid);
}

/**
 * Orphans with no orphan above them (shells such as cmd.exe can sit in between): killing these
 * trees covers every orphan.
 */
export function killRoots(rows) {
  const orphanPids = new Set(rows.filter((r) => r.orphan).map((r) => r.pid));
  return rows.filter((r) => r.orphan && !r.ancestorPids.some((pid) => orphanPids.has(pid)));
}

function listWindowsProcesses() {
  const script =
    'Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine, ' +
    "WorkingSetSize, @{n='Created';e={ if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } }} " +
    '| ConvertTo-Json -Compress';
  const out = execFileSync('powershell', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(out);
  return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({
    pid: p.ProcessId,
    ppid: p.ParentProcessId,
    isNode: /^node(\.exe)?$/i.test(p.Name ?? ''),
    commandLine: p.CommandLine ?? '',
    memoryMb: Math.round((p.WorkingSetSize ?? 0) / 1048576),
    startedAt: p.Created ? Date.parse(p.Created) : null,
  }));
}

function listPosixProcesses() {
  const out = execFileSync('ps', ['-eo', 'pid=,ppid=,etimes=,rss=,comm=,args='], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const now = Date.now();
  return out
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, elapsed, rss, comm, args]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      isNode: path.basename(comm) === 'node',
      commandLine: args,
      memoryMb: Math.round(Number(rss) / 1024),
      startedAt: now - Number(elapsed) * 1000,
    }));
}

/** The main checkout, this checkout, and every `git worktree list` entry. */
function knownRoots() {
  const roots = new Set([process.cwd()]);
  try {
    const commonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      {
        encoding: 'utf8',
      }
    ).trim();
    roots.add(path.dirname(commonDir));
    const list = execFileSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
    for (const line of list.split('\n')) {
      if (line.startsWith('worktree ')) roots.add(line.slice('worktree '.length).trim());
    }
  } catch {
    // Not a git checkout: the cwd alone.
  }
  return [...roots];
}

function killTree(pid) {
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    process.kill(pid, 'SIGTERM');
  }
}

function formatRow(row) {
  const age =
    row.ageMinutes >= 60
      ? `${(row.ageMinutes / 60).toFixed(1)}h`
      : `${Math.round(row.ageMinutes)}m`;
  return [
    String(row.pid).padEnd(7),
    row.kind.padEnd(18),
    path.basename(row.worktree).padEnd(34),
    String(row.port ?? '-').padEnd(6),
    age.padStart(6),
    `${row.memoryMb} MB`.padStart(8),
    row.orphan ? `  ORPHAN: ${row.orphan}` : '',
  ].join(' ');
}

function parseArgs(argv) {
  const options = { killOrphans: false, olderThanMinutes: 60 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--kill-orphans') options.killOrphans = true;
    else if (argv[i] === '--older-than') options.olderThanMinutes = Number(argv[++i]);
  }
  if (!Number.isFinite(options.olderThanMinutes) || options.olderThanMinutes < 0) {
    throw new Error('--older-than needs a number of minutes');
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const processes = process.platform === 'win32' ? listWindowsProcesses() : listPosixProcesses();
  const lanes = listLanes();
  const roots = knownRoots();
  const rows = classifyProcesses(processes, {
    knownRoots: roots,
    paseoBases: paseoBasesFor(roots, os.homedir()),
    lanes,
    now: Date.now(),
    olderThanMinutes: options.olderThanMinutes,
    exists: (dir) => fs.existsSync(dir),
  });

  console.info(`Playwright lanes in use: ${lanes.length}`);
  for (const lane of lanes) {
    console.info(
      `  pid ${lane.pid}  ${path.basename(lane.worktree ?? '?')}  port ${lane.port ?? '-'}  since ${lane.startedAt}`
    );
  }
  console.info('');
  console.info(
    `${'PID'.padEnd(7)} ${'KIND'.padEnd(18)} ${'WORKTREE'.padEnd(34)} ${'PORT'.padEnd(6)} ${'AGE'.padStart(6)} ${'MEMORY'.padStart(8)}`
  );
  for (const row of rows) console.info(formatRow(row));
  const totalMb = rows.reduce((sum, row) => sum + row.memoryMb, 0);
  const orphans = rows.filter((row) => row.orphan);
  console.info(`\n${rows.length} process(es), ${totalMb} MB; ${orphans.length} orphan(s).`);

  if (!options.killOrphans) {
    if (orphans.length) console.info('Run `pnpm dev:cleanup --kill-orphans` to stop the orphans.');
    return;
  }
  const self = new Set([process.pid, process.ppid]);
  for (const root of killRoots(rows)) {
    if (self.has(root.pid)) continue;
    try {
      killTree(root.pid);
      console.info(
        `Stopped ${root.pid} (${root.kind}, ${path.basename(root.worktree)}) and its children.`
      );
    } catch {
      console.info(`Could not stop ${root.pid}; it may have exited already.`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
