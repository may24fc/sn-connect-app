import 'server-only';
import { randomUUID } from 'node:crypto';
import { isOkfV02 } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkBsbNote, embeddingInput } from './bsb-chunks';
import { type EmbedBatchFn, IndexError, type IndexOutcome, indexBsbSource } from './bsb-index';
import { auditIndexRun } from './bsb-index-audit';
import { findStaleNotes } from './bsb-reconcile';

/**
 * §6: the one-off backfill of the meeting-note index, on the same `indexBsbSource` the Inngest
 * function uses. It is resumable by construction: it only selects eligible notes whose index is
 * missing or stale, so a re-run after a partial run (or a full one) picks up only what is left.
 * The plan and the report are counts only; no titles or text.
 */

/** The embedding model in AI_MODELS: USD per 1M tokens (OpenAI pricing; recheck before a production run). */
export const EMBEDDING_USD_PER_MILLION_TOKENS = 0.02;
/** The most notes one run may select (the candidate read's own cap is higher). */
export const BACKFILL_MAX_LIMIT = 1_000;
const TEXT_READ_BATCH = 20;

export interface BackfillPlan {
  /** Eligible notes by the metadata rule (the indexer applies the full gate). */
  eligible: number;
  alreadyReady: number;
  missingOrStale: number;
  /** Selected for this run (after `limit`). */
  selected: Array<string>;
  characters: number;
  estimatedChunks: number;
  /** Characters of embedding input / 4 (the chunker's own ratio). */
  estimatedTokens: number;
  estimatedCostUsd: number;
}

export async function planBackfill(
  admin: SupabaseClient,
  options: { limit: number; sourceIds?: ReadonlyArray<string> | undefined }
): Promise<BackfillPlan> {
  const limit = Math.max(1, Math.min(options.limit, BACKFILL_MAX_LIMIT));
  // S7: `sourceIds` (local only; the CLI refuses it for a remote database) restricts the run.
  const found = await findStaleNotes({ admin, sourceIds: options.sourceIds }, limit);
  let characters = 0;
  let chunks = 0;
  let inputChars = 0;
  for (let offset = 0; offset < found.ids.length; offset += TEXT_READ_BATCH) {
    const ids = found.ids.slice(offset, offset + TEXT_READ_BATCH);
    const { data, error } = await admin
      .from('bsb_okf_sources')
      .select('id,title,source_modified_at,okf')
      .in('id', ids)
      .abortSignal(AbortSignal.timeout(15_000));
    if (error) throw new Error('note read failed');
    for (const row of (data ?? []) as Array<Record<string, unknown>>) {
      if (!isOkfV02(row.okf)) continue;
      const text = row.okf.sourceText;
      characters += text.length;
      const noteChunks = chunkBsbNote(text);
      chunks += noteChunks.length;
      const title = typeof row.title === 'string' ? row.title : '';
      const version = String(row.source_modified_at);
      for (const chunk of noteChunks) inputChars += embeddingInput(title, version, chunk).length;
    }
  }
  const estimatedTokens = Math.ceil(inputChars / 4);
  return {
    eligible: found.candidates + found.ready,
    alreadyReady: found.ready,
    missingOrStale: found.candidates,
    selected: found.ids,
    characters,
    estimatedChunks: chunks,
    estimatedTokens,
    estimatedCostUsd: (estimatedTokens / 1_000_000) * EMBEDDING_USD_PER_MILLION_TOKENS,
  };
}

export interface BackfillReport {
  outcomes: Partial<Record<IndexOutcome, number>>;
  /** Retryable failures by fixed code; the next run picks these notes up again. */
  errors: Partial<Record<string, number>>;
  chunks: number;
  embeddingTokens: number;
}

/** Indexes the selected notes one at a time. One note's failure never stops the run. */
export async function applyBackfill(
  deps: { admin: SupabaseClient; embed: EmbedBatchFn; now?: () => Date },
  ids: ReadonlyArray<string>,
  onProgress?: (done: number, total: number) => void
): Promise<BackfillReport> {
  const report: BackfillReport = { outcomes: {}, errors: {}, chunks: 0, embeddingTokens: 0 };
  for (const [i, id] of ids.entries()) {
    try {
      const result = await indexBsbSource(deps, id);
      report.outcomes[result.outcome] = (report.outcomes[result.outcome] ?? 0) + 1;
      report.chunks += result.chunks;
      report.embeddingTokens += result.embeddingTokens;
    } catch (error) {
      const code = error instanceof IndexError ? error.code : 'unexpected';
      report.errors[code] = (report.errors[code] ?? 0) + 1;
    }
    onProgress?.(i + 1, ids.length);
  }
  return report;
}

/**
 * One counts-only audit row per apply (review round 1, S2). `audited` is true when the row was
 * written; `recordId` is the row's random record id, reported so the run's own row can be found
 * (round 2, S5).
 */
export async function auditBackfill(
  admin: SupabaseClient,
  plan: BackfillPlan,
  report: BackfillReport
): Promise<{ audited: boolean; recordId: string }> {
  const recordId = randomUUID();
  const audited = await auditIndexRun(
    admin,
    'bsb_index_backfill',
    {
      eligible: plan.eligible,
      missingOrStale: plan.missingOrStale,
      selected: plan.selected.length,
      outcomes: report.outcomes,
      errors: report.errors,
      chunks: report.chunks,
      embeddingTokens: report.embeddingTokens,
    },
    recordId
  );
  return { audited, recordId };
}
