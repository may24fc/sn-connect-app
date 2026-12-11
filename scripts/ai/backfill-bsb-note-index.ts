/**
 * Backfills the meeting-note retrieval index (plan §6). Dry run by default.
 *
 *   pnpm ai:backfill-bsb-index                      # dry run against apps/web/.env.local
 *   pnpm ai:backfill-bsb-index -- --limit=50
 *   pnpm ai:backfill-bsb-index:apply                # local apply
 *   pnpm ai:backfill-bsb-index -- --env-file=.env.local.prodops           # production dry run
 *   pnpm ai:backfill-bsb-index:apply -- --env-file=.env.local.prodops --confirm-prod
 *
 * Credentials come from the selected env file only; the shell environment is ignored. Production
 * (any non-loopback Supabase URL) needs `--env-file=.env.local.prodops` and must be the project
 * linked in this checkout (`supabase link`) or the one named by `--project-ref=<ref>`; an apply
 * there also needs `--confirm-prod`. `--fake-embeddings` (deterministic vectors, no OpenAI call)
 * and `--source-ids=<uuid,...>` (restrict the run to those notes) are for a local database only.
 *
 * `--verify` (review round 2) checks every ready note with the server's own rule
 * (`bsb_index_set_is_valid`) instead of selecting stale notes. A dry run prints how many sets are
 * invalid; with `--apply` each invalid note is re-indexed, which rebuilds its set.
 *
 *   pnpm ai:backfill-bsb-index -- --verify
 *   pnpm ai:backfill-bsb-index:apply -- --verify
 *
 * Known limit: a loopback URL counts as local. Never run this through a tunnel or port-forward
 * on 127.0.0.1/localhost that reaches a remote database: the production gates would not apply.
 *
 * Output is counts, characters, estimates and the scope: never titles, note text, argument
 * values or upstream error text. An apply writes one counts-only audit row.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  applyBackfill,
  auditBackfill,
  auditVerify,
  planBackfill,
  planVerify,
} from '@/lib/ai/rag/bsb-backfill';
import type { EmbedBatchFn } from '@/lib/ai/rag/bsb-index';
import { EmbedGateClosedError, embedTexts } from '@hr-portal/ai';
import { createClient } from '@supabase/supabase-js';
import { BackfillConfigError, parseArgs, resolveTarget } from './backfill-bsb-config';

/** Deterministic unit vectors from the text; local validation only. Honors the gate per batch. */
function fakeEmbed(batchSize = 96): EmbedBatchFn {
  return async (texts, { gate }) => {
    const embeddings: Array<Array<number>> = [];
    for (let offset = 0; offset < texts.length; offset += batchSize) {
      if (gate && !(await gate())) throw new EmbedGateClosedError();
      for (const text of texts.slice(offset, offset + batchSize)) {
        const vector = new Array<number>(1536).fill(0);
        for (let i = 0; i < text.length; i++) {
          const slot = (text.charCodeAt(i) * 31 + i) % 1536;
          vector[slot] = (vector[slot] ?? 0) + 1;
        }
        const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0)) || 1;
        embeddings.push(vector.map((v) => v / norm));
      }
    }
    return { embeddings, totalTokens: 0 };
  };
}

function openAiEmbed(apiKey: string, baseURL: string): EmbedBatchFn {
  return async (texts, { signal, gate }) => {
    const { embeddings, totalTokens } = await embedTexts(texts, {
      apiKey,
      baseURL,
      ...(signal ? { signal } : {}),
      ...(gate ? { gate } : {}),
    });
    return { embeddings, totalTokens };
  };
}

function readLinkedProjectRef(): string | null {
  try {
    return readFileSync(path.resolve(process.cwd(), '../../supabase/.temp/project-ref'), 'utf8');
  } catch {
    return null;
  }
}

function readEnvFile(file: string): string {
  try {
    return readFileSync(path.resolve(process.cwd(), file), 'utf8');
  } catch {
    throw new BackfillConfigError('env_file_unreadable');
  }
}

