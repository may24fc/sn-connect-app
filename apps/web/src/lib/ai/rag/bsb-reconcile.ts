import 'server-only';
import { meetsPublishMetadataRules } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';
import { BSB_TENANT_KEY } from './bsb-live';

/**
 * D3: the daily safety net behind the index, run by `/api/cron/bsb-index-reconcile`. Three jobs,
 * in this order, each bounded on its own so one can't starve the next:
 *
 * 1. `sweep_ineligible_bsb_content()`: erases stored text for notes that time made ineligible
 *    (expiry, retention), which no trigger sees. It backs the 24-hour erasure guarantee, so it
 *    runs first and repeats until a run handles fewer notes than its limit.
 * 2. `purge_deleted_thread_answers()`: answers in threads deleted more than 7 days ago.
 * 3. Re-enqueue: eligible notes whose index is missing or stale, oldest attempt first, at most
 *    RECONCILE_MAX_PER_RUN per run.
 *
 * Every database call carries an abort timeout and every send a timeout. Results and logs are
 * counts only: never note text, titles or ids of people.
 */

export const RECONCILE_MAX_PER_RUN = 200;
export const SWEEP_LIMIT = 200;
export const SWEEP_MAX_RUNS = 4;
export const PURGE_LIMIT = 500;
export const PURGE_MAX_RUNS = 5;
/** Per database call. The sweep itself stops starting notes after 4 s (about 6 s worst case). */
export const DB_CALL_TIMEOUT_MS = 10_000;
export const SEND_TIMEOUT_MS = 5_000;
/** The candidate read takes at most this many approved notes (about 590 today). */
const CANDIDATE_READ_MAX = 2_000;
const SEND_BATCH = 100;

export interface SweepRun {
  sources_swept: number;
  sources_skipped: number;
  chunks_deleted: number;
  answers_purged: number;
}

export interface ReconcileReport {
  sweepRuns: Array<SweepRun>;
  /** The sweep stopped at SWEEP_MAX_RUNS or the deadline while a run was still full. */
  sweepIncomplete: boolean;
  purgeRuns: Array<number>;
  purgeIncomplete: boolean;
  candidates: number;
  enqueued: number;
  /** Steps that failed, by fixed label (the others still ran). */
  failed: Array<'sweep' | 'purge' | 'candidates' | 'enqueue'>;
}

export type SendIndexEvents = (
  events: Array<{
    name: 'bsb/source.index.requested';
    data: { sourceId: string; reason: 'reconcile' };
  }>
) => Promise<unknown>;

export interface ReconcileDeps {
  admin: SupabaseClient;
  send: SendIndexEvents;
  now?: () => Date;
  /** Epoch ms after which no new call starts. */
  deadline: number;
  log?: (message: string, counts: Record<string, unknown>) => void;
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

const left = (deps: ReconcileDeps) => deps.deadline - Date.now();

function toSweepRun(data: unknown): SweepRun | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (typeof row !== 'object' || row === null) return null;
  const record = row as Record<string, unknown>;
  const n = (key: string) => (Number.isSafeInteger(record[key]) ? Number(record[key]) : 0);
  return {
    sources_swept: n('sources_swept'),
    sources_skipped: n('sources_skipped'),
    chunks_deleted: n('chunks_deleted'),
    answers_purged: n('answers_purged'),
  };
}

/** Runs the sweep until a run handles fewer notes than its limit (bounded by runs and time). */
export async function sweepUntilDrained(
  deps: ReconcileDeps,
  report: ReconcileReport
): Promise<void> {
  for (let i = 0; i < SWEEP_MAX_RUNS; i++) {
    if (left(deps) < DB_CALL_TIMEOUT_MS) {
      report.sweepIncomplete = true;
      return;
    }
    const { data, error } = await deps.admin
      .rpc('sweep_ineligible_bsb_content', { p_limit: SWEEP_LIMIT })
      .abortSignal(timeout(DB_CALL_TIMEOUT_MS));
    const run = error ? null : toSweepRun(data);
    if (!run) {
      report.failed.push('sweep');
      return;
    }
    report.sweepRuns.push(run);
    deps.log?.('bsb index sweep run', { run: i + 1, ...run });
    if (run.sources_swept + run.sources_skipped < SWEEP_LIMIT) return;
  }
  report.sweepIncomplete = true;
}

