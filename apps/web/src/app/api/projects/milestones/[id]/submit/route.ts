import { internalErrorResponse } from '@/lib/api/responses';
import { type NextRequest, NextResponse } from 'next/server';
import { logActivity } from '@/lib/audit';
import { getProjectAuthedContext, userCanAccessProject } from '../../../_lib';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/projects/milestones/{id}/submit
 * Completes a milestone directly once its checklist reaches 100%.
 */
export async function POST(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const auth = await getProjectAuthedContext();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { supabaseAdmin, supabase, user, role } = auth.context;

  const { data: milestone, error: fetchErr } = await supabaseAdmin
    .from('project_milestones')
    .select('id, project_id, status, progress_pct')
    .eq('id', id)
    .is('deleted_at', null)
    .maybeSingle();

  if (fetchErr)
    return internalErrorResponse(
      'POST /api/projects/milestones/[id]/submit',
      fetchErr,
      'Failed to submit milestone'
    );
  if (!milestone) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  if (!(await userCanAccessProject(supabaseAdmin, milestone.project_id, user.id, role))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  if (milestone.status === 'approved' || milestone.status === 'completed') {
    return NextResponse.json({ error: 'Already completed' }, { status: 409 });
  }

  const { data: checklist, error: checklistError } = await supabaseAdmin
    .from('project_checklist_items')
    .select('status')
    .eq('milestone_id', id);
  if (checklistError) {
    return internalErrorResponse(
      'POST /api/projects/milestones/[id]/submit',
      checklistError,
      'Failed to submit milestone'
    );
  }

  // The milestone card measures its checklist directly. Task rollups are a separate
  // progress signal and must not override an entirely completed checklist.
  const checklistComplete = checklist?.length
    ? checklist.every((item) => item.status === 'done')
    : (milestone.progress_pct ?? 0) >= 100;
  if (!checklistComplete) {
    return NextResponse.json(
      {
        error: checklist?.length
          ? 'All checklist items must be completed before marking the milestone complete'
          : 'All linked tasks must be completed before marking the milestone complete',
      },
      { status: 400 }
    );
  }

  const { data, error } = await supabaseAdmin
    .from('project_milestones')
    .update({
      status: 'completed',
      completed_at: new Date().toISOString(),
      completed_by: user.id,
    })
    .eq('id', id)
    .neq('status', 'completed')
    .select('*')
    .maybeSingle();

  if (error)
    return internalErrorResponse(
      'POST /api/projects/milestones/[id]/submit',
      error,
      'Failed to submit milestone'
    );
  if (!data) return NextResponse.json({ error: 'Already completed' }, { status: 409 });

  logActivity(supabase, {
    userId: user.id,
    action: 'milestone_completed',
    tableName: 'project_milestones',
    recordId: id,
    metadata: { projectId: milestone.project_id },
  });

  return NextResponse.json({ data });
}
