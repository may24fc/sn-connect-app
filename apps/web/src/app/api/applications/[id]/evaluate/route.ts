import { type NextRequest, NextResponse } from 'next/server';
import { getAuthedSupabase, hasAtsAccess } from '../../../jobs/_lib';
import {
  getApplicationEvaluationStatus,
  queueApplicationForEvaluation,
  revertEvaluationEnqueue,
} from '@/lib/ats/evaluation';
import { evaluationEventId } from '@/lib/ats/evaluation-generation';
import { inngest } from '@/lib/inngest/client';
import { logEvent } from '@/lib/observability/logger';

interface Params {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/applications/[id]/evaluate
 *
 * Manually trigger (or re-trigger) AI evaluation for a single application.
 * If the application already has parsed_resume_markdown, fires ats/resume.parsed directly.
 * If it only has a cv_url/resume_url, fires ats/resume.upload to parse first.
 *
 * Accepted only from a state an evaluation may be requested from (`canRequestEvaluation` in
 * lib/ats/resume-parse-timing.ts): nothing running, or a `queued`/`parsing`/`evaluating` row with
 * an enqueue generation, old enough that no live run can still be working on it. The check, the
 * change to `queued` and a new generation are one conditional update, so concurrent requests
 * enqueue once, and runs of any earlier enqueue can no longer write the row. The event carries the
 * generation and its id is derived from it, so a resend is deduplicated. If the event cannot be
 * sent, the enqueue is undone (`failed`, retryable at once); if that also fails, the `queued` row
 * becomes retryable once stale.
 */
export async function POST(_request: NextRequest, { params }: Params) {
  try {
    const { id } = await params;
    const { supabase, user, role, hasAtsGrant, error: authError } = await getAuthedSupabase();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!hasAtsAccess(role, hasAtsGrant)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { data: application, error: fetchError } = await supabase
      .from('job_applications')
      .select('id, parsed_resume_markdown, cv_url, resume_url, job_posting_id')
      .eq('id', id)
      .is('deleted_at', null)
      .single();

    if (fetchError || !application) {
      return NextResponse.json({ error: 'Application not found' }, { status: 404 });
    }

    if (!application.job_posting_id) {
      return NextResponse.json(
        { error: 'Application is not linked to a job posting' },
        { status: 400 },
      );
    }

    const filePath = application.resume_url ?? application.cv_url;
    if (!(application.parsed_resume_markdown || filePath)) {
      return NextResponse.json(
        { error: 'Application has no resume file to evaluate' },
        { status: 400 },
      );
    }

    const generation = await queueApplicationForEvaluation(id);
    if (!generation) {
      const currentStatus = await getApplicationEvaluationStatus(id);
      return NextResponse.json(
        { error: `Application is already being processed (${currentStatus})` },
        { status: 409 },
      );
    }

    // Resume already parsed (including a parse cancelled after it saved the text): evaluate it.
    // Otherwise parse first.
    const parsed = Boolean(application.parsed_resume_markdown);
    try {
      if (parsed) {
        await inngest.send({
          id: evaluationEventId('parsed', generation),
          name: 'ats/resume.parsed',
          data: { applicationId: id, generation },
        });
      } else {
        await inngest.send({
          id: evaluationEventId('upload', generation),
          name: 'ats/resume.upload',
          data: { applicationId: id, filePath: filePath as string, generation },
        });
      }
    } catch {
      let reverted = false;
      try {
        reverted = await revertEvaluationEnqueue(id, generation);
      } catch {
        // The row stays `queued` and becomes retryable once stale.
      }
      logEvent('error', 'ats_evaluation_enqueue_failed', { reverted });
      return NextResponse.json(
        { error: 'Failed to queue application for evaluation. Try again.' },
        { status: 502 },
      );
    }

    return NextResponse.json({
      data: {
        status: parsed ? 'evaluation_queued' : 'parse_and_evaluation_queued',
        applicationId: id,
      },
    });
  } catch (err) {
    console.error('Error in POST /api/applications/[id]/evaluate:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
