#!/usr/bin/env node
/**
 * Lists the dev and test servers that this repo and its worktrees left running, and optionally
 * stops orphans.
 *
 *   pnpm dev:cleanup                       list only (default)
 *   pnpm dev:cleanup --kill-orphans        stop orphans (see below)
 *   pnpm dev:cleanup --kill-orphans --older-than 30
 *
 * Listed: node processes that are `next dev`, `next start`, Next's server child,
 * `start-playwright-web.js`, or a Playwright runner, whose own command line is inside the main
 * checkout or a sibling worktree. Wrappers whose command line carries no path are listed under a
 * worktree inferred from a verified parent or child, but only for display.
 *
 * Stopped (with --kill-orphans), only on the process's own evidence, never on ancestry:
 *   - its own command line contains the worktree's absolute path, and
 *   - the worktree directory is gone, or the process's own port (its `--port` argument or the port it
 *     is listening on) is one of that worktree's derived Playwright ports, no Playwright runner runs
 *     in that worktree, no lane names it, and it is older than --older-than minutes (default 60), and
 *   - it does not listen on, or take, port 3000 or 3001 (the `pnpm dev` / `pnpm dev:web` servers).
 * Right before each kill, the process is looked up again; a different command line or creation time
 * (a reused pid) means it is skipped. Only that one pid is killed (no process-tree kill).
 *
 * Windows uses PowerShell `Get-CimInstance Win32_Process` and `Get-NetTCPConnection`; elsewhere `ps`
 * (no listening-port data, so live-worktree servers are only stopped by their `--port` argument).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { listLanes, playwrightPorts } = require('../playwright/local-lanes.js');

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
const SERVER_KINDS = new Set(['next-dev', 'next-start', 'next-server']);
const PROTECTED_PORTS = new Set([3000, 3001]);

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

/** The worktree's derived Playwright ports (never the CI ports: this is a local tool). */
function defaultWorktreePorts(worktree, platform) {
  return Object.values(playwrightPorts({ rootDir: worktree, env: {}, platform }));
}

/**
 * Whether a row may be stopped, decided only from the process's own evidence: its own command
 * line names the worktree, and its own `--port` or listening port is a Playwright port there.
 */
function decide(row, ageMinutes, context) {
  if (!row.ownWorktree) return { keep: 'not owned: worktree inferred from a parent or child' };
  const ports = [...new Set([parsePort(row.commandLine), ...row.listening].filter(Boolean))];
  if (ports.some((port) => PROTECTED_PORTS.has(port)))
    return { keep: 'dev server port (3000/3001)' };
  if (!context.exists(row.ownWorktree)) return { stop: 'worktree directory is gone' };
  if (!SERVER_KINDS.has(row.kind)) return { keep: 'not a server' };
  const derived = new Set(context.worktreePorts(row.ownWorktree));
  const playwrightPort = ports.find((port) => derived.has(port));
  if (!playwrightPort) return { keep: 'not a Playwright port of its worktree' };
  if (context.unknownLane) return { keep: 'a lane is held by an unknown run' };
  if (context.laneWorktrees.has(row.ownWorktree)) return { keep: 'its worktree holds a lane' };
  if (context.runnerWorktrees.has(row.ownWorktree)) {
    return { keep: 'a Playwright runner is running there' };
  }
  const limit = context.olderThanMinutes;
  if (ageMinutes <= limit) return { keep: `younger than ${limit} min` };
  return {
    stop: `Playwright server on port ${playwrightPort}, no lane or runner, older than ${limit} min`,
  };
}

/**
 * Fills in the worktree and port of rows whose command line carries no path (wrappers, the start
 * script) from a parent or child. For display only; never used to decide a kill.
 */
function startedNoLater(a, b) {
  return a.startedAt != null && b.startedAt != null && a.startedAt <= b.startedAt;
}

function inferDisplayWorktrees(rows, byPid) {
  // A parent link counts only if that parent was created before the child: a dead parent's pid
  // may since belong to an unrelated, newer process. Used for display only.
  // Walks up through unlisted processes (cmd.exe) to the nearest listed ancestor; every link must
  // be to a process created no later than its child.
  const verifiedParent = (row) => {
    let child = byPid.get(row.pid) ?? row;
    for (let depth = 0; depth < 5; depth += 1) {
      const parent = byPid.get(child.ppid);
      if (!parent || parent.pid === child.pid || !startedNoLater(parent, child)) return null;
      if (rows.has(parent.pid)) return rows.get(parent.pid);
      child = parent;
    }
    return null;
  };
  for (let pass = 0; pass < 3; pass += 1) {
    for (const row of rows.values()) {
      const parent = verifiedParent(row);
      if (!parent) continue;
      row.worktree ??= parent.worktree;
      parent.worktree ??= row.worktree;
      row.port ??= parent.port;
      parent.port ??= row.port;
    }
  }
}

