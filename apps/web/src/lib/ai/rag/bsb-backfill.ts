import 'server-only';
import { randomUUID } from 'node:crypto';
import { isOkfV02 } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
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

/** Ready notes checked per verify call (the RPC caps a page at 100). */
export const VERIFY_PAGE = 25;

const verifyPageSchema = z.object({
  checked: z.number().int().nonnegative(),
  invalid: z.array(z.string().uuid()),
  next: z.string().uuid().nullable(),
});

export interface VerifyPlan {
  /** Ready notes at their current revision that were checked. */
  checked: number;
  /** Ready notes whose set failed `bsb_index_set_is_valid`, up to `limit`; never printed. */
  invalid: Array<string>;
  /** All invalid sets found, including any past `limit`. */
  invalidTotal: number;
}

/**
 * Review round 2: the server's own check over every ready note (`bsb_note_index_verify_ready`
 * runs `bsb_index_set_is_valid`: numbering, recorded count, hashes and the source slice at each
 * chunk's offsets). The ids stay in memory for the repair; output is counts only.
 */
export async function planVerify(
  admin: SupabaseClient,
  options: { limit: number; sourceIds?: ReadonlyArray<string> | undefined }
): Promise<VerifyPlan> {
  const limit = Math.max(1, Math.min(options.limit, BACKFILL_MAX_LIMIT));
  const plan: VerifyPlan = { checked: 0, invalid: [], invalidTotal: 0 };
  let after: string | null = null;
  do {
    const { data, error } = await admin
      .rpc('bsb_note_index_verify_ready', {
        p_after: after,
        p_limit: VERIFY_PAGE,
        p_source_ids: options.sourceIds ? [...options.sourceIds] : null,
      })
      .abortSignal(AbortSignal.timeout(15_000));
    if (error) throw new Error('verify read failed');
    const page = verifyPageSchema.safeParse(data);
    if (!page.success) throw new Error('verify read failed');
    plan.checked += page.data.checked;
    plan.invalidTotal += page.data.invalid.length;
    for (const id of page.data.invalid) if (plan.invalid.length < limit) plan.invalid.push(id);
    after = page.data.next;
  } while (after !== null);
  return plan;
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

/** The counts-only audit row of a `--verify --apply` run. */
export async function auditVerify(
  admin: SupabaseClient,
  plan: VerifyPlan,
  report: BackfillReport
): Promise<{ audited: boolean; recordId: string }> {
  const recordId = randomUUID();
  const audited = await auditIndexRun(
    admin,
    'bsb_index_backfill',
    {
      mode: 'verify',
      checked: plan.checked,
      invalid: plan.invalidTotal,
      selected: plan.invalid.length,
      outcomes: report.outcomes,
      errors: report.errors,
      chunks: report.chunks,
      embeddingTokens: report.embeddingTokens,
    },
    recordId
  );
  return { audited, recordId };
}
