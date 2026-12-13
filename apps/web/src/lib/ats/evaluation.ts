import { newEvaluationGeneration } from '@/lib/ats/evaluation-generation';
import { evaluationRetryConditions } from '@/lib/ats/resume-parse-timing';
import { createSupabaseAdminClient } from '@/lib/supabase/server';

export type AtsEvaluationStatus =
  | 'idle'
  | 'queued'
  | 'parsing'
  | 'evaluating'
  | 'completed'
  | 'failed';

/**
 * The enqueue generation an event belongs to (evaluation-generation.ts), or null for an event sent
 * without one (the legacy parser, or a sender deployed before generations existed). Every write
 * below is fenced to it: with a generation, only while the row still carries that generation; with
 * null, only while the row has none. So a run of an older enqueue, or a legacy run, cannot change a
 * row that has since been enqueued again.
 */
export type EvaluationGeneration = string | null;

const GENERATION_COLUMN = 'ai_evaluation_generation';

interface GenerationFilterable<Q> {
  eq(column: typeof GENERATION_COLUMN, value: string): Q;
  is(column: typeof GENERATION_COLUMN, value: null): Q;
}

function fenced<Q extends GenerationFilterable<Q>>(query: Q, generation: EvaluationGeneration): Q {
  return generation === null
    ? query.is(GENERATION_COLUMN, null)
    : query.eq(GENERATION_COLUMN, generation);
}

/**
 * Legacy parser only (parse-resume-legacy.ts): sets the status on a row that has no generation.
 * A row enqueued since then carries one, so a legacy run cannot touch it.
 */
export async function updateApplicationEvaluationStatus(
  applicationId: string,
  status: AtsEvaluationStatus
): Promise<void> {
  const supabase = createSupabaseAdminClient();

  const { error } = await supabase
    .from('job_applications')
    .update({
      ai_evaluation_status: status,
      updated_at: new Date().toISOString(),
    })
    .eq('id', applicationId)
    .is('deleted_at', null)
    .is(GENERATION_COLUMN, null);

  if (error) {
    throw new Error(`Failed to update ATS evaluation status: ${error.message}`);
  }
}

export async function getApplicationEvaluationStatus(
  applicationId: string
): Promise<AtsEvaluationStatus | null> {
  const supabase = createSupabaseAdminClient();

  const { data, error } = await supabase
    .from('job_applications')
    .select('ai_evaluation_status')
    .eq('id', applicationId)
    .is('deleted_at', null)
    .single();

  if (error) {
    throw new Error(`Failed to fetch ATS evaluation status: ${error.message}`);
  }

  return (data?.ai_evaluation_status as AtsEvaluationStatus | null) ?? null;
}

