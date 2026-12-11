/**
 * Backfills the meeting-note retrieval index (plan §6). Dry run by default.
 *
 *   pnpm ai:backfill-bsb-index                      # dry run against apps/web/.env.local
 *   pnpm ai:backfill-bsb-index -- --limit=50
 *   pnpm ai:backfill-bsb-index:apply                # local apply
 *   pnpm ai:backfill-bsb-index -- --env-file=.env.local.prodops           # production dry run
 *   pnpm ai:backfill-bsb-index:apply -- --env-file=.env.local.prodops --confirm-prod
 *
 * Production (any non-local Supabase URL) needs `--env-file=.env.local.prodops`; an apply there
 * also needs `--confirm-prod`. `--fake-embeddings` (deterministic vectors, no OpenAI call) is for
 * local validation only and is refused against a remote database.
 *
 * Output is counts, characters, estimates and the scope: never titles or note text.
 */
import path from 'node:path';
import { BACKFILL_MAX_LIMIT, applyBackfill, planBackfill } from '@/lib/ai/rag/bsb-backfill';
import type { EmbedBatchFn } from '@/lib/ai/rag/bsb-index';
import { embedTexts } from '@hr-portal/ai';
import { createClient } from '@supabase/supabase-js';

const PROD_ENV_FILE = '.env.local.prodops';

interface Args {
  apply: boolean;
  confirmProd: boolean;
  fakeEmbeddings: boolean;
  json: boolean;
  limit: number;
  envFile: string;
}

function parseArgs(argv: ReadonlyArray<string>): Args {
  const known = new Set(['--apply', '--confirm-prod', '--fake-embeddings', '--json']);
  let limit = BACKFILL_MAX_LIMIT;
  let envFile = '.env.local';
  for (const arg of argv) {
    // pnpm forwards the `--` separator itself.
    if (known.has(arg) || arg === '--') continue;
    const limitMatch = /^--limit=(\d{1,4})$/.exec(arg);
    if (limitMatch) {
      limit = Number(limitMatch[1]);
      if (limit < 1 || limit > BACKFILL_MAX_LIMIT)
        throw new Error(`--limit must be 1 to ${BACKFILL_MAX_LIMIT}`);
      continue;
    }
    const envMatch = /^--env-file=(\.env[\w.-]*)$/.exec(arg);
    if (envMatch?.[1]) {
      envFile = envMatch[1];
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return {
    apply: argv.includes('--apply'),
    confirmProd: argv.includes('--confirm-prod'),
    fakeEmbeddings: argv.includes('--fake-embeddings'),
    json: argv.includes('--json'),
    limit,
    envFile,
  };
}

function isLocalHost(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

/** Deterministic unit vectors from the text; local validation only. */
const fakeEmbed: EmbedBatchFn = async (texts) => ({
  embeddings: texts.map((text) => {
    const vector = new Array<number>(1536).fill(0);
    for (let i = 0; i < text.length; i++) {
      const slot = (text.charCodeAt(i) * 31 + i) % 1536;
      vector[slot] = (vector[slot] ?? 0) + 1;
    }
    const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0)) || 1;
    return vector.map((v) => v / norm);
  }),
  totalTokens: 0,
});

const openAiEmbed: EmbedBatchFn = async (texts, { signal }) => {
  const { embeddings, totalTokens } = await embedTexts(texts, signal ? { signal } : {});
  return { embeddings, totalTokens };
};

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  process.loadEnvFile(path.resolve(process.cwd(), args.envFile));
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
  if (!(url && serviceKey))
    throw new Error('Supabase URL or service role key missing in the env file');

  const local = isLocalHost(url);
  if (!local) {
    if (args.envFile !== PROD_ENV_FILE) {
      throw new Error(`A remote database needs --env-file=${PROD_ENV_FILE}`);
    }
    if (args.apply && !args.confirmProd) throw new Error('A production apply needs --confirm-prod');
    if (args.fakeEmbeddings) throw new Error('--fake-embeddings is for a local database only');
  }
  if (args.apply && !args.fakeEmbeddings && !process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY missing in the env file');
  }

  const admin = createClient(url, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const plan = await planBackfill(admin, { limit: args.limit });
  const scope = {
    target: local ? 'local' : 'production',
    host: new URL(url).host,
    mode: args.apply ? 'apply' : 'dry-run',
    selection: 'eligible meeting notes whose index is missing or stale',
    limit: args.limit,
  };
  const planCounts = {
    eligible: plan.eligible,
    alreadyReady: plan.alreadyReady,
    missingOrStale: plan.missingOrStale,
    selected: plan.selected.length,
    characters: plan.characters,
    estimatedChunks: plan.estimatedChunks,
    estimatedTokens: plan.estimatedTokens,
    estimatedCostUsd: Number(plan.estimatedCostUsd.toFixed(4)),
  };

  if (!args.apply) {
    if (args.json) console.log(JSON.stringify({ scope, plan: planCounts }));
    else {
      console.log('BSB note index backfill (dry run; nothing written)');
      console.table({ ...scope, ...planCounts });
    }
    return;
  }

  const report = await applyBackfill(
    { admin, embed: args.fakeEmbeddings ? fakeEmbed : openAiEmbed },
    plan.selected,
    args.json
      ? undefined
      : (done, total) => {
          if (done % 25 === 0 || done === total) console.log(`indexed ${done}/${total}`);
        }
  );
  if (args.json) console.log(JSON.stringify({ scope, plan: planCounts, report }));
  else {
    console.log('BSB note index backfill (applied)');
    console.table({ ...scope, ...planCounts });
    console.table({
      ...report.outcomes,
      chunks: report.chunks,
      embeddingTokens: report.embeddingTokens,
    });
    if (Object.keys(report.errors).length > 0) console.table(report.errors);
  }
  if (Object.keys(report.errors).length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  // Fixed messages only: never echo a response body that could carry note text.
  console.error(error instanceof Error ? error.message : 'backfill failed');
  process.exitCode = 1;
});
