#!/usr/bin/env node
// Runs the live unified RAG eval: `pnpm eval:rag:live` (spends OpenAI credit),
// or `pnpm eval:rag:live -- --estimate` to print the request estimate only. Add `--multiturn` to
// run only the multi-turn cases and multi-turn probes (its estimate: `-- --multiturn --estimate`).
// Reads OPENAI_API_KEY from the shell or apps/web/.env.local. Writes scores only, to scratch/.
// `--debug-text` (opt-in, refused in CI) also writes each multi-turn step's text (fictional
// fixtures) to scratch/eval/unified-rag/debug-<ts>.json.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const estimate = process.argv.includes('--estimate');
const multiturn = process.argv.includes('--multiturn');
const debugText = process.argv.includes('--debug-text');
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
const ci = process.env.CI;
if (debugText && ci !== undefined && ci !== '' && ci !== '0' && ci !== 'false') {
  console.error('--debug-text is never allowed in CI.');
  process.exit(1);
}
const env = {
  ...process.env,
  RAG_EVAL_ESTIMATE_ONLY: estimate ? '1' : '0',
  RAG_EVAL_MULTITURN_ONLY: multiturn ? '1' : '0',
  // Only the flag turns it on; an inherited value never does.
  RAG_EVAL_DEBUG_TEXT: debugText ? '1' : '0',
};
if (debugText) {
  console.warn('WARNING: --debug-text writes step text (fictional fixtures) under scratch/.');
}

if (!estimate && !env.OPENAI_API_KEY) {
  const file = path.join(root, 'apps/web/.env.local');
  if (existsSync(file)) {
    const match = readFileSync(file, 'utf8').match(/^OPENAI_API_KEY=(.*)$/m);
    if (match?.[1]) env.OPENAI_API_KEY = match[1].trim().replace(/^["']|["']$/g, '');
  }
}

const result = spawnSync(
  'pnpm',
  // Only the unified-rag eval: the same config's glob also matches the rag-bench entry.
  [
    'exec',
    'vitest',
    'run',
    '--config',
    'vitest.eval.config.ts',
    '--reporter=verbose',
    'tests/eval/unified-rag',
  ],
  { cwd: root, env, stdio: 'inherit', shell: process.platform === 'win32' }
);
// A launch failure gets a fixed message: the error object can carry the command line and paths,
// and nothing from the environment is ever printed (S3).
if (result.error) {
  console.error('The live RAG eval could not be started.');
  process.exit(1);
}
process.exit(result.status ?? 1);
