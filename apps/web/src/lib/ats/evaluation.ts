import { evaluationRetryConditions } from '@/lib/ats/resume-parse-timing';
import { createSupabaseAdminClient } from '@/lib/supabase/server';

export type AtsEvaluationStatus =
  | 'idle'
  | 'queued'
  | 'parsing'
  | 'evaluating'
  | 'completed'
  | 'failed';

export async function updateApplicationEvaluationStatus(
  applicationId: string,
  status: AtsEvaluationStatus,
): Promise<void> {
  const supabase = createSupabaseAdminClient();

  const { error } = await supabase
    .from('job_applications')
    .update({
      ai_evaluation_status: status,
      updated_at: new Date().toISOString(),
    })
    .eq('id', applicationId)
    .is('deleted_at', null);

  if (error) {
    throw new Error(`Failed to update ATS evaluation status: ${error.message}`);
  }
}

export async function getApplicationEvaluationStatus(
  applicationId: string,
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

export async function claimApplicationEvaluationStatus(
  applicationId: string,
  nextStatus: Extract<AtsEvaluationStatus, 'parsing' | 'evaluating'>,
  allowedCurrentStatuses: AtsEvaluationStatus[],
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
 * enqueues. Clears the previous result and any parse claim. Returns the row's new `updated_at`
 * (set by the database trigger), which identifies this enqueue, or null when the row is busy or was
 * taken by another request.
 */
export async function queueApplicationForEvaluation(
  applicationId: string,
  now: number = Date.now(),
): Promise<string | null> {
  const supabase = createSupabaseAdminClient();

  for (const condition of evaluationRetryConditions(now)) {
    let query = supabase
      .from('job_applications')
      .update({
        ai_evaluation_status: 'queued',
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
    if (condition.runId === 'set') query = query.not('ai_evaluation_run_id', 'is', null);
    if (condition.runId === 'unset') query = query.is('ai_evaluation_run_id', null);
    if (condition.writtenBefore) query = query.lt('updated_at', condition.writtenBefore);

    const { data, error } = await query.select('updated_at').maybeSingle();
    if (error) {
      throw new Error(`Failed to queue ATS evaluation: ${error.code}`);
    }
    if (data) return data.updated_at;
  }

  return null;
}

/**
 * Undoes an enqueue whose event may not have been sent: `queued` → `failed`, only if the row is
 * still exactly as that enqueue left it (`queuedAt`). `failed` can be retried at once; if the
 * event did arrive after all, its run claims `failed` rows too. If this write also fails, the row
 * stays `queued` and becomes retryable after `QUEUED_STALE_AFTER_MS`.
 */
export async function revertEvaluationEnqueue(
  applicationId: string,
  queuedAt: string,
): Promise<boolean> {
  const supabase = createSupabaseAdminClient();

  const { data, error } = await supabase
    .from('job_applications')
    .update({ ai_evaluation_status: 'failed', updated_at: new Date().toISOString() })
    .eq('id', applicationId)
    .eq('ai_evaluation_status', 'queued')
    .eq('updated_at', queuedAt)
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to revert ATS enqueue: ${error.code}`);
  }

  return Boolean(data);
}

/**
 * A résumé parse run (`runId`) claims the row: `parsing`, stamped with the run id, only from a
 * state with nothing running.
 */
export async function claimResumeParse(applicationId: string, runId: string): Promise<boolean> {
  const supabase = createSupabaseAdminClient();

  const { data, error } = await supabase
    .from('job_applications')
    .update({
      ai_evaluation_status: 'parsing',
      ai_evaluation_run_id: runId,
      updated_at: new Date().toISOString(),
    })
    .eq('id', applicationId)
    .is('deleted_at', null)
    .in('ai_evaluation_status', ['idle', 'queued', 'failed'])
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to claim résumé parse: ${error.code}`);
  }

  return Boolean(data);
}

/**
 * Every write by which a parse run releases its claim (saved text → `queued`, rejected or failed →
 * `failed`). Applies only while the row is still `parsing` under this run's id, so a run that lost
 * its claim (cancelled, then retried by someone else) cannot overwrite a newer run's state.
 * Returns false when the claim is gone.
 */
export async function releaseResumeParse(
  applicationId: string,
  runId: string,
  values: { ai_evaluation_status: 'queued' | 'failed' } & Record<string, string | null>,
): Promise<boolean> {
  const supabase = createSupabaseAdminClient();

  const { data, error } = await supabase
    .from('job_applications')
    .update({ ...values, ai_evaluation_run_id: null, updated_at: new Date().toISOString() })
    .eq('id', applicationId)
    .is('deleted_at', null)
    .eq('ai_evaluation_status', 'parsing')
    .eq('ai_evaluation_run_id', runId)
    .select('id')
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to release résumé parse: ${error.code}`);
  }

  return Boolean(data);
}
