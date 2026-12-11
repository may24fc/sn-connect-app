import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

/**
 * D3: the safety net behind the index. Three jobs, in this order, each bounded on its own so
 * one can't starve the next:
 *
 * 1. `sweep_ineligible_bsb_content_v3()`: erases stored text for notes that time made ineligible
 *    (expiry, retention), which no trigger sees. It backs the 24-hour erasure guarantee, so it
 *    runs first and repeats until a run reports `drained` (review round 1, B3: a short run is
 *    not proof, because the sweep stops starting notes after about 4 s and skips locked notes).
 *    Each call passes the previous call's cursor, so already-clean expired notes are checked once
 *    per run instead of on every call (round 2, S1).
 * 2. `purge_deleted_thread_answers_v2()`: answers in threads deleted more than 7 days ago. One
 *    runner at a time; a runner that finds another one busy reports the purge incomplete
 *    (round 2, S2). A busy sweep is reported the same way.
 * 3. Re-enqueue: eligible notes whose index is missing or stale, oldest attempt first, at most
 *    RECONCILE_MAX_PER_RUN per run, chosen in the database (`bsb_index_candidates`, S1).
 *
 * `runErasure` (1 and 2) also runs every 6 hours from Inngest, so an incomplete daily sweep gets
 * a follow-up well inside the 24-hour window. `runReconcile` runs all three from the daily cron.
 * Anything left undone (a step that failed, stopped early or was skipped for time) is reported,
 * so the caller can fail loudly. Every database call carries an abort timeout and every send a
 * timeout. Results and logs are counts only: never note text, titles or ids of people.
 */

export const RECONCILE_MAX_PER_RUN = 200;
export const SWEEP_LIMIT = 200;
export const SWEEP_MAX_RUNS = 4;
export const PURGE_LIMIT = 500;
export const PURGE_MAX_RUNS = 5;
/** Per database call. The sweep itself stops starting notes after 4 s (about 6 s worst case). */
export const DB_CALL_TIMEOUT_MS = 10_000;
export const SEND_TIMEOUT_MS = 5_000;
/** The most ids one candidate query returns (bsb_index_candidates caps at the same number). */
export const CANDIDATE_MAX = 1_000;
const SEND_BATCH = 100;

export interface SweepRun {
  sources_swept: number;
  sources_skipped: number;
  chunks_deleted: number;
  answers_purged: number;
  /** The run went through every candidate it selected, skipped none and was below its limit. */
  drained: boolean;
  /** Another sweep held the sweep lock: this call did nothing. */
  busy: boolean;
}

export type ReconcileFailure =
  | 'sweep'
  | 'purge'
  | 'candidates'
  | 'enqueue'
  /** Not enough time budget left to read candidates. */
  | 'reconcile_skipped'
  /** Not enough time budget left to send every selected note. */
  | 'enqueue_skipped';

export interface ReconcileReport {
  sweepRuns: Array<SweepRun>;
  /** The sweep stopped (run cap or deadline) before a run reported `drained`. */
  sweepIncomplete: boolean;
  purgeRuns: Array<number>;
  purgeIncomplete: boolean;
  candidates: number;
  enqueued: number;
  /** Steps that failed or were skipped, by fixed label (the others still ran). */
  failed: Array<ReconcileFailure>;
}

/** True when every step finished: nothing failed, skipped or stopped early. */
export function isComplete(report: ReconcileReport): boolean {
  return report.failed.length === 0 && !report.sweepIncomplete && !report.purgeIncomplete;
}

export type SendIndexEvents = (
  events: Array<{
    name: 'bsb/source.index.requested';
    data: { sourceId: string; reason: 'reconcile' };
  }>
) => Promise<unknown>;

export interface ErasureDeps {
  admin: SupabaseClient;
  /** Epoch ms after which no new call starts. */
  deadline: number;
  log?: (message: string, counts: Record<string, unknown>) => void;
}

export interface ReconcileDeps extends ErasureDeps {
  send: SendIndexEvents;
}

