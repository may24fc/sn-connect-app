/**
 * When an application's AI evaluation may be requested again. One rule, used by the evaluate route
 * (as a database filter, so the check and the status change are one conditional update) and by the
 * applications page (to show "Run AI review").
 *
 * No state that a failed or interrupted step can leave behind stays blocked for good: a row left
 * `queued` (an enqueue whose event was lost, or a parse cancelled after it saved the text but before
 * it sent the evaluation event) or left `parsing` (a run cancelled or stranded) becomes retryable
 * once it is older than the longest time a live run could still be working on it.
 */

const MINUTE_MS = 60_000;

/**
 * How long a v2 résumé parse run may live, retries included. Inngest cancels the run after this
 * (`timeouts.finish`).
 */
export const RESUME_PARSE_FINISH_TIMEOUT = '10m';
const RESUME_PARSE_FINISH_TIMEOUT_MS = 10 * MINUTE_MS;

/**
 * A `parsing` row claimed by a v2 run (`ai_evaluation_run_id` set) is stale after the finish
 * timeout plus a margin. A step still executing when the run is cancelled can finish later, but
 * every v2 write is conditional on the run id, which a retry clears, so a late write is dropped.
 */
export const PARSE_STALE_AFTER_MS = RESUME_PARSE_FINISH_TIMEOUT_MS + 5 * MINUTE_MS;

/**
 * A `parsing` row with no run id was claimed by the legacy function (parse-resume-legacy.ts), whose
 * writes are not fenced, so it is only taken back once no legacy run can still be alive. The legacy
 * function has 3 retries and no finish timeout. Its worst path after the claim is 6 steps
 * (download, extract, save, contact, evaluation trigger, mark failed), each with 4 attempts of at
 * most 800 s (the longest Vercel function duration; `/api/inngest` sets no `maxDuration`, so its
 * default of 300 s applies today) and 3 waits from Inngest's default backoff table (15 s, 30 s,
 * 1 min, 2 min..., plus up to 30 s jitter each; at most 2 + 1 + 0.5 min + 1.5 min of jitter = 5 min
 * per step): 6 x (4 x 800 s + 5 min) = 5.8 h. Six hours covers it.
 */
export const LEGACY_PARSE_STALE_AFTER_MS = 6 * 60 * MINUTE_MS;

/**
 * A `queued` row is waiting for a parse or an evaluation run (each throttled; a 50-file import
 * drains in about 5 minutes). If it is recovered while its event is still pending, the second run
 * finds the row already claimed and ignores it, so an early recovery only costs duplicate work.
 */
export const QUEUED_STALE_AFTER_MS = 30 * MINUTE_MS;

/** Statuses an evaluation may be requested from at any time: nothing is running for the row. */
const SETTLED_STATUSES = ['idle', 'completed', 'failed'] as const;

/**
 * One state an evaluation may be requested from. The evaluate route applies each as the filter of
 * its own conditional update (plain filters only: PostgREST also applies an `or` filter to the row
 * as updated, so an `or` cannot express a precondition), and the page checks a row against the
 * same list, so both follow one rule.
 */
export interface EvaluationRetryCondition {
  statuses: ReadonlyArray<string>;
  /** `set`: claimed by a v2 parse run; `unset`: no v2 run id (legacy claim, or none). */
  runId?: 'set' | 'unset';
  /** Only if `updated_at` is before this instant. */
  writtenBefore?: string;
}

export function evaluationRetryConditions(
  now: number = Date.now()
): ReadonlyArray<EvaluationRetryCondition> {
  const before = (ms: number) => new Date(now - ms).toISOString();
  return [
    { statuses: SETTLED_STATUSES },
    { statuses: ['queued'], writtenBefore: before(QUEUED_STALE_AFTER_MS) },
    { statuses: ['parsing'], runId: 'set', writtenBefore: before(PARSE_STALE_AFTER_MS) },
    { statuses: ['parsing'], runId: 'unset', writtenBefore: before(LEGACY_PARSE_STALE_AFTER_MS) },
  ];
}

export interface EvaluationRetryRow {
  ai_evaluation_status: string | null | undefined;
  updated_at: string | null | undefined;
  ai_evaluation_run_id?: string | null;
}

function matches(row: EvaluationRetryRow, condition: EvaluationRetryCondition): boolean {
  if (!condition.statuses.includes(row.ai_evaluation_status ?? 'idle')) return false;
  if (condition.runId === 'set' && !row.ai_evaluation_run_id) return false;
  if (condition.runId === 'unset' && row.ai_evaluation_run_id) return false;
  if (condition.writtenBefore) {
    const writtenAt = row.updated_at ? Date.parse(row.updated_at) : Number.NaN;
    if (!(writtenAt < Date.parse(condition.writtenBefore))) return false;
  }
  return true;
}

/** True when the evaluate route will accept a request for this row. */
export function canRequestEvaluation(row: EvaluationRetryRow, now: number = Date.now()): boolean {
  return evaluationRetryConditions(now).some((condition) => matches(row, condition));
}
