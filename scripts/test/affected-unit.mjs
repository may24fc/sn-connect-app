#!/usr/bin/env node
/**
 * Runs only the unit tests related to the current change set (`pnpm test:affected`).
 *
 * Changed files = committed since the merge base with origin/main (falls back to main), plus
 * staged, unstaged and untracked files. Then:
 *   - Vitest config, test setup, any package.json, the lockfile or a tsconfig changed → full run;
 *   - otherwise `vitest related --run <changed source files> <tests that read them>`, where
 *     "tests that read them" are tests that read files from disk or run scripts as subprocesses,
 *     which the import graph can't see: an explicit map (FILE_READING_TESTS) plus any test whose
 *     text names the changed file's repo path;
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
const IN_SUITE_TEST = /\.(test|spec)\.tsx?$/;
const EXCLUDED_TESTS = [/(^|\/)playwright\//, /(^|\/)e2e\//, /(^|\/)dist\//];

/**
 * Tests that read files from disk or run scripts as subprocesses, keyed by what they read. The
 * import graph behind `vitest related` can't see these. Keep in sync when adding such a test.
 */
export const FILE_READING_TESTS = [
  { reads: /^supabase\/migrations\//, test: 'tests/migrations/privileged-policy-parity.test.ts' },
  { reads: /^scripts\/ui\//, test: 'tests/scripts/ui-guard.test.ts' },
  { reads: /^apps\/web\/src\/.*\.tsx$/, test: 'tests/components/uhp-modern-selects.test.ts' },
  { reads: /^apps\/web\/src\//, test: 'tests/lib/optimistic-mutation-contract.test.ts' },
  {
    reads:
      /^(apps\/(?!www\/)|packages\/|scripts\/|supabase\/functions\/|n8n\/|\.github\/workflows\/)/,
    test: 'tests/lib/ai-model-ids.test.ts',
  },
  { reads: /^scripts\/playwright\//, test: 'tests/scripts/local-test-speed/local-lanes.test.ts' },
  // Loaded by path into a worker thread (and by next.config.ts tracing), not imported.
  {
    reads: /^apps\/web\/src\/lib\/docx\/docx-extract-worker\.cjs$/,
    test: 'tests/lib/docx-extract.test.ts',
  },
  {
    reads: /^apps\/web\/src\/lib\/docx\/docx-extract-worker\.cjs$/,
    test: 'tests/api/ai-sources-upload-route.test.ts',
  },
];

function isSuiteTest(file) {
  return (
    IN_SUITE_TEST.test(file) &&
    !OUTSIDE_SUITE.some((pattern) => pattern.test(file)) &&
    !EXCLUDED_TESTS.some((pattern) => pattern.test(file))
  );
}

/** Tests that read a changed file: from the map, or because their text names its repo path. */
export function fileReadingTests(files, testSources = new Map()) {
  const tests = new Set();
  for (const file of files) {
    for (const { reads, test } of FILE_READING_TESTS) if (reads.test(file)) tests.add(test);
    if (isSuiteTest(file)) continue;
    for (const [test, source] of testSources) if (source.includes(file)) tests.add(test);
  }
  return [...tests];
}

/**
 * Decides what to run. `exists` filters out deleted files, which `vitest related` can't take;
 * `testSources` (test path → text) finds tests that name a changed file.
 * Returns `{ mode: 'full' | 'related' | 'none', files, tests, reason }`.
 */
export function planAffectedRun(
  changedFiles,
  exists = (file) => fs.existsSync(file),
  testSources = new Map()
) {
  const files = [...new Set(changedFiles.map((f) => f.trim().replace(/\\/g, '/')).filter(Boolean))];
  const trigger = files.find((file) => FULL_RUN_TRIGGERS.some((pattern) => pattern.test(file)));
  if (trigger) return { mode: 'full', files: [], tests: [], reason: `${trigger} changed` };
  const related = files.filter(
    (file) =>
      SOURCE_FILE.test(file) && !OUTSIDE_SUITE.some((pattern) => pattern.test(file)) && exists(file)
  );
  const tests = fileReadingTests(files, testSources).filter(
    (test) => !related.includes(test) && exists(test)
  );
  if (related.length === 0 && tests.length === 0) {
    return { mode: 'none', files: [], tests: [], reason: 'no unit-test-relevant files changed' };
  }
  const reason = [
    `${related.length} changed source file(s)`,
    tests.length ? `${tests.length} test(s) that read changed files` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return { mode: 'related', files: related, tests, reason };
}

function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/** `git -z` output: NUL-separated, so paths with spaces, quotes or newlines pass intact. */
function nulSeparated(text) {
  return text.split('\0').filter(Boolean);
}

/** Changed files, or null when no merge base can be found (the caller then runs everything). */
export function collectChangedFiles(cwd = process.cwd()) {
  let base = null;
  for (const ref of ['origin/main', 'main']) {
    try {
      base = git(['merge-base', ref, 'HEAD'], cwd).trim();
      break;
    } catch {
      // Try the next ref.
    }
  }
  if (!base) return null;
  return [
    ...nulSeparated(git(['diff', '--name-only', '-z', `${base}...HEAD`], cwd)),
    ...nulSeparated(git(['diff', '--name-only', '-z', 'HEAD'], cwd)),
    ...nulSeparated(git(['ls-files', '-z', '--others', '--exclude-standard'], cwd)),
  ];
}

/** Text of every in-suite test file, for the "names the changed file" scan. */
function loadTestSources() {
  const files = nulSeparated(git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']));
  const sources = new Map();
  for (const file of files.filter(isSuiteTest)) {
    try {
      sources.set(file, fs.readFileSync(file, 'utf8'));
    } catch {
      // Deleted in the working tree.
    }
  }
  return sources;
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const passThrough = argv.filter((arg) => arg !== '--dry-run' && arg !== '--');

  const changed = collectChangedFiles();
  const plan = changed
    ? planAffectedRun(changed, undefined, loadTestSources())
    : { mode: 'full', files: [], tests: [], reason: 'no merge base with origin/main or main' };

  console.info(`[test:affected] ${plan.mode}: ${plan.reason}`);
  for (const file of plan.files) console.info(`  ${file}`);
  for (const test of plan.tests) console.info(`  ${test} (reads changed files)`);
  if (dryRun || plan.mode === 'none') return;

  const require = createRequire(import.meta.url);
  const vitestBin = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  const vitestArgs =
    plan.mode === 'full'
      ? ['run', ...passThrough]
      : ['related', '--run', ...plan.files, ...plan.tests, ...passThrough];
  // Run vitest through node directly: no shell, so long file lists and odd paths pass intact.
  const result = spawnSync(process.execPath, [vitestBin, ...vitestArgs], { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
