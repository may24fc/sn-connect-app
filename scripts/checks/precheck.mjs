/**
 * `pnpm precheck`: the CI "Code Quality" checks, as one command.
 *
 * CI runs this same script, so a local pass means the Code Quality job passes, and nobody has to
 * remember the individual commands. Run it before every push.
 *
 *   pnpm precheck               # all checks against origin/main
 *   pnpm precheck --fix         # apply Biome's safe fixes (format, import order) first
 *   pnpm precheck --typecheck   # also run `pnpm typecheck` (slow; CI runs it as its own step)
 *   BASE=<ref> pnpm precheck    # compare against another base
 *
 * Every step runs even after a failure, so one run shows every problem. Decide pass or fail from
 * the exit code or the last line (`precheck: PASSED` / `precheck: FAILED (...)`), never from
 * trimmed output. Checks cover committed changes (`<base>...HEAD`); commit before running.
 *
 * The `edge-functions` step type-checks changed `supabase/functions/**` with deno. Without deno
 * on PATH it prints a skip line and passes, so install deno to get the same result as CI.
 */
import { execFileSync, spawnSync } from 'node:child_process';

const args = new Set(process.argv.slice(2));
const fix = args.has('--fix');
const withTypecheck = args.has('--typecheck');
const base = process.env.BASE || 'origin/main';
const isWindows = process.platform === 'win32';
const BIOME_GLOBS = ['*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs', '*.json', '*.css'];
const CHUNK = 40; // keep Windows command lines well under their length limit

function git(gitArgs) {
  return execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Runs a command with live output and returns its exit status (`pnpm` needs a shell on Windows). */
function run(command, commandArgs, env = {}) {
  const options = { stdio: 'inherit', env: { ...process.env, ...env } };
  // On Windows, pass one quoted command string: passing an args array together with
  // `shell: true` triggers Node's DEP0190 warning, which would print after the verdict line.
  const result = isWindows
    ? spawnSync([command, ...commandArgs.map((arg) => `"${arg}"`)].join(' '), {
        ...options,
        shell: true,
      })
    : spawnSync(command, commandArgs, options);
  return result.status ?? 1;
}

function changedFiles(filter) {
  const output = git([
    'diff',
    '--name-only',
    `--diff-filter=${filter}`,
    `${base}...HEAD`,
    '--',
    ...BIOME_GLOBS,
  ]);
  return output.split('\n').filter(Boolean);
}

function inChunks(files, fn) {
  let status = 0;
  for (let i = 0; i < files.length; i += CHUNK) {
    status = Math.max(status, fn(files.slice(i, i + CHUNK)));
  }
  return status;
}

try {
  git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
} catch {
  console.error(`precheck: FAILED (base ${base} not found; run \`git fetch origin\` or set BASE)`);
  process.exit(2);
}
if (git(['status', '--porcelain', '--untracked-files=no']).trim()) {
  console.warn(
    '[precheck] Uncommitted changes are not checked; commit first for an accurate result.'
  );
}

const added = changedFiles('A');
const modified = changedFiles('M');

if (fix && added.length + modified.length > 0) {
  console.info('\n[precheck] Applying Biome safe fixes to changed files...');
  inChunks([...added, ...modified], (files) =>
    run('pnpm', ['exec', 'biome', 'check', '--write', '--no-errors-on-unmatched', ...files])
  );
  if (git(['status', '--porcelain', '--untracked-files=no']).trim()) {
    console.warn('[precheck] --fix changed files: review and commit them, then rerun precheck.');
  }
}

// Each step: [name, blocking, run]. Non-blocking steps warn, matching CI.
const steps = [
  [
    'biome-added',
    true,
    () =>
      added.length === 0
        ? 0
        : inChunks(added, (files) =>
            run('pnpm', ['exec', 'biome', 'ci', '--no-errors-on-unmatched', ...files])
          ),
  ],
  [
    'biome-modified',
    false,
    () =>
      run('pnpm', [
        'exec',
        'biome',
        'ci',
        '--changed',
        `--since=${base}`,
        '--no-errors-on-unmatched',
        '--diagnostic-level=error',
      ]),
  ],
  ['e2e-hygiene', true, () => run('pnpm', ['e2e:hygiene'])],
  // The guard's baseline may only go down, measured against the same base as the other checks.
  ['ui-guard', true, () => run('pnpm', ['ui:guard'], { UI_GUARD_BASE_REF: base })],
  ['credentials', true, () => run('pnpm', ['check:credentials'], { BASE: base })],
  // Skips with a notice when deno is not installed. CI runs this check in its own job, which
  // installs deno, so the Code Quality job leaves it out.
  [
    'edge-functions',
    true,
    () => (process.env.GITHUB_ACTIONS ? 0 : run('pnpm', ['check:edge'], { BASE: base })),
  ],
];
if (withTypecheck) {
  steps.push([
    'typecheck',
    true,
    () => run('pnpm', ['typecheck'], { NODE_OPTIONS: '--max-old-space-size=4096' }),
  ]);
}

const failed = [];
const warned = [];
for (const [name, blocking, step] of steps) {
  console.info(`\n[precheck] ${name}`);
  if (step() !== 0) (blocking ? failed : warned).push(name);
}

console.info(
  `\n[precheck] base ${base}; ${added.length} added and ${modified.length} modified Biome files`
);
if (warned.length) {
  console.warn(`[precheck] warnings (pre-existing backlog, not blocking): ${warned.join(', ')}`);
  if (process.env.GITHUB_ACTIONS) {
    console.info(
      `::warning::precheck warnings (not blocking): ${warned.join(', ')}. See this step's log.`
    );
  }
}
if (failed.length) {
  if (failed.includes('biome-added')) {
    console.error('[precheck] Hint: run pnpm precheck --fix, then commit');
  }
  // Keep the verdict as the very last line.
  console.error(`precheck: FAILED (${failed.join(', ')})`);
  process.exit(1);
}
console.info('precheck: PASSED');