/**
 * Turns raw processes into report rows, each with a `stop` reason or null. Pure: every input
 * (processes, listening ports, roots, lanes, clock, filesystem check) is passed in.
 */
export function classifyProcesses(
  processes,
  {
    knownRoots,
    paseoBases = [],
    listeners = new Map(),
    lanes = [],
    now,
    olderThanMinutes,
    exists,
    platform = process.platform,
    worktreePorts = (worktree) => defaultWorktreePorts(worktree, platform),
  }
) {
  const rows = new Map();
  for (const proc of processes) {
    if (!(proc.isNode && proc.commandLine)) continue;
    const kind = classifyKind(proc.commandLine);
    if (!kind) continue;
    const ownWorktree = worktreeFromCommandLine(proc.commandLine, knownRoots, paseoBases, platform);
    rows.set(proc.pid, {
      ...proc,
      kind,
      ownWorktree,
      worktree: ownWorktree,
      port: parsePort(proc.commandLine),
      listening: listeners.get(proc.pid) ?? [],
    });
  }

  inferDisplayWorktrees(rows, new Map(processes.map((p) => [p.pid, p])));

  const laneWorktrees = new Set(
    lanes.filter((l) => l.holder?.worktree).map((l) => normalizePath(l.holder.worktree, platform))
  );
  const unknownLane = lanes.some((l) => !l.holder?.worktree);
  const runnerWorktrees = new Set(
    [...rows.values()].filter((r) => r.kind === 'playwright-runner').map((r) => r.ownWorktree)
  );

  const context = {
    exists,
    worktreePorts,
    unknownLane,
    laneWorktrees,
    runnerWorktrees,
    olderThanMinutes,
  };
  const result = [];
  for (const row of rows.values()) {
    if (!row.worktree) continue; // Not provably ours: never listed, never stopped.
    const ageMinutes = row.startedAt ? Math.max(0, (now - row.startedAt) / 60_000) : 0;
    const ownPorts = [...new Set([row.port, ...row.listening].filter(Boolean))];
    const { stop = null, keep = null } = decide(row, ageMinutes, context);
    result.push({ ...row, ports: ownPorts, ageMinutes, stop, keep });
  }
  return result.sort((a, b) => (a.worktree ?? '').localeCompare(b.worktree ?? '') || a.pid - b.pid);
}

/** True when a fresh lookup still shows the same process (no pid reuse since the snapshot). */
export function sameProcess(snapshot, current) {
  return (
    !!current &&
    current.commandLine === snapshot.commandLine &&
    current.startedAt != null &&
    current.startedAt === snapshot.startedAt
  );
}

/**
 * Stops each `stop` row after re-checking its identity. `lookup(pid)` returns the process as it is
 * now (or null); `kill(pid)` stops exactly that pid. Returns what happened to each row.
 */
export function stopTargets(rows, { lookup, kill, self = new Set() }) {
  const outcomes = [];
  for (const row of rows) {
    if (!row.stop) {
      outcomes.push({ pid: row.pid, outcome: 'left running', reason: row.keep });
      continue;
    }
    if (self.has(row.pid)) {
      outcomes.push({ pid: row.pid, outcome: 'left running', reason: 'this process' });
      continue;
    }
    if (!sameProcess(row, lookup(row.pid))) {
      outcomes.push({
        pid: row.pid,
        outcome: 'skipped',
        reason: 'pid changed or exited since the snapshot',
      });
      continue;
    }
    try {
      kill(row.pid);
      outcomes.push({ pid: row.pid, outcome: 'stopped', reason: row.stop });
    } catch {
      outcomes.push({ pid: row.pid, outcome: 'skipped', reason: 'could not stop (already gone?)' });
    }
  }
  return outcomes;
}