/** Legacy parser only: claims a row that has no generation (see `updateApplicationEvaluationStatus`). */
export async function claimApplicationEvaluationStatus(
  applicationId: string,
  nextStatus: Extract<AtsEvaluationStatus, 'parsing' | 'evaluating'>,
  allowedCurrentStatuses: AtsEvaluationStatus[]
): Promise<boolean> {
  const supabase = createSupabaseAdminClient();

  const { data, error } = await supabase
    .from('job_applications')
    .update({
      ai_evaluation_status: nextStatus,
      updated_at: new Date().toISOString(),
    })
    .eq('id', applicationId)
    .is('deleted_at', null)
    .is(GENERATION_COLUMN, null)
    .in('ai_evaluation_status', allowedCurrentStatuses)
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to claim ATS evaluation status: ${error.message}`);
  }

  return Boolean(data);
}

/**
 * Queues an application for a new evaluation, only if it is still in a state an evaluation may be
 * requested from (`evaluationRetryConditions`). Each condition is one conditional update; a row
 * matches at most one, and once queued it matches none, so of two racing requests only one
 * enqueues. The same write mints a new generation and clears the run id, so every run of an earlier
 * enqueue (a delayed event, a stranded run, or a legacy run, whose writes need no generation) can
 * no longer write the row. Clears the previous result. Returns the new
 * generation, or null when the row is busy or another request took it.
 */
export async function queueApplicationForEvaluation(
  applicationId: string,
  now: number = Date.now()
): Promise<string | null> {
  const supabase = createSupabaseAdminClient();
  const generation = newEvaluationGeneration();

  for (const condition of evaluationRetryConditions(now)) {
    let query = supabase
      .from('job_applications')
      .update({
        ai_evaluation_status: 'queued',
        ai_evaluation_generation: generation,
        ai_evaluation_run_id: null,
        ai_match_score: null,
        ai_top_strengths: null,
        ai_missing_requirements: null,
        ai_executive_summary: null,
        ai_evaluated_at: null,
        ai_evaluation_model: null,
        updated_at: new Date(now).toISOString(),
      })
      .eq('id', applicationId)
      .is('deleted_at', null)
      .in('ai_evaluation_status', [...condition.statuses]);
    if (condition.generation === 'set') query = query.not(GENERATION_COLUMN, 'is', null);
    if (condition.generation === 'unset') query = query.is(GENERATION_COLUMN, null);
    if (condition.writtenBefore) query = query.lt('updated_at', condition.writtenBefore);

    const { data, error } = await query.select('id').maybeSingle();
    if (error) {
      throw new Error(`Failed to queue ATS evaluation: ${error.code}`);
    }
    if (data) return generation;
  }

  return null;
}

/**
 * Undoes an enqueue whose event may not have been sent: `queued` → `failed`, only while the row is
 * still queued under that enqueue's generation. `failed` can be retried at once, and the retry mints
 * a new generation, so if the event did arrive after all its run changes nothing. If this write
 * also fails, the row stays `queued` and becomes retryable after `QUEUED_STALE_AFTER_MS`.
 */
export async function revertEvaluationEnqueue(
  applicationId: string,
  generation: string
): Promise<boolean> {
  const supabase = createSupabaseAdminClient();

  const { data, error } = await supabase
    .from('job_applications')
    .update({ ai_evaluation_status: 'failed', updated_at: new Date().toISOString() })
    .eq('id', applicationId)
    .eq('ai_evaluation_status', 'queued')
    .eq(GENERATION_COLUMN, generation)
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to revert ATS enqueue: ${error.code}`);
  }

  return Boolean(data);
}

/** The Inngest run that holds a row's current claim (parse, then evaluation); see `fencedStatusWrite`. */
const RUN_COLUMN = 'ai_evaluation_run_id';

interface FencedWrite {
  applicationId: string;
  generation: EvaluationGeneration;
  from: ReadonlyArray<AtsEvaluationStatus>;
  /** Run precondition: this run id, `null` for no run, or omitted for any. */
  run?: string | null;
  next: AtsEvaluationStatus;
  values?: Record<string, unknown>;
  failure: string;
}

/**
 * One fenced status write: `next` (plus `values`) only while the row is in one of `from`, carries
 * `generation` and meets the run precondition. Returns false when it matched no row (another
 * enqueue or another run owns it, or it moved on).
 *
 * The generation separates enqueues; the run id separates Inngest runs of the same enqueue (a
 * dashboard rerun, or a resend after the deduplication window, starts a new run of the same event).
 * A claim records the run's id, and every later write by that run requires it, so a second run of
 * the same event finds nothing it may claim and cannot overwrite the first run's result.
 */
async function fencedStatusWrite(write: FencedWrite): Promise<boolean> {
  const supabase = createSupabaseAdminClient();

  let query = supabase
    .from('job_applications')
    .update({
      ...write.values,
      ai_evaluation_status: write.next,
      updated_at: new Date().toISOString(),
    })
    .eq('id', write.applicationId)
    .is('deleted_at', null)
    .in('ai_evaluation_status', [...write.from]);
  query = fenced(query, write.generation);
  if (write.run === null) query = query.is(RUN_COLUMN, null);
  else if (write.run !== undefined) query = query.eq(RUN_COLUMN, write.run);

  const { data, error } = await query.select('id').maybeSingle();

  if (error) {
    throw new Error(`${write.failure}: ${error.code}`);
  }

  return Boolean(data);
}

/**
 * The résumé parser (run `runId`) claims the row: `parsing`, stamped with its run id. From `queued`
 * only while no run holds the row (an enqueue clears the run id; a saved parse keeps it), so a
 * second run of the same event cannot claim it. Also accepts `parsing` under the same generation
 * and the same run: a retry of the claim step after its result was lost. Without a generation (an
 * event from a sender that predates generations) the previous rule applies to the first claim.
 */
