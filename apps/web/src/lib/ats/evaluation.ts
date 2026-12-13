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
 * enqueues. The same write mints a new generation, so every run of an earlier enqueue (a delayed
 * event, a stranded run) can no longer write the row. Clears the previous result. Returns the new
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

/**
 * One fenced status write: `next` (plus `values`) only while the row is in one of `from` and carries
 * `generation`. Returns false when it matched no row (another generation owns it, or it moved on).
 */
async function fencedStatusWrite(
  applicationId: string,
  generation: EvaluationGeneration,
  from: ReadonlyArray<AtsEvaluationStatus>,
  next: AtsEvaluationStatus,
  values: Record<string, unknown>,
  failure: string
): Promise<boolean> {
  const supabase = createSupabaseAdminClient();

  const query = supabase
    .from('job_applications')
    .update({ ...values, ai_evaluation_status: next, updated_at: new Date().toISOString() })
    .eq('id', applicationId)
    .is('deleted_at', null)
    .in('ai_evaluation_status', [...from]);

  const { data, error } = await fenced(query, generation).select('id').maybeSingle();

  if (error) {
    throw new Error(`${failure}: ${error.code}`);
  }

  return Boolean(data);
}

/**
 * The résumé parser claims the row (`parsing`). With a generation it also accepts `parsing` under
 * that same generation, so a retry of the claim step after its result was lost re-applies instead
 * of reporting the row as taken. Without one (an event from a sender that predates generations) it
 * keeps the previous rule: only from a state with nothing running.
 */
export function claimResumeParse(
  applicationId: string,
  generation: EvaluationGeneration
): Promise<boolean> {
  return fencedStatusWrite(
    applicationId,
    generation,
    generation === null ? ['idle', 'queued', 'failed'] : ['queued', 'parsing'],
    'parsing',
    {},
    'Failed to claim résumé parse'
  );
}

/**
 * Saves the parsed text and contact details (`parsing` → `queued`, waiting for evaluation). Also
 * accepts `queued` under the same generation, so a retry of the save step after the save committed
 * writes the same values again and succeeds, and the run goes on to send the evaluation event.
 */
export function saveResumeParse(
  applicationId: string,
  generation: EvaluationGeneration,
  values: Record<string, string | null>
): Promise<boolean> {
  return fencedStatusWrite(
    applicationId,
    generation,
    ['parsing', 'queued'],
    'queued',
    values,
    'Failed to save résumé parse'
  );
}

/** A parse that was rejected or failed: `parsing` → `failed`, under the same generation only. */
export function releaseResumeParse(
  applicationId: string,
  generation: EvaluationGeneration
): Promise<boolean> {
  return fencedStatusWrite(
    applicationId,
    generation,
    ['parsing'],
    'failed',
    {},
    'Failed to release résumé parse'
  );
}

/**
 * The evaluator claims the row (`evaluating`). With a generation it also accepts `evaluating`
 * under that same generation (a retried claim step). Without one, the previous rule.
 */
export function claimResumeEvaluation(
  applicationId: string,
  generation: EvaluationGeneration
): Promise<boolean> {
  return fencedStatusWrite(
    applicationId,
    generation,
    generation === null ? ['queued', 'failed'] : ['queued', 'evaluating'],
    'evaluating',
    {},
    'Failed to claim evaluation'
  );
}

/**
 * Saves the evaluation result (`evaluating` → `completed`). Also accepts `completed` under the same
 * generation, so a retried save step re-applies the same values.
 */
export function saveResumeEvaluation(
  applicationId: string,
  generation: EvaluationGeneration,
  values: Record<string, unknown>
): Promise<boolean> {
  return fencedStatusWrite(
    applicationId,
    generation,
    ['evaluating', 'completed'],
    'completed',
    values,
    'Failed to save evaluation'
  );
}

/** An evaluation that failed: `queued` or `evaluating` → `failed`, under the same generation only. */
export function failResumeEvaluation(
  applicationId: string,
  generation: EvaluationGeneration
): Promise<boolean> {
  return fencedStatusWrite(
    applicationId,
    generation,
    ['queued', 'evaluating'],
    'failed',
    {},
    'Failed to mark evaluation failed'
  );
}