function timeout(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const left = (deps: ErasureDeps) => deps.deadline - Date.now();

export function emptyReport(): ReconcileReport {
  return {
    sweepRuns: [],
    sweepIncomplete: false,
    purgeRuns: [],
    purgeIncomplete: false,
    candidates: 0,
    enqueued: 0,
    failed: [],
  };
}

const sweepRow = z.object({
  sources_swept: z.number().int().nonnegative(),
  sources_skipped: z.number().int().nonnegative(),
  chunks_deleted: z.number().int().nonnegative(),
  answers_purged: z.number().int().nonnegative(),
  drained: z.boolean(),
  busy: z.boolean(),
  next_after: z.string().uuid().nullable(),
});

function firstRow(data: unknown): unknown {
  return Array.isArray(data) ? data[0] : data;
}

/**
 * Runs the sweep until a run reports `drained` (bounded by runs and time). The cursor stays in
 * this function: it is a note id, so it is never logged or reported.
 */
export async function sweepUntilDrained(deps: ErasureDeps, report: ReconcileReport): Promise<void> {
  let after: string | null = null;
  for (let i = 0; i < SWEEP_MAX_RUNS; i++) {
    if (left(deps) < DB_CALL_TIMEOUT_MS) {
      report.sweepIncomplete = true;
      return;
    }
    const args: { p_limit: number; p_after: string | null } = {
      p_limit: SWEEP_LIMIT,
      p_after: after,
    };
    const { data, error } = await deps.admin
      .rpc('sweep_ineligible_bsb_content_v3', args)
      .abortSignal(timeout(DB_CALL_TIMEOUT_MS));
    const parsed = error ? null : sweepRow.safeParse(firstRow(data));
    if (!parsed?.success) {
      report.failed.push('sweep');
      return;
    }
    const { next_after, ...run } = parsed.data;
    after = next_after;
    report.sweepRuns.push(run);
    deps.log?.('bsb index sweep run', { run: i + 1, ...run });
    if (run.drained) return;
    if (run.busy) break;
  }
  report.sweepIncomplete = true;
}

const purgeRow = z.object({
  purged: z.number().int().nonnegative(),
  drained: z.boolean(),
  busy: z.boolean(),
});

/** Purges answers in long-deleted threads until nothing is left or another runner is busy. */
export async function purgeUntilDrained(deps: ErasureDeps, report: ReconcileReport): Promise<void> {
  for (let i = 0; i < PURGE_MAX_RUNS; i++) {
    if (left(deps) < DB_CALL_TIMEOUT_MS) {
      report.purgeIncomplete = true;
      return;
    }
    const { data, error } = await deps.admin
      .rpc('purge_deleted_thread_answers_v2', { p_limit: PURGE_LIMIT })
      .abortSignal(timeout(DB_CALL_TIMEOUT_MS));
    const parsed = error ? null : purgeRow.safeParse(firstRow(data));
    if (!parsed?.success) {
      report.failed.push('purge');
      return;
    }
    const { purged, drained, busy } = parsed.data;
    report.purgeRuns.push(purged);
    deps.log?.('bsb thread-answer purge run', { run: i + 1, purged, drained, busy });
    if (drained) return;
    // Another runner holds the purge: its result is not ours to report as drained.
    if (busy) break;
  }
  report.purgeIncomplete = true;
}

const candidatesSchema = z.object({
  eligible: z.number().int().nonnegative(),
  stale: z.number().int().nonnegative(),
  ids: z.array(z.string().uuid()).max(CANDIDATE_MAX),
});

/**
 * Eligible notes (the database rule) whose index is missing or not ready at the current
 * revision, oldest attempt first (never attempted first). Filtering, ordering and the limit all
 * happen in the database, so no row cap can hide a note. `sourceIds` restricts everything to
 * those notes (local real-stack test only).
 */
export async function findStaleNotes(
  deps: { admin: SupabaseClient; sourceIds?: ReadonlyArray<string> | undefined },
  limit = RECONCILE_MAX_PER_RUN
): Promise<{ candidates: number; ready: number; ids: Array<string> }> {
  const { data, error } = await deps.admin
    .rpc('bsb_index_candidates', {
      p_limit: Math.max(1, Math.min(limit, CANDIDATE_MAX)),
      p_source_ids: deps.sourceIds ? [...deps.sourceIds] : null,
    })
    .abortSignal(timeout(DB_CALL_TIMEOUT_MS));
  if (error) throw new Error('candidate read failed');
  const parsed = candidatesSchema.safeParse(data);
  if (!parsed.success) throw new Error('candidate read failed');
  return {
    candidates: parsed.data.stale,
    ready: parsed.data.eligible - parsed.data.stale,
    ids: parsed.data.ids,
  };
}

/** The erasure jobs only (sweep, then purge). */
export async function runErasure(deps: ErasureDeps): Promise<ReconcileReport> {
  const report = emptyReport();
  await sweepUntilDrained(deps, report).catch(() => {
    report.failed.push('sweep');
  });
  await purgeUntilDrained(deps, report).catch(() => {
    report.failed.push('purge');
  });
  return report;
}

export async function runReconcile(deps: ReconcileDeps): Promise<ReconcileReport> {
  const report = await runErasure(deps);

  if (left(deps) < DB_CALL_TIMEOUT_MS) {
    report.failed.push('reconcile_skipped');
    return report;
  }
  let ids: Array<string>;
  try {
    const found = await findStaleNotes(deps);
    report.candidates = found.candidates;
    ids = found.ids;
  } catch {
    report.failed.push('candidates');
    return report;
  }
  for (let offset = 0; offset < ids.length; offset += SEND_BATCH) {
    if (left(deps) < SEND_TIMEOUT_MS) {
      report.failed.push('enqueue_skipped');
      break;
    }
    const batch = ids.slice(offset, offset + SEND_BATCH);
    try {
      await withTimeout(
        Promise.resolve(
          deps.send(
            batch.map((sourceId) => ({
              name: 'bsb/source.index.requested' as const,
              data: { sourceId, reason: 'reconcile' as const },
            }))
          )
        ),
        SEND_TIMEOUT_MS
      );
      report.enqueued += batch.length;
    } catch {
      report.failed.push('enqueue');
      break;
    }
  }
  deps.log?.('bsb index reconcile', {
    candidates: report.candidates,
    enqueued: report.enqueued,
    failed: report.failed,
  });
  return report;
}

/** Totals for responses, logs and the audit row: counts and fixed labels only. */
export function summarizeReport(report: ReconcileReport) {
  const total = (key: 'sources_swept' | 'sources_skipped' | 'chunks_deleted' | 'answers_purged') =>
    report.sweepRuns.reduce((sum, run) => sum + run[key], 0);
  return {
    sweep: {
      runs: report.sweepRuns.length,
      sourcesSwept: total('sources_swept'),
      sourcesSkipped: total('sources_skipped'),
      chunksDeleted: total('chunks_deleted'),
      answersPurged: total('answers_purged'),
      drained: report.sweepRuns.at(-1)?.drained ?? false,
      incomplete: report.sweepIncomplete,
    },
    purge: {
      runs: report.purgeRuns.length,
      answersPurged: report.purgeRuns.reduce((sum, n) => sum + n, 0),
      incomplete: report.purgeIncomplete,
    },
    reconcile: { candidates: report.candidates, enqueued: report.enqueued },
    failed: report.failed as Array<string>,
  };
}
