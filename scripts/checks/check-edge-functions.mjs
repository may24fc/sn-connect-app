/**
 * Type-checks the Supabase edge functions (run in CI and via `pnpm check:edge`).
 *
 * Edge functions run on Deno, so the Node-based `pnpm typecheck` never sees them. This runs
 * `deno check index.ts` from inside each `supabase/functions/<name>/` directory, so that
 * function's own `deno.json` (or the root `supabase/functions/deno.json`) applies, and counts the
 * `TS\d+` diagnostics.
 *
 * Functions that predate the check are listed with their error count in
 * scripts/checks/edge-functions-baseline.json. A function may never exceed its count, and a
 * function with no entry starts at zero. When you fix errors, lower the count (or remove the
 * entry): a count that dropped without the baseline following also fails, so it only goes down.
 *
 *   pnpm check:edge                      # functions changed since origin/main
 *   BASE=<ref> pnpm check:edge           # compare against another base
 *   pnpm check:edge -- --all             # every function
 *   pnpm check:edge -- --update-baseline # re-measure every function and rewrite the baseline
 *
 * A change under `supabase/functions/_shared/` or to a top-level file there (the root deno.json)
 * checks every function. Without `deno` on PATH the check is skipped locally and fails in CI
 * (`GITHUB_ACTIONS`). `--no-lock` keeps `deno.lock` files out of the tree.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FUNCTIONS_PATH = 'supabase/functions';
const functionsDir = path.join(rootDir, FUNCTIONS_PATH);
const baselinePath = path.join(rootDir, 'scripts', 'checks', 'edge-functions-baseline.json');
const args = new Set(process.argv.slice(2));
const updateBaseline = args.has('--update-baseline');
const checkAll = args.has('--all') || updateBaseline;
const base = process.env.BASE || 'origin/main';
const inCI = Boolean(process.env.GITHUB_ACTIONS);

function listFunctions() {
  return fs
    .readdirSync(functionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !/^[_.]/.test(entry.name))
    .filter((entry) => fs.existsSync(path.join(functionsDir, entry.name, 'index.ts')))
    .map((entry) => entry.name)
    .sort();
}

function selectFunctions(all) {
  if (checkAll) return all;
  let output;
  try {
    output = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`, '--', FUNCTIONS_PATH], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    console.warn(`check:edge could not diff against ${base}; checking every function.`);
    return all;
  }
  const changed = output
    .split('\n')
    .filter(Boolean)
    .map((file) => file.slice(FUNCTIONS_PATH.length + 1));
  // Shared code and the root import map affect every function.
  if (changed.some((file) => !file.includes('/') || file.startsWith('_'))) return all;
  const names = new Set(changed.map((file) => file.split('/')[0]));
  return all.filter((name) => names.has(name));
}

function hasDeno() {
  return spawnSync('deno --version', { shell: true, stdio: 'ignore' }).status === 0;
}

/** Runs `deno check` inside the function directory and counts its TypeScript diagnostics. */
function checkFunction(name) {
  // One quoted command string with `shell: true` (Windows-safe, as in precheck.mjs).
  const result = spawnSync('deno check --no-lock "index.ts"', {
    cwd: path.join(functionsDir, name),
    shell: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1' },
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  const count = (output.match(/^\s*TS\d+ \[ERROR\]/gm) ?? []).length;
  // A non-zero exit without a TS diagnostic is a failure to check (for example an unreachable
  // import), not a clean function.
  return { count, output, didNotRun: result.status !== 0 && count === 0 };
}

const all = listFunctions();
if (updateBaseline && !hasDeno()) {
  console.error('check:edge --update-baseline needs deno on PATH.');
  process.exit(1);
}
const selected = selectFunctions(all);

if (selected.length === 0) {
  console.info(`check:edge: no edge function changes since ${base}; nothing to check.`);
  process.exit(0);
}
if (!hasDeno()) {
  if (inCI) {
    console.error('check:edge FAILED: deno is not on PATH (add denoland/setup-deno to the job).');
    process.exit(1);
  }
  console.info('check:edge skipped: deno is not on PATH (CI runs this check).');
  process.exit(0);
}

console.info(`check:edge: type-checking ${selected.length} of ${all.length} function(s).`);
const measured = new Map(selected.map((name) => [name, checkFunction(name)]));

if (updateBaseline) {
  const broken = [...measured].filter(([, result]) => result.didNotRun).map(([name]) => name);
  if (broken.length > 0) {
    console.error(`deno check failed without TS diagnostics for: ${broken.join(', ')}`);
    process.exit(1);
  }
  const counts = Object.fromEntries(
    [...measured]
      .filter(([, result]) => result.count > 0)
      .map(([name, result]) => [name, result.count])
  );
  fs.writeFileSync(baselinePath, `${JSON.stringify({ functions: counts }, null, 2)}\n`);
  console.info(
    `Wrote ${Object.keys(counts).length} function(s) with errors to ${path.relative(rootDir, baselinePath)}`
  );
  process.exit(0);
}

const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')).functions;
const errors = [];
const stale = [];

for (const [name, result] of measured) {
  const allowed = baseline[name] ?? 0;
  if (result.didNotRun) {
    errors.push(`${name}: deno check failed without TS diagnostics\n${result.output}`);
  } else if (result.count > allowed) {
    errors.push(`${name}: ${result.count} error(s), ${allowed} allowed\n${result.output}`);
  } else if (result.count < allowed) {
    stale.push(`${name}: now ${result.count}, baseline says ${allowed}`);
  }
}
// Only a full run can tell that a baseline entry points at a function that is gone.
if (selected.length === all.length) {
  for (const name of Object.keys(baseline)) {
    if (!all.includes(name)) stale.push(`${name}: function no longer exists`);
  }
}

if (errors.length > 0) {
  console.error('Edge function type errors above the baseline (deno check):\n');
  console.error(`  ${errors.join('\n\n  ')}`);
}
if (stale.length > 0) {
  console.error(
    '\nErrors were fixed. Lower or delete these entries in scripts/checks/edge-functions-baseline.json (or run pnpm check:edge -- --update-baseline):\n'
  );
  console.error(`  ${stale.join('\n  ')}`);
}
if (errors.length > 0 || stale.length > 0) process.exit(1);
console.info(
  `check:edge passed (${selected.length} function(s), ${Object.keys(baseline).length} in the baseline).`
);
