#!/usr/bin/env node
/**
 * Lists the dev and test servers that this repo and its worktrees left running. List-only: nothing
 * in this repo terminates processes automatically. For each likely orphan it prints the exact
 * command a human can run to stop that one process.
 *
 *   pnpm dev:cleanup                    list (orphans: older than 60 min)
 *   pnpm dev:cleanup --older-than 30
 *
 * Listed: node processes that are `next dev`, `next start`, Next's server child,
 * `start-playwright-web.js`, or a Playwright runner, whose own command line is inside the main
 * checkout or a sibling worktree. Wrappers whose command line carries no path are listed under a
 * worktree inferred from a parent or child created before them, for display only.
 *
 * Likely orphan, decided only from the process's own evidence, never from ancestry:
 *   - its own command line contains the worktree's absolute path, and
 *   - the worktree directory is gone, or the process's own port (its `--port` argument or the port it
 *     is listening on) is one of that worktree's derived Playwright ports, no Playwright runner runs
 *     in that worktree, no lane names it, and it is older than --older-than minutes, and
 *   - it does not listen on, or take, port 3000 or 3001 (the `pnpm dev` / `pnpm dev:web` servers).
 * Before running a printed command, check the pid is still that process: pids are reused.
 *
 * Windows uses PowerShell `Get-CimInstance Win32_Process` and `Get-NetTCPConnection`; elsewhere `ps`
 * (no listening-port data, so live-worktree servers count only by their `--port` argument).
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
 * Whether a row is a likely orphan, decided only from the process's own evidence: its own command
 * line names the worktree, and its own `--port` or listening port is a Playwright port there.
 */
function decide(row, ageMinutes, context) {
  if (!row.ownWorktree) return { keep: 'not owned: worktree inferred from a parent or child' };
  const ports = [...new Set([parsePort(row.commandLine), ...row.listening].filter(Boolean))];
  if (ports.some((port) => PROTECTED_PORTS.has(port)))
    return { keep: 'dev server port (3000/3001)' };
  if (!context.exists(row.ownWorktree)) return { orphan: 'worktree directory is gone' };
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
    orphan: `Playwright server on port ${playwrightPort}, no lane or runner, older than ${limit} min`,
  };
}

function startedNoLater(a, b) {
  return a.startedAt != null && b.startedAt != null && a.startedAt <= b.startedAt;
}

/**
 * Fills in the worktree and port of rows whose command line carries no path (wrappers, the start
 * script) from a parent or child. For display only; never used to decide whether a process is an orphan.
 */
function inferDisplayWorktrees(rows, byPid) {
  // Walks up through unlisted processes (cmd.exe) to the nearest listed ancestor. A link counts only
  // if the parent was created no later than the child: a dead parent's pid may since belong to an
  // unrelated, newer process.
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
 * Turns raw processes into report rows, each with an `orphan` reason or null. Pure: every input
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
    const { orphan = null, keep = null } = decide(row, ageMinutes, context);
    result.push({ ...row, ports: ownPorts, ageMinutes, orphan, keep });
  }
  return result.sort((a, b) => (a.worktree ?? '').localeCompare(b.worktree ?? '') || a.pid - b.pid);
}

/** The command a human can run to stop exactly this one process (never a process tree). */
export function killCommand(pid, platform = process.platform) {
  return platform === 'win32' ? `taskkill /PID ${pid} /F` : `kill ${pid}`;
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

function listPosixProcesses() {
  const args = ['-eo', 'pid=,ppid=,etimes=,rss=,comm=,args='];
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
    row.orphan ? `  ORPHAN: ${row.orphan}` : '',
  ].join(' ');
}

function parseArgs(argv) {
  const options = { olderThanMinutes: 60 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--kill-orphans') {
      throw new Error(
        '--kill-orphans was removed: dev:cleanup only lists. Run the printed command for each orphan yourself.'
      );
    }
    if (argv[i] === '--older-than') options.olderThanMinutes = Number(argv[++i]);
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
  const orphans = rows.filter((row) => row.orphan);
  console.info(`\n${rows.length} process(es), ${totalMb} MB; ${orphans.length} likely orphan(s).`);
  if (orphans.length === 0) return;
  console.info(
    '\nTo stop a likely orphan, first check the pid is still the process listed above (pids are reused), then run:'
  );
  for (const row of orphans) {
    console.info(
      `  ${killCommand(row.pid)}    # ${row.kind}, ${path.basename(row.worktree)}: ${row.orphan}`
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
