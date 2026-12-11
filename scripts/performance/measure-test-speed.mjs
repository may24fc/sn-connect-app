#!/usr/bin/env node
/**
 * Measures local test tooling wall time (not app latency; see docs/features/local-test-speed).
 *
 *   node scripts/performance/measure-test-speed.mjs <metric> [--runs 3] [--port 3950] [--label x]
 *
 * Metrics:
 *   server-cold / server-warm  start the Playwright web server, time the first HTTP response and the
 *                              first compile of the spec route, and sample the server tree's peak
 *                              working set. `-cold` deletes the dist dir first. Holds a Playwright
 *                              lane for the whole measurement, as a Playwright run would.
 *   spec-cold / spec-warm      wall time of one Playwright spec, which starts and stops its own server.
 *   vitest                     wall time of `vitest run` (full unit suite).
 *   vitest-related             wall time of `vitest related --run` on one shared helper, the
 *                              selection `pnpm test:affected` makes for a one-file change.
 *
 * Every invocation builds into its own dist dir (apps/web/.next-playwright-bench-<pid>), deleted
 * when it finishes, so a cold run never deletes a build that a real Playwright run, or another
 * harness invocation, is using.
 *
 * Every sample records free memory and the node process count. Results are appended as JSON lines to
 * <os tmpdir>/sn-connect-test-speed/results.jsonl and summarised as medians. Local only; refuses to run in CI.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const SPEC = 'e2e/marketing-report-platform-presets.spec.ts';
const SPEC_ROUTE = '/reports/new';
const isWindows = process.platform === 'win32';
// Per invocation: two harness runs in one checkout never share (or delete) each other's build.
const BENCH_DIST_DIR = `.next-playwright-bench-${process.pid}`;
const require = createRequire(import.meta.url);
const { acquirePlaywrightLane } = require('../playwright/local-lanes.js');

function parseArgs(argv) {
  const options = { metric: argv[0], runs: 3, port: '3950', label: 'run' };
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--runs') options.runs = Number(argv[++i]);
    else if (argv[i] === '--port') options.port = argv[++i];
    else if (argv[i] === '--label') options.label = argv[++i];
  }
  return options;
}

/** Free memory (MB) and node process count, the load context for each sample. */
function machineLoad() {
  let nodeCount = null;
  try {
    if (isWindows) {
      const out = execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          '(Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | Measure-Object).Count',
        ],
        { encoding: 'utf8' }
      );
      nodeCount = Number(out.trim());
    } else {
      const out = execFileSync('ps', ['-eo', 'comm'], { encoding: 'utf8' });
      nodeCount = out.split('\n').filter((line) => line.trim() === 'node').length;
    }
  } catch {
    nodeCount = null;
  }
  return { freeMb: Math.round(os.freemem() / 1048576), nodeCount };
}

/**
 * Records a spawned child's exit. Until `exit` is seen, libuv keeps the process handle open, so the
 * OS can't hand the pid to another process; after it, the pid may be reused at any time.
 */
export function trackExit(child) {
  const state = { exited: false };
  child.once('exit', () => {
    state.exited = true;
  });
  return state;
}

/**
 * Stops a server this harness spawned, but only while it is provably still alive. A server that
 * exited by itself (for example during the readiness wait) is left alone: its pid may now belong to
 * an unrelated process. Returns true when it stopped the server.
 */
export function stopOwnChild(child, state, { kill = killTree, log = console.info } = {}) {
  const alive = !state.exited && child.exitCode === null && child.signalCode === null;
  if (!alive) {
    log(`[measure-test-speed] Server pid ${child.pid} exited by itself; nothing to stop.`);
    return false;
  }
  kill(child.pid);
  return true;
}

function killTree(pid) {
  try {
    if (isWindows) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** Starts a PowerShell loop that prints the tree's working set (MB) every 2 s. */
function startMemorySampler(rootPid) {
  if (!isWindows) return { peak: () => null, stop: () => {} };
  const script = `
$root = ${rootPid}
while ($true) {
  $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, WorkingSetSize
  $ids = @($root); $i = 0
  while ($i -lt $ids.Count) { $p = $ids[$i]; $ids += @($all | Where-Object { $_.ParentProcessId -eq $p } | ForEach-Object { $_.ProcessId }); $i++ }
  $sum = ($all | Where-Object { $ids -contains $_.ProcessId } | Measure-Object WorkingSetSize -Sum).Sum
  [Console]::Out.WriteLine([int]($sum / 1MB))
  Start-Sleep -Seconds 2
}`;
  const sampler = spawn('powershell', ['-NoProfile', '-Command', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const samplerState = trackExit(sampler);
  let peakMb = 0;
  sampler.stdout.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      const value = Number(line.trim());
      if (Number.isFinite(value) && value > peakMb) peakMb = value;
    }
  });
  return {
    peak: () => peakMb,
    stop: () => stopOwnChild(sampler, samplerState, { log: () => {} }),
  };
}

/** Waits for a 2xx-4xx answer. A 5xx (for example a failed compile) is not "ready". */
async function waitForResponse(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: 'manual' });
      await response.arrayBuffer();
      if (response.status < 500) return response.status;
      lastStatus = response.status;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`no healthy response from ${url} within ${timeoutMs} ms (last ${lastStatus})`);
}

