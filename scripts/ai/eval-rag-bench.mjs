#!/usr/bin/env node
// The fictional RAG benchmark against the LOCAL Supabase stack: `pnpm eval:rag:bench -- <flags>`.
//   --estimate                 requests, tokens and $ per mode; no network, no database
//   --seed / --reset           seed (idempotent) or delete the bench rows in the local database
//   --retrieval-only           real embed, search, intent and planner; stub answers; no judge
//   (default)                  full turn + judge          --calibrate   judge on calibration.json
//   --judge-runs=2  --offline  --debug-text  --update-baseline  --limit=N
//   --resume=<ts>              continue a full run from scratch/eval/rag-bench/checkpoint-<ts>/
//                              (only a --debug-text checkpoint; same lock, seed, judge and questions)
//   --calibrate --resume=<ts>  re-score calibration-raw-<ts>.json with today's scoring (no calls)
//   --rescore                  with --resume: recompute reused judgements from their stored raw
//                              verdicts with the current post-checks (no model calls for them)
//   --recovered-manifest       with --rescore, for a legacy checkpoint with no stored manifest:
//                              rebuild it from the checkpoint's evidence (consistency-checked)
// Spends OpenAI credit in every mode but --estimate and --reset. Reads OPENAI_API_KEY from the
// shell or apps/web/.env.local. Writes scores only, to scratch/eval/rag-bench/ (and the committed
// baseline with --update-baseline). `--debug-text` (refused in CI) also writes step text from the
// fictional corpus to a separate scratch file. Full runs checkpoint as they go and stop starting
// new work after 100 minutes (RAG_BENCH_WALL_MS overrides), writing partial scores.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const value = (flag) => args.find((arg) => arg.startsWith(`${flag}=`))?.split('=')[1];
// The official OpenAI endpoint only: refuse any OPENAI_* base URL / host / endpoint / proxy override
// (the production clients would otherwise follow OPENAI_BASE_URL). Names only; values never printed.
const endpointOverride =
  /^OPENAI_(?:[A-Z0-9]+_)*(?:BASE|BASE_URL|API_BASE|HOST|ENDPOINT|URL|PROXY)$/;
if (
  Object.keys(process.env).some(
    (name) => endpointOverride.test(name.toUpperCase()) && (process.env[name] ?? '').trim() !== ''
  )
) {
  console.error('OpenAI endpoint overrides are refused: unset the OPENAI_* base URL variables.');
  process.exit(1);
}
// A recovered manifest is a rescore aid only: it never publishes a baseline (checked first).
if (has('--recovered-manifest') && has('--update-baseline')) {
  console.error(
    'input refused: recovered_manifest_baseline (--update-baseline with --recovered-manifest).'
  );
  process.exit(1);
}
const ci = process.env.CI;
const inCi = ci !== undefined && ci !== '' && ci !== '0' && ci !== 'false';

const modes = [
  ['--estimate', 'estimate'],
  ['--seed', 'seed'],
  ['--reset', 'reset'],
  ['--retrieval-only', 'retrieval'],
  ['--calibrate', 'calibrate'],
].filter(([flag]) => has(flag));
if (modes.length > 1) {
  console.error('Pass at most one of --estimate, --seed, --reset, --retrieval-only, --calibrate.');
  process.exit(1);
}
const mode = modes[0]?.[1] ?? 'full';
const debugText = has('--debug-text');
if (debugText && inCi) {
  console.error('--debug-text is never allowed in CI.');
  process.exit(1);
}
if (inCi && mode !== 'estimate') {
  console.error('rag-bench runs against the local database only, never in CI.');
  process.exit(1);
}
const judgeRuns = value('--judge-runs') ?? '1';
if (judgeRuns !== '1' && judgeRuns !== '2') {
  console.error('--judge-runs must be 1 or 2.');
  process.exit(1);
}
const resume = value('--resume') ?? '';
if (resume && !/^[0-9TZ-]{10,40}$/.test(resume)) {
  console.error('--resume takes the checkpoint timestamp, e.g. --resume=2026-12-14T08-00-00-000Z.');
  process.exit(1);
}
const calibrateResume = Boolean(resume) && mode === 'calibrate';
if (resume && !calibrateResume && (mode !== 'full' || !debugText)) {
  console.error('--resume continues a full run and needs --debug-text (re-judging needs text).');
  process.exit(1);
}
if (has('--recovered-manifest') && !has('--rescore')) {
  console.error('--recovered-manifest applies to --rescore only.');
  process.exit(1);
}
if (has('--rescore') && !resume) {
  console.error('--rescore needs --resume=<ts>.');
  process.exit(1);
}
const limit = value('--limit') ?? '0';
if (!/^\d+$/.test(limit)) {
  console.error('--limit must be a whole number.');
  process.exit(1);
}

// Only the flags turn these on; inherited values never do.
const env = {
  ...process.env,
  RAG_BENCH_MODE: mode,
  RAG_BENCH_JUDGE_RUNS: judgeRuns,
  RAG_BENCH_OFFLINE: has('--offline') ? '1' : '0',
  RAG_BENCH_DEBUG_TEXT: debugText ? '1' : '0',
  RAG_BENCH_UPDATE_BASELINE: has('--update-baseline') ? '1' : '0',
  RAG_BENCH_LIMIT: limit,
  RAG_BENCH_ESTIMATE_FOR: value('--for') ?? 'all',
  RAG_BENCH_RESUME: resume,
  RAG_BENCH_RESCORE: has('--rescore') ? '1' : '0',
  RAG_BENCH_MANIFEST: has('--recovered-manifest') ? 'recovered' : 'seeded',
  // Text output needs this AND --debug-text; a bare RAG_BENCH_DEBUG_TEXT never enables it.
  RAG_BENCH_LAUNCHED: '1',
};
if (debugText)
  console.warn('WARNING: --debug-text writes step text (fictional corpus) under scratch/.');

if (!['estimate', 'reset'].includes(mode) && !env.OPENAI_API_KEY) {
  const file = path.join(root, 'apps/web/.env.local');
  if (existsSync(file)) {
    const match = readFileSync(file, 'utf8').match(/^OPENAI_API_KEY=(.*)$/m);
    if (match?.[1]) env.OPENAI_API_KEY = match[1].trim().replace(/^["']|["']$/g, '');
  }
}

const result = spawnSync(
  'pnpm',
  [
    'exec',
    'vitest',
    'run',
    '--config',
    'vitest.eval.config.ts',
    '--testTimeout=7200000',
    '--reporter=verbose',
    'tests/eval/rag-bench/bench.eval.ts',
  ],
  { cwd: root, env, stdio: 'inherit', shell: process.platform === 'win32' }
);
// A launch failure gets a fixed message; nothing from the environment is ever printed.
if (result.error) {
  console.error('The RAG bench could not be started.');
  process.exit(1);
}
process.exit(result.status ?? 1);
