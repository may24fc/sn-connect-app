#!/usr/bin/env node
/**
 * Runs only the unit tests related to the current change set (`pnpm test:affected`).
 *
 * Changed files = committed since the merge base with origin/main (falls back to main), plus
 * staged, unstaged and untracked files. Then:
 *   - Vitest config, test setup, any package.json, the lockfile or a tsconfig changed → full run;
 *   - otherwise `vitest related --run <changed source files>`;
 *   - nothing relevant changed → no run.
 *
 *   pnpm test:affected               run
 *   pnpm test:affected --dry-run     print the plan only
 *   pnpm test:affected -- --reporter=dot   extra args go to vitest
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const FULL_RUN_TRIGGERS = [
  /^vitest\.config\.[cm]?[jt]s$/,
  /^tests\/setup(\.[cm]?[jt]sx?|\/)/,
  /(^|\/)package\.json$/,
  /^pnpm-lock\.yaml$/,
  /(^|\/)tsconfig[^/]*\.json$/,
];
const SOURCE_FILE = /\.(c|m)?(t|j)sx?$/;
// Outside the root Vitest suite: apps/www has its own (`pnpm test:www`), e2e and rls have theirs.
const OUTSIDE_SUITE = [/^apps\/www\//, /^e2e\//, /^tests\/rls\//, /(^|\/)node_modules\//];

/**
 * Decides what to run. `exists` filters out deleted files, which `vitest related` can't take.
 * Returns `{ mode: 'full' | 'related' | 'none', files, reason }`.
 */
export function planAffectedRun(changedFiles, exists = (file) => fs.existsSync(file)) {
  const files = [...new Set(changedFiles.map((f) => f.trim().replace(/\\/g, '/')).filter(Boolean))];
  const trigger = files.find((file) => FULL_RUN_TRIGGERS.some((pattern) => pattern.test(file)));
  if (trigger) return { mode: 'full', files: [], reason: `${trigger} changed` };
  const related = files.filter(
    (file) =>
      SOURCE_FILE.test(file) && !OUTSIDE_SUITE.some((pattern) => pattern.test(file)) && exists(file)
  );
  if (related.length === 0) {
    return { mode: 'none', files: [], reason: 'no unit-test-relevant files changed' };
  }
  return { mode: 'related', files: related, reason: `${related.length} changed source file(s)` };
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function lines(text) {
  return text.split('\n').filter(Boolean);
}

/** Changed files, or null when no merge base can be found (the caller then runs everything). */
function collectChangedFiles() {
  let base = null;
  for (const ref of ['origin/main', 'main']) {
    try {
      base = git(['merge-base', ref, 'HEAD']).trim();
      break;
    } catch {
      // Try the next ref.
    }
  }
  if (!base) return null;
  return [
    ...lines(git(['diff', '--name-only', `${base}...HEAD`])),
    ...lines(git(['diff', '--name-only', 'HEAD'])),
    ...lines(git(['ls-files', '--others', '--exclude-standard'])),
  ];
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const passThrough = argv.filter((arg) => arg !== '--dry-run' && arg !== '--');

  const changed = collectChangedFiles();
  const plan = changed
    ? planAffectedRun(changed)
    : { mode: 'full', files: [], reason: 'no merge base with origin/main or main' };

  console.info(`[test:affected] ${plan.mode}: ${plan.reason}`);
  for (const file of plan.files) console.info(`  ${file}`);
  if (dryRun || plan.mode === 'none') return;

  const require = createRequire(import.meta.url);
  const vitestBin = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  const vitestArgs =
    plan.mode === 'full'
      ? ['run', ...passThrough]
      : ['related', '--run', ...plan.files, ...passThrough];
  // Run vitest through node directly: no shell, so long file lists and odd paths pass intact.
  const result = spawnSync(process.execPath, [vitestBin, ...vitestArgs], { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
