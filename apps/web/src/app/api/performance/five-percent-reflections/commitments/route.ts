import { internalErrorResponse } from '@/lib/api/responses';
import { HttpError, withRoute } from '@/lib/api/route';
import { logActivity } from '@/lib/audit';
import {
  COMMITMENT_COLUMNS,
  type CommitmentFields,
  commitmentCompletionColumn,
  toCommitments,
} from '@/lib/performance/five-percent-commitments';
import { updateFivePercentCommitmentSchema } from '@/lib/schemas/performance.schema';
import { NextResponse } from 'next/server';
import { requirePerformanceUser } from '../../_lib';

type CommitmentRow = CommitmentFields & { id: string; user_id: string; month_key: string };

function toPayload(row: CommitmentRow) {
  return {
    reflectionId: row.id,
    monthKey: row.month_key,
    commitments: toCommitments(row),
  };
}

/**
 * GET /api/performance/five-percent-reflections/commitments
 *
 * The caller's commitments from their latest 5% Reflection, or `null` when
 * they have not submitted one.
 */
export const GET = withRoute(
  {
    name: 'GET /api/performance/five-percent-reflections/commitments',
    auth: requirePerformanceUser,
  },
  async ({ auth }) => {
    const { data, error } = await auth.supabase
      .from('five_percent_reflections')
      .select(COMMITMENT_COLUMNS)
      .eq('user_id', auth.user.id)
      .is('deleted_at', null)
      .order('month_key', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      return internalErrorResponse(
        'GET /api/performance/five-percent-reflections/commitments',
        error,
        'Failed to load commitments'
      );
    }

    return NextResponse.json({ data: data ? toPayload(data as CommitmentRow) : null });
  }
);

/**
 * PATCH /api/performance/five-percent-reflections/commitments
 *
 * Marks one of the caller's own commitments done or open. Only the owner can
 * tick their commitments; admins see progress but cannot change it.
 */
export const PATCH = withRoute(
  {
    name: 'PATCH /api/performance/five-percent-reflections/commitments',
    auth: requirePerformanceUser,
    body: updateFivePercentCommitmentSchema,
  },
  async ({ auth, body }) => {
    const context = 'PATCH /api/performance/five-percent-reflections/commitments';
    const column = commitmentCompletionColumn(body.area);

    const { data: existingRow, error: lookupError } = await auth.supabase
      .from('five_percent_reflections')
      .select(COMMITMENT_COLUMNS)
      .eq('id', body.reflectionId)
      .eq('user_id', auth.user.id)
      .is('deleted_at', null)
      .maybeSingle();

    if (lookupError) {
      return internalErrorResponse(context, lookupError, 'Failed to update commitment');
    }
    if (!existingRow) {
      throw new HttpError(404, 'Reflection not found');
    }
    const existing = existingRow as CommitmentRow;

    // Repeating the current state keeps the original completion time.
    if (Boolean(existing[column]) === body.completed) {
      return NextResponse.json({ data: toPayload(existing) });
    }

    const { data: updatedRow, error: updateError } = await auth.supabase
      .from('five_percent_reflections')
      .update({ [column]: body.completed ? new Date().toISOString() : null })
      .eq('id', existing.id)
      .eq('user_id', auth.user.id)
      .select(COMMITMENT_COLUMNS)
      .single();

    if (updateError || !updatedRow) {
      return internalErrorResponse(context, updateError, 'Failed to update commitment');
    }
    const updated = updatedRow as CommitmentRow;

    logActivity(auth.supabaseAdmin, {
      userId: auth.user.id,
      action: body.completed
        ? 'complete_five_percent_commitment'
        : 'reopen_five_percent_commitment',
      tableName: 'five_percent_reflections',
      recordId: updated.id,
      metadata: { area: body.area, monthKey: updated.month_key },
    });

    return NextResponse.json({ data: toPayload(updated) });
  }
);