function powershellJson(script) {
  const out = execFileSync('powershell', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
  if (!out) return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

const WIN_PROCESS_FIELDS =
  "Select-Object ProcessId, ParentProcessId, Name, CommandLine, WorkingSetSize, @{n='Created';e={ if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } }} | ConvertTo-Json -Compress";

function fromWindows(p) {
  return {
    pid: p.ProcessId,
    ppid: p.ParentProcessId,
    isNode: /^node(\.exe)?$/i.test(p.Name ?? ''),
    commandLine: p.CommandLine ?? '',
    memoryMb: Math.round((p.WorkingSetSize ?? 0) / 1048576),
    startedAt: p.Created ? Date.parse(p.Created) : null,
  };
}

function listWindowsProcesses() {
  return powershellJson(`Get-CimInstance Win32_Process | ${WIN_PROCESS_FIELDS}`).map(fromWindows);
}

function lookupWindowsProcess(pid) {
  const [p] = powershellJson(
    `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | ${WIN_PROCESS_FIELDS}`
  );
  return p ? fromWindows(p) : null;
}

/** pid -> listening TCP ports (Windows only). */
function listWindowsListeners() {
  const listeners = new Map();
  const rows = powershellJson(
    'Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object LocalPort, OwningProcess | ConvertTo-Json -Compress'
  );
  for (const { LocalPort, OwningProcess } of rows) {
    listeners.set(OwningProcess, [...(listeners.get(OwningProcess) ?? []), LocalPort]);
  }
  return listeners;
}

function listPosixProcesses(pid) {
  const args = pid
    ? ['-o', 'pid=,ppid=,etimes=,rss=,comm=,args=', '-p', String(pid)]
    : ['-eo', 'pid=,ppid=,etimes=,rss=,comm=,args='];
  let out = '';
  try {
    out = execFileSync('ps', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return [];
  }
  const now = Date.now();
  return out
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, p, ppid, elapsed, rss, comm, cmd]) => ({
      pid: Number(p),
      ppid: Number(ppid),
      isNode: path.basename(comm) === 'node',
      commandLine: cmd,
      memoryMb: Math.round(Number(rss) / 1024),
      // Rounded to 10 s so a second lookup of the same process compares equal.
      startedAt: Math.round((now - Number(elapsed) * 1000) / 10_000) * 10_000,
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

function killOne(pid) {
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' });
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
    (row.ports.join(',') || '-').padEnd(11),
    age.padStart(6),
    `${row.memoryMb} MB`.padStart(8),
    row.stop ? `  ORPHAN: ${row.stop}` : '',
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
  const windows = process.platform === 'win32';
  const processes = windows ? listWindowsProcesses() : listPosixProcesses();
  const lanes = listLanes();
  const roots = knownRoots();
  const rows = classifyProcesses(processes, {
    knownRoots: roots,
    paseoBases: paseoBasesFor(roots, os.homedir()),
    listeners: windows ? listWindowsListeners() : new Map(),
    lanes,
    now: Date.now(),
    olderThanMinutes: options.olderThanMinutes,
    exists: (dir) => fs.existsSync(dir),
  });

  console.info(`Playwright lanes in use: ${lanes.length}`);
  for (const { lane, port, holder } of lanes) {
    const who = holder
      ? `pid ${holder.pid}  ${path.basename(holder.worktree ?? '?')}  server port ${holder.serverPort ?? '-'}  since ${holder.startedAt}`
      : 'holder unknown';
    console.info(`  lane ${lane} (port ${port}): ${who}`);
  }
  console.info('');
  console.info(
    `${'PID'.padEnd(7)} ${'KIND'.padEnd(18)} ${'WORKTREE'.padEnd(34)} ${'PORTS'.padEnd(11)} ${'AGE'.padStart(6)} ${'MEMORY'.padStart(8)}`
  );
  for (const row of rows) console.info(formatRow(row));
  const totalMb = rows.reduce((sum, row) => sum + row.memoryMb, 0);
  const orphans = rows.filter((row) => row.stop);
  console.info(`\n${rows.length} process(es), ${totalMb} MB; ${orphans.length} orphan(s).`);

  if (!options.killOrphans) {
    if (orphans.length) console.info('Run `pnpm dev:cleanup --kill-orphans` to stop the orphans.');
    return;
  }
  const lookup = windows
    ? lookupWindowsProcess
    : (pid) => listPosixProcesses(pid).find((p) => p.pid === pid) ?? null;
  const outcomes = stopTargets(rows, {
    lookup,
    kill: killOne,
    self: new Set([process.pid, process.ppid]),
  });
  for (const { pid, outcome, reason } of outcomes) {
    const label = outcome === 'left running' ? 'not owned, left running' : outcome;
    console.info(`  ${pid}: ${label} (${reason})`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