export async function claimResumeParse(
  applicationId: string,
  generation: EvaluationGeneration,
  runId: string
): Promise<boolean> {
  const failure = 'Failed to claim résumé parse';
  const claimed = await fencedStatusWrite({
    applicationId,
    generation,
    from: generation === null ? ['idle', 'queued', 'failed'] : ['queued'],
    run: null,
    next: 'parsing',
    values: { [RUN_COLUMN]: runId },
    failure,
  });
  if (claimed) return true;
  return fencedStatusWrite({
    applicationId,
    generation,
    from: ['parsing'],
    run: runId,
    next: 'parsing',
    failure,
  });
}

/**
 * Saves the parsed text and contact details (`parsing` → `queued`, waiting for evaluation), only
 * under this generation and this run. The run id stays on the row, so no other parse run can claim
 * it. Also accepts `queued` under the same generation and run: a retry of the save step after the
 * save committed re-applies, and the run goes on to send the evaluation event.
 */
export function saveResumeParse(
  applicationId: string,
  generation: EvaluationGeneration,
  runId: string,
  values: Record<string, string | null>
): Promise<boolean> {
  return fencedStatusWrite({
    applicationId,
    generation,
    from: ['parsing', 'queued'],
    run: runId,
    next: 'queued',
    values,
    failure: 'Failed to save résumé parse',
  });
}

/** A parse that was rejected or failed: `parsing` → `failed`, under this generation and run only. */
export function releaseResumeParse(
  applicationId: string,
  generation: EvaluationGeneration,
  runId: string
): Promise<boolean> {
  return fencedStatusWrite({
    applicationId,
    generation,
    from: ['parsing'],
    run: runId,
    next: 'failed',
    failure: 'Failed to release résumé parse',
  });
}

/**
 * The evaluator (run `runId`) claims the row: `queued` → `evaluating`, stamped with its run id.
 * Also accepts `evaluating` under the same generation and run (a retried claim step). Once claimed
 * the row is no longer `queued`, so a second run of the same event cannot claim it. Without a
 * generation, the previous rule for the first claim.
 */
export async function claimResumeEvaluation(
  applicationId: string,
  generation: EvaluationGeneration,
  runId: string
): Promise<boolean> {
  const failure = 'Failed to claim evaluation';
  const claimed = await fencedStatusWrite({
    applicationId,
    generation,
    from: generation === null ? ['queued', 'failed'] : ['queued'],
    next: 'evaluating',
    values: { [RUN_COLUMN]: runId },
    failure,
  });
  if (claimed) return true;
  return fencedStatusWrite({
    applicationId,
    generation,
    from: ['evaluating'],
    run: runId,
    next: 'evaluating',
    failure,
  });
}

/**
 * Runs whose event has no generation may have been claimed before run ids existed (an evaluation in
 * flight at deploy): their row has no run id. Such a run's writes also accept a row with no run id,
 * still only where the generation is NULL, so they cannot touch a row enqueued since.
 */
async function evaluationRunWrite(
  write: Omit<FencedWrite, 'run'> & { runId: string }
): Promise<boolean> {
  const { runId, ...rest } = write;
  if (await fencedStatusWrite({ ...rest, run: runId })) return true;
  return write.generation === null ? fencedStatusWrite({ ...rest, run: null }) : false;
}

/**
 * Saves the evaluation result (`evaluating` → `completed`), only under this generation and run.
 * Also accepts `completed` under the same generation and run, so a retried save step re-applies;
 * another run's result is never overwritten.
 */
export function saveResumeEvaluation(
  applicationId: string,
  generation: EvaluationGeneration,
  runId: string,
  values: Record<string, unknown>
): Promise<boolean> {
  return evaluationRunWrite({
    applicationId,
    generation,
    runId,
    from: ['evaluating', 'completed'],
    next: 'completed',
    values,
    failure: 'Failed to save evaluation',
  });
}

/**
 * An evaluation that failed: `evaluating` → `failed`, under this generation and run only. If the
 * claim itself failed, the row stays `queued` and becomes retryable once stale.
 */
export function failResumeEvaluation(
  applicationId: string,
  generation: EvaluationGeneration,
  runId: string
): Promise<boolean> {
  return evaluationRunWrite({
    applicationId,
    generation,
    runId,
    from: ['evaluating'],
    next: 'failed',
    failure: 'Failed to mark evaluation failed',
  });
}
