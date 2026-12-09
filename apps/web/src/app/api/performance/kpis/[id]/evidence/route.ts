import { createKPIEvidenceSchema } from '@/lib/schemas/performance.schema';
import { removeRecordFile, signRecordFile } from '@/lib/storage/record-storage.server';
import { buildPreferredDisplayName } from '@/lib/user-display';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  getAuthedPerformanceContext,
  isPerformanceAdmin,
  resolveEmployeeIdForUser,
} from '../../../_lib';

const KPI_EVIDENCE_BUCKET = 'kpi-evidence';
const deleteEvidenceSchema = z.object({ kpiId: z.string().uuid(), evidenceId: z.string().uuid() });

// JSON bodies carry links and notes only; a stored file key is never taken from the client.
const createKPIEvidenceJsonSchema = createKPIEvidenceSchema.refine(
  (value) => value.evidenceType !== 'file',
  { message: 'File evidence cannot be submitted as JSON', path: ['evidenceType'] }
);

/** Evidence files live under `<submitter user id>/<kpi id>/`. */
function evidenceKeyPrefix(submittedBy: string, kpiId: string): string[] {
  return [submittedBy, kpiId];
}

/**
 * GET /api/performance/kpis/[id]/evidence
 * List evidence items for a KPI
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: kpiId } = await params;
    const { supabaseAdmin, user, role, error } = await getAuthedPerformanceContext();

    if (error || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Verify KPI exists
    const { data: kpi, error: kpiError } = await supabaseAdmin
      .from('kpis')
      .select('id, employee_id')
      .eq('id', kpiId)
      .maybeSingle();

    if (kpiError || !kpi) {
      return NextResponse.json({ error: 'KPI not found' }, { status: 404 });
    }

    // Same rule as OKR target evidence: the KPI owner or a performance admin.
    if (!isPerformanceAdmin(role)) {
      const ownEmployeeId = await resolveEmployeeIdForUser(supabaseAdmin, user.id);
      if (!ownEmployeeId || ownEmployeeId !== kpi.employee_id) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
    }

    const { data: evidence, error: fetchError } = await supabaseAdmin
      .from('kpi_evidence')
      .select('*')
      .eq('kpi_id', kpiId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (fetchError) {
      return NextResponse.json({ error: 'Failed to fetch evidence' }, { status: 500 });
    }

    // Resolve submitter names
    const submitterIds = [...new Set((evidence || []).map((e) => e.submitted_by))];
    const namesMap = new Map<string, string>();

    if (submitterIds.length > 0) {
      const { data: employees } = await supabaseAdmin
        .from('employees')
        .select('user_id, first_name, last_name, preferred_name')
        .in('user_id', submitterIds)
        .is('deleted_at', null);

      for (const emp of employees || []) {
        namesMap.set(
          emp.user_id,
          buildPreferredDisplayName(emp.preferred_name, emp.first_name, emp.last_name)
        );
      }
    }

    const enriched = await Promise.all(
      (evidence || []).map(async (item) => {
        const downloadUrl =
          item.evidence_type === 'file'
            ? await signRecordFile(
                supabaseAdmin.storage.from(KPI_EVIDENCE_BUCKET),
                item.content,
                evidenceKeyPrefix(item.submitted_by, kpiId),
                60 * 10
              )
            : null;

        return {
          ...item,
          submitted_by_name: namesMap.get(item.submitted_by) || 'Unknown',
          download_url: downloadUrl,
        };
      })
    );

    return NextResponse.json({ data: enriched });
  } catch (err) {
    console.error('GET /api/performance/kpis/[id]/evidence error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * POST /api/performance/kpis/[id]/evidence
 * Submit evidence for a KPI (links, notes, or file metadata)
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: kpiId } = await params;
    const { supabaseAdmin, user, error } = await getAuthedPerformanceContext();

    if (error || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    const parsed = createKPIEvidenceJsonSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    // Verify KPI exists and user owns it
    const { data: kpi, error: kpiError } = await supabaseAdmin
      .from('kpis')
      .select('id, employee_id')
      .eq('id', kpiId)
      .maybeSingle();

    if (kpiError || !kpi) {
      return NextResponse.json({ error: 'KPI not found' }, { status: 404 });
    }

    // Check that the user is the KPI owner
    const employeeId = await resolveEmployeeIdForUser(supabaseAdmin, user.id);
    if (!employeeId || employeeId !== kpi.employee_id) {
      return NextResponse.json(
        { error: 'Only the KPI owner can submit evidence' },
        { status: 403 }
      );
    }

    const insertPayload: Record<string, unknown> = {
      kpi_id: kpiId,
      submitted_by: user.id,
      evidence_type: parsed.data.evidenceType,
      content: parsed.data.content,
      label: parsed.data.label || null,
    };

    const { data: evidence, error: insertError } = await supabaseAdmin
      .from('kpi_evidence')
      .insert(insertPayload)
      .select('*')
      .single();

    if (insertError || !evidence) {
      console.error('Error creating KPI evidence:', insertError);
      return NextResponse.json({ error: 'Failed to submit evidence' }, { status: 500 });
    }

    return NextResponse.json({ data: evidence }, { status: 201 });
  } catch (err) {
    console.error('POST /api/performance/kpis/[id]/evidence error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * DELETE /api/performance/kpis/[id]/evidence
 * Soft-delete an evidence item (pass evidenceId as query param)
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: kpiId } = await params;
    const { supabaseAdmin, user, error } = await getAuthedPerformanceContext();

    if (error || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const ids = deleteEvidenceSchema.safeParse({
      kpiId,
      evidenceId: request.nextUrl.searchParams.get('evidenceId'),
    });
    if (!ids.success) {
      return NextResponse.json({ error: 'A valid evidenceId is required' }, { status: 400 });
    }
    const { evidenceId } = ids.data;

    // Verify evidence exists on this KPI and user is the submitter
    const { data: evidence, error: fetchError } = await supabaseAdmin
      .from('kpi_evidence')
      .select('id, submitted_by, evidence_type, content')
      .eq('id', evidenceId)
      .eq('kpi_id', ids.data.kpiId)
      .is('deleted_at', null)
      .maybeSingle();

    if (fetchError || !evidence) {
      return NextResponse.json({ error: 'Evidence not found' }, { status: 404 });
    }

    if (evidence.submitted_by !== user.id) {
      return NextResponse.json(
        { error: 'Only the submitter can delete evidence' },
        { status: 403 }
      );
    }

    const { error: deleteError } = await supabaseAdmin
      .from('kpi_evidence')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', evidenceId);

    if (deleteError) {
      return NextResponse.json({ error: 'Failed to delete evidence' }, { status: 500 });
    }

    // Matches OKR evidence: the uploaded file goes with the record. The row is already
    // hidden, so a failed removal only leaves an unreachable file in the private bucket.
    // Only a key under this KPI's own evidence folder is removed.
    if (evidence.evidence_type === 'file') {
      const { error: removeError } = await removeRecordFile(
        supabaseAdmin.storage.from(KPI_EVIDENCE_BUCKET),
        evidence.content,
        evidenceKeyPrefix(evidence.submitted_by, ids.data.kpiId)
      );
      if (removeError) console.error('Failed to remove KPI evidence file:', removeError);
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/performance/kpis/[id]/evidence error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