function distDir() {
  return path.join(process.cwd(), 'apps', 'web', BENCH_DIST_DIR);
}

async function measureServer(options, cold) {
  // This server starts outside Playwright, so take the lane here, before deleting anything.
  const lane = acquirePlaywrightLane({
    config: 'measure-test-speed',
    port: Number(options.port),
    env: { ...process.env },
    argv: ['test'],
  });
  if (cold) fs.rmSync(distDir(), { recursive: true, force: true });
  const started = Date.now();
  const server = spawn('node', ['scripts/playwright/start-playwright-web.js'], {
    env: { ...process.env, PLAYWRIGHT_WEB_PORT: options.port, NEXT_DIST_DIR: BENCH_DIST_DIR },
    stdio: 'ignore',
    detached: !isWindows,
  });
  const serverState = trackExit(server);
  const sampler = startMemorySampler(server.pid);
  try {
    const base = `http://localhost:${options.port}`;
    await waitForResponse(`${base}/login`, 300_000);
    const firstResponseMs = Date.now() - started;
    const routeStart = Date.now();
    await waitForResponse(`${base}${SPEC_ROUTE}`, 300_000);
    const routeCompileMs = Date.now() - routeStart;
    // Let the sampler catch the post-compile peak.
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    return { firstResponseMs, routeCompileMs, peakMb: sampler.peak() };
  } finally {
    sampler.stop();
    if (stopOwnChild(server, serverState))
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    lane?.release();
  }
}

function runCommand(command, args, env) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
      shell: isWindows,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on('exit', (code) => resolve({ wallMs: Date.now() - started, exitCode: code, stderr }));
  });
}

// The spec run takes its own lane in playwright.config.ts; deleting this invocation's dist dir first
// cannot disturb another run, so the measurement keeps the real lane cost.
async function measureSpec(options, cold) {
  if (cold) fs.rmSync(distDir(), { recursive: true, force: true });
  const result = await runCommand('pnpm', ['exec', 'playwright', 'test', SPEC, '--reporter=line'], {
    PLAYWRIGHT_WEB_PORT: options.port,
    NEXT_DIST_DIR: BENCH_DIST_DIR,
  });
  return { wallMs: result.wallMs, exitCode: result.exitCode };
}

// A widely imported helper, so the related selection is realistic rather than trivially small.
const RELATED_FILE = 'apps/web/src/lib/api/route.ts';

async function measureVitestRelated() {
  const result = await runCommand(
    'pnpm',
    ['exec', 'vitest', 'related', '--run', '--reporter=dot', RELATED_FILE],
    {}
  );
  return { wallMs: result.wallMs, exitCode: result.exitCode };
}

async function measureVitest() {
  const result = await runCommand('pnpm', ['exec', 'vitest', 'run', '--reporter=dot'], {});
  return { wallMs: result.wallMs, exitCode: result.exitCode };
}

function median(values) {
  const sorted = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function main() {
  if (process.env.CI) throw new Error('measure-test-speed is local-only');
  const options = parseArgs(process.argv.slice(2));
  const metrics = {
    'server-cold': () => measureServer(options, true),
    'server-warm': () => measureServer(options, false),
    'spec-cold': () => measureSpec(options, true),
    'spec-warm': () => measureSpec(options, false),
    vitest: () => measureVitest(),
    'vitest-related': () => measureVitestRelated(),
  };
  const measure = metrics[options.metric];
  if (!measure) throw new Error(`metric must be one of: ${Object.keys(metrics).join(', ')}`);

  // Not test-results/: Playwright empties that directory at the start of every run.
  const outFile = path.join(os.tmpdir(), 'sn-connect-test-speed', 'results.jsonl');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const samples = [];
  for (let run = 1; run <= options.runs; run += 1) {
    const loadBefore = machineLoad();
    const result = await measure();
    const sample = {
      label: options.label,
      metric: options.metric,
      run,
      at: new Date().toISOString(),
      loadBefore,
      ...result,
    };
    samples.push(sample);
    fs.appendFileSync(outFile, `${JSON.stringify(sample)}\n`);
    console.info(JSON.stringify(sample));
  }
  const keys = Object.keys(samples[0]).filter((key) => typeof samples[0][key] === 'number');
  const summary = Object.fromEntries(
    keys.filter((key) => key !== 'run').map((key) => [key, median(samples.map((s) => s[key]))])
  );
  summary.freeMbMedian = median(samples.map((s) => s.loadBefore.freeMb));
  summary.nodeCountMedian = median(samples.map((s) => s.loadBefore.nodeCount));
  console.info(`MEDIAN ${options.label} ${options.metric} ${JSON.stringify(summary)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main()
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(() => fs.rmSync(distDir(), { recursive: true, force: true }));
}
