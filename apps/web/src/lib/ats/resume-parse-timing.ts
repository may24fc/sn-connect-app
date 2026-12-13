/**
 * When an application's AI evaluation may be requested again. One rule, used by the evaluate route
 * (as a database filter, so the check and the status change are one conditional update) and by the
 * applications page (to show "Run AI review").
 *
 * Rows with an enqueue generation (`ai_evaluation_generation`, see evaluation-generation.ts): a row
 * left `queued`, `parsing` or `evaluating` becomes retryable once it is older than that stage's
 * enforced finish timeout plus a margin. A retry mints a new generation, and every write by a
 * parse or evaluation run is conditional on its own generation, so a late write from the old run
 * changes nothing.
 *
 * Rows with no generation in `queued`, `parsing` or `evaluating` belong to work started before
 * generations existed, possibly by the legacy parser (parse-resume-legacy.ts), which has no enforced
 * finish timeout. Taking such a row over is safe: the retry mints a generation in the same write,
 * and every legacy write (and every write for an event without a generation) applies only where
 * the generation is NULL, so a legacy run still going changes nothing afterwards. They wait a
 * conservative `LEGACY_STALE_AFTER_MS` so a retry does not cut short legacy work that is still
 * progressing.
 */

const MINUTE_MS = 60_000;

/**
 * How long a v2 résumé parse run may live, retries included. Inngest cancels the run after this
 * (`timeouts.finish`).
 */
export const RESUME_PARSE_FINISH_TIMEOUT = '10m';
const RESUME_PARSE_FINISH_TIMEOUT_MS = 10 * MINUTE_MS;

/** A `parsing` row is stale after the parse finish timeout plus a margin. */
export const PARSE_STALE_AFTER_MS = RESUME_PARSE_FINISH_TIMEOUT_MS + 5 * MINUTE_MS;

/**
 * How long an evaluation run may live once started, retries included (`timeouts.finish` on
 * `ats-evaluate-resume`).
 */
export const RESUME_EVALUATION_FINISH_TIMEOUT = '15m';
const RESUME_EVALUATION_FINISH_TIMEOUT_MS = 15 * MINUTE_MS;

/** An `evaluating` row is stale after the evaluation finish timeout plus a margin. */
export const EVALUATION_STALE_AFTER_MS = RESUME_EVALUATION_FINISH_TIMEOUT_MS + 5 * MINUTE_MS;

/**
 * A `queued`, `parsing` or `evaluating` row with no generation. The legacy parser's worst case is
 * about 5.8 h (6 steps, each up to 4 attempts of at most 800 s plus under 5 min of Inngest backoff);
 * 6 h covers it. Safety does not depend on this: the takeover fences legacy writes out either way.
 */
export const LEGACY_STALE_AFTER_MS = 6 * 60 * MINUTE_MS;

/**
 * A `queued` row is waiting for a parse or an evaluation run (each throttled or concurrency-limited;
 * a 50-file import drains in about 5 minutes). If it is retried while its event is still pending,
 * that event's run no longer matches the row's generation and does nothing.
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
  /** `set`: only rows that carry an enqueue generation; `unset`: only rows that have none. */
  generation?: 'set' | 'unset';
  /** Only if `updated_at` is before this instant. */
  writtenBefore?: string;
}

export function evaluationRetryConditions(
  now: number = Date.now()
): ReadonlyArray<EvaluationRetryCondition> {
  const before = (ms: number) => new Date(now - ms).toISOString();
  return [
    { statuses: SETTLED_STATUSES },
    { statuses: ['queued'], generation: 'set', writtenBefore: before(QUEUED_STALE_AFTER_MS) },
    { statuses: ['parsing'], generation: 'set', writtenBefore: before(PARSE_STALE_AFTER_MS) },
    {
      statuses: ['evaluating'],
      generation: 'set',
      writtenBefore: before(EVALUATION_STALE_AFTER_MS),
    },
    {
      statuses: ['queued', 'parsing', 'evaluating'],
      generation: 'unset',
      writtenBefore: before(LEGACY_STALE_AFTER_MS),
    },
  ];
}

export interface EvaluationRetryRow {
  ai_evaluation_status: string | null | undefined;
  updated_at: string | null | undefined;
  ai_evaluation_generation?: string | null;
}

function matches(row: EvaluationRetryRow, condition: EvaluationRetryCondition): boolean {
  if (!condition.statuses.includes(row.ai_evaluation_status ?? 'idle')) return false;
  if (condition.generation === 'set' && !row.ai_evaluation_generation) return false;
  if (condition.generation === 'unset' && row.ai_evaluation_generation) return false;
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