/** Purges answers in long-deleted threads until a run purges fewer than its limit. */
export async function purgeUntilDrained(
  deps: ReconcileDeps,
  report: ReconcileReport
): Promise<void> {
  for (let i = 0; i < PURGE_MAX_RUNS; i++) {
    if (left(deps) < DB_CALL_TIMEOUT_MS) {
      report.purgeIncomplete = true;
      return;
    }
    const { data, error } = await deps.admin
      .rpc('purge_deleted_thread_answers', { p_limit: PURGE_LIMIT })
      .abortSignal(timeout(DB_CALL_TIMEOUT_MS));
    if (error || !Number.isSafeInteger(data)) {
      report.failed.push('purge');
      return;
    }
    const purged = Number(data);
    report.purgeRuns.push(purged);
    deps.log?.('bsb thread-answer purge run', { run: i + 1, purged });
    if (purged < PURGE_LIMIT) return;
  }
  report.purgeIncomplete = true;
}

interface CandidateRow {
  id: string;
  content_revision: number;
  bsb_note_index_state:
    | { status: string; indexed_revision: number | null; last_attempt_at: string | null }
    | Array<{ status: string; indexed_revision: number | null; last_attempt_at: string | null }>
    | null;
  [key: string]: unknown;
}

function stateOf(row: CandidateRow) {
  const state = row.bsb_note_index_state;
  return Array.isArray(state) ? (state[0] ?? null) : state;
}

/**
 * Eligible notes (by the metadata rule; the indexer applies the full gate) whose index is missing
 * or not ready at the current revision, oldest attempt first (never attempted first).
 */
export async function findStaleNotes(
  deps: { admin: SupabaseClient; now?: () => Date },
  limit = RECONCILE_MAX_PER_RUN
): Promise<{ candidates: number; ready: number; ids: Array<string> }> {
  const now = (deps.now ?? (() => new Date()))();
  const { data, error } = await deps.admin
    .from('bsb_okf_sources')
    .select(
      'id,content_revision,tenant_key,decision,revoked_at,expires_at,retention_rule,retention_until,classification,processor,source_owner_email,acl_checked_at,bsb_note_index_state(status,indexed_revision,last_attempt_at)'
    )
    .eq('tenant_key', BSB_TENANT_KEY)
    .eq('decision', 'approved')
    .is('revoked_at', null)
    .order('id')
    .limit(CANDIDATE_READ_MAX)
    .abortSignal(timeout(DB_CALL_TIMEOUT_MS));
  if (error) throw new Error('candidate read failed');
  const rows = (data ?? []) as Array<CandidateRow>;
  const stale = rows
    .filter((row) => meetsPublishMetadataRules(row, now))
    .filter((row) => {
      const state = stateOf(row);
      return !(
        state?.status === 'ready' && Number(state.indexed_revision) === Number(row.content_revision)
      );
    });
  const attemptedAt = (row: CandidateRow) => {
    const at = stateOf(row)?.last_attempt_at;
    return at ? Date.parse(at) : Number.NEGATIVE_INFINITY;
  };
  stale.sort((a, b) => attemptedAt(a) - attemptedAt(b) || a.id.localeCompare(b.id));
  const eligible = rows.filter((row) => meetsPublishMetadataRules(row, now)).length;
  return {
    candidates: stale.length,
    ready: eligible - stale.length,
    ids: stale.slice(0, limit).map((row) => row.id),
  };
}

export async function runReconcile(deps: ReconcileDeps): Promise<ReconcileReport> {
  const report: ReconcileReport = {
    sweepRuns: [],
    sweepIncomplete: false,
    purgeRuns: [],
    purgeIncomplete: false,
    candidates: 0,
    enqueued: 0,
    failed: [],
  };
  await sweepUntilDrained(deps, report).catch(() => {
    report.failed.push('sweep');
  });
  await purgeUntilDrained(deps, report).catch(() => {
    report.failed.push('purge');
  });

  if (left(deps) < DB_CALL_TIMEOUT_MS) return report;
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
    if (left(deps) < SEND_TIMEOUT_MS) break;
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