function print(
  json: boolean,
  payload: Record<string, unknown>,
  tables: Array<object>,
  title: string
): void {
  if (json) {
    console.log(JSON.stringify(payload));
    return;
  }
  console.log(title);
  for (const table of tables) console.table(table);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const target = resolveTarget(args, readEnvFile(args.envFile), readLinkedProjectRef());

  const admin = createClient(target.url, target.serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  if (args.verify) {
    await verify(args, target, admin);
    return;
  }
  const plan = await planBackfill(admin, {
    limit: args.limit,
    sourceIds: args.sourceIds ?? undefined,
  });
  const scope = {
    target: target.local ? 'local' : 'production',
    host: target.host,
    mode: args.apply ? 'apply' : 'dry-run',
    selection: args.sourceIds
      ? 'the given local notes, if eligible and missing or stale'
      : 'eligible meeting notes whose index is missing or stale',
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
    print(
      args.json,
      { scope, plan: planCounts },
      [{ ...scope, ...planCounts }],
      'BSB note index backfill (dry run; nothing written)'
    );
    return;
  }

  const embed = args.fakeEmbeddings
    ? fakeEmbed()
    : openAiEmbed(target.openAiKey ?? '', target.openAiBaseUrl);
  const report = await applyBackfill(
    { admin, embed },
    plan.selected,
    args.json
      ? undefined
      : (done, total) => {
          if (done % 25 === 0 || done === total) console.log(`indexed ${done}/${total}`);
        }
  );
  const { audited, recordId } = await auditBackfill(admin, plan, report);
  print(
    args.json,
    { scope, plan: planCounts, report, audited, auditRecordId: recordId },
    [
      { ...scope, ...planCounts },
      { ...report.outcomes, chunks: report.chunks, embeddingTokens: report.embeddingTokens },
      ...(Object.keys(report.errors).length > 0 ? [report.errors] : []),
    ],
    'BSB note index backfill (applied)'
  );
  if (!audited) console.error('backfill: the audit row could not be written');
  if (Object.keys(report.errors).length > 0 || !audited) process.exitCode = 1;
}

async function verify(
  args: ReturnType<typeof parseArgs>,
  target: ReturnType<typeof resolveTarget>,
  admin: ReturnType<typeof createClient>
): Promise<void> {
  const plan = await planVerify(admin, {
    limit: args.limit,
    sourceIds: args.sourceIds ?? undefined,
  });
  const scope = {
    target: target.local ? 'local' : 'production',
    host: target.host,
    mode: args.apply ? 'verify-apply' : 'verify-dry-run',
    selection: args.sourceIds
      ? 'the given local notes, if eligible and ready'
      : 'eligible meeting notes marked ready',
    limit: args.limit,
  };
  const planCounts = {
    checked: plan.checked,
    valid: plan.checked - plan.invalidTotal,
    invalid: plan.invalidTotal,
    selected: plan.invalid.length,
  };
  if (!args.apply) {
    print(
      args.json,
      { scope, plan: planCounts },
      [{ ...scope, ...planCounts }],
      'BSB note index verify (dry run; nothing written)'
    );
    return;
  }
  const embed = args.fakeEmbeddings
    ? fakeEmbed()
    : openAiEmbed(target.openAiKey ?? '', target.openAiBaseUrl);
  const report = await applyBackfill({ admin, embed }, plan.invalid);
  const { audited, recordId } = await auditVerify(admin, plan, report);
  print(
    args.json,
    { scope, plan: planCounts, report, audited, auditRecordId: recordId },
    [
      { ...scope, ...planCounts },
      { ...report.outcomes, chunks: report.chunks, embeddingTokens: report.embeddingTokens },
      ...(Object.keys(report.errors).length > 0 ? [report.errors] : []),
    ],
    'BSB note index verify (applied)'
  );
  if (!audited) console.error('backfill: the audit row could not be written');
  if (Object.keys(report.errors).length > 0 || !audited) process.exitCode = 1;
}

main().catch((error: unknown) => {
  // Fixed messages only (S4): never an argument value or upstream error text.
  console.error(
    error instanceof BackfillConfigError ? `backfill: ${error.message}` : 'backfill failed'
  );
  process.exitCode = 1;
});
