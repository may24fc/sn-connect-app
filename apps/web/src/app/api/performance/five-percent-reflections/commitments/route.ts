import { internalErrorResponse } from '@/lib/api/responses';
import { HttpError, withRoute } from '@/lib/api/route';
import { logActivity } from '@/lib/audit';
import {
  COMMITMENT_COLUMNS,
  type CommitmentFields,
  type MyCommitments,
  addMonths,
  commitmentArchivedColumn,
  commitmentCompletionColumn,
  commitmentReasonColumn,
  getCommitmentStatus,
  getCommitmentTrackingStartMonth,
  getManilaDateParts,
  toCommitmentItems,
  toCommitments,
} from '@/lib/performance/five-percent-commitments';
import { updateFivePercentCommitmentSchema } from '@/lib/schemas/performance.schema';
import { NextResponse } from 'next/server';
import { requirePerformanceUser } from '../../_lib';

type CommitmentRow = CommitmentFields & { id: string; user_id: string; month_key: string };

const HISTORY_MONTHS = 12;

/**
 * GET /api/performance/five-percent-reflections/commitments
 *
 * The caller's commitments from the last 12 months of 5% Reflections (from the
 * tracking start onward), newest first. The client splits them into current
 * commitments and the archive.
 */
export const GET = withRoute(
  {
    name: 'GET /api/performance/five-percent-reflections/commitments',
    auth: requirePerformanceUser,
  },
  async ({ auth }) => {
    const trackingStartMonth = getCommitmentTrackingStartMonth();
    const historyStart = addMonths(getManilaDateParts(new Date()).monthKey, -HISTORY_MONTHS);
    const windowStart = historyStart > trackingStartMonth ? historyStart : trackingStartMonth;

    const { data, error } = await auth.supabase
      .from('five_percent_reflections')
      .select(COMMITMENT_COLUMNS)
      .eq('user_id', auth.user.id)
      .is('deleted_at', null)
      .gte('month_key', windowStart)
      .order('month_key', { ascending: false });

    if (error) {
      return internalErrorResponse(
        'GET /api/performance/five-percent-reflections/commitments',
        error,
        'Failed to load commitments'
      );
    }

    const rows = (data ?? []) as Array<CommitmentRow>;
    const payload: MyCommitments = {
      latestMonthKey: rows[0]?.month_key ?? null,
      trackingStartMonth,
      items: rows.flatMap(toCommitmentItems),
    };
    return NextResponse.json({ data: payload });
  }
);

/**
 * PATCH /api/performance/five-percent-reflections/commitments
 *
 * Changes one of the caller's own commitments:
 * - `{ completed }` ticks it done (late is allowed, and clears any archive) or reopens it;
 * - `archive` with a reason, only once it is past due and not done;
 * - `update_reason` edits the reason of an archived commitment;
 * - `restore` takes it out of the archive.
 * Only the owner can change their commitments; anyone else gets 404.
 */
export const PATCH = withRoute(
  {
    name: 'PATCH /api/performance/five-percent-reflections/commitments',
    auth: requirePerformanceUser,
    body: updateFivePercentCommitmentSchema,
  },
  async ({ auth, body }) => {
    const context = 'PATCH /api/performance/five-percent-reflections/commitments';
    const completedColumn = commitmentCompletionColumn(body.area);
    const archivedColumn = commitmentArchivedColumn(body.area);
    const reasonColumn = commitmentReasonColumn(body.area);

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
    const now = new Date();
    const commitment = toCommitments(existing).find((item) => item.area === body.area);
    const status = commitment
      ? getCommitmentStatus(existing.month_key, commitment, now, getCommitmentTrackingStartMonth())
      : 'open';

    let update: Record<string, string | null>;
    let auditAction: string;

    if ('completed' in body) {
      // Repeating the current state keeps the original completion time.
      if (Boolean(existing[completedColumn]) === body.completed) {
        return NextResponse.json({ data: { items: toCommitmentItems(existing) } });
      }
      update = body.completed
        ? { [completedColumn]: now.toISOString(), [archivedColumn]: null, [reasonColumn]: null }
        : { [completedColumn]: null };
      auditAction = body.completed
        ? 'complete_five_percent_commitment'
        : 'reopen_five_percent_commitment';
    } else if (body.action === 'archive') {
      if (status !== 'overdue' && status !== 'not_done') {
        throw new HttpError(
          409,
          'Only commitments that are past due and not done can be archived.'
        );
      }
      update = {
        [archivedColumn]: existing[archivedColumn] ?? now.toISOString(),
        [reasonColumn]: body.reason,
      };
      auditAction = 'archive_five_percent_commitment';
    } else if (body.action === 'update_reason') {
      if (status !== 'not_done') {
        throw new HttpError(409, 'This commitment is not archived.');
      }
      update = { [reasonColumn]: body.reason };
      auditAction = 'update_five_percent_commitment_reason';
    } else {
      update = { [archivedColumn]: null, [reasonColumn]: null };
      auditAction = 'restore_five_percent_commitment';
    }

    const { data: updatedRow, error: updateError } = await auth.supabase
      .from('five_percent_reflections')
      .update(update)
      .eq('id', existing.id)
      .eq('user_id', auth.user.id)
      .select(COMMITMENT_COLUMNS)
      .single();

    if (updateError || !updatedRow) {
      return internalErrorResponse(context, updateError, 'Failed to update commitment');
    }
    const updated = updatedRow as CommitmentRow;

    // The reason can mention personal matters, so only its presence is audited.
    logActivity(auth.supabaseAdmin, {
      userId: auth.user.id,
      action: auditAction,
      tableName: 'five_percent_reflections',
      recordId: updated.id,
      metadata: { area: body.area, monthKey: updated.month_key },
    });

    return NextResponse.json({ data: { items: toCommitmentItems(updated) } });
  }
);
