import { rpcErrorResponse } from '@/lib/api/responses';
import { logActivity } from '@/lib/audit';
import { buildMonthlyExpenseReport } from '@/lib/expenses/monthly-report';
import { canReviewFinance, getFinanceContext } from '@/lib/finance/auth';
import { buildFinanceReportPackSupplement } from '@/lib/finance/report-pack';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const createSchema = z.object({ month: monthSchema, status: z.enum(['draft', 'final']) });

export async function GET(request: NextRequest) {
  const context = await getFinanceContext();
  if (!context.ok) return NextResponse.json({ error: context.error }, { status: context.status });
  if (!canReviewFinance(context.capabilities))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const month = monthSchema.safeParse(request.nextUrl.searchParams.get('month'));
  if (!month.success) return NextResponse.json({ error: 'Month must be YYYY-MM' }, { status: 400 });
  const snapshotId = request.nextUrl.searchParams.get('snapshot');
  if (snapshotId) {
    if (!z.string().uuid().safeParse(snapshotId).success)
      return NextResponse.json({ error: 'Invalid snapshot ID' }, { status: 400 });
    const saved = await (context.admin as any)
      .from('finance_report_snapshots')
      .select('id,report_month,status,report_data,exception_count,created_at,finalized_at')
      .eq('id', snapshotId)
      .eq('report_month', `${month.data}-01`)
      .single();
    if (saved.error || !saved.data)
      return NextResponse.json({ error: 'Snapshot not found' }, { status: 404 });
    return NextResponse.json(
      { data: saved.data },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  }
  const [monthly, supplement] = await Promise.all([
    buildMonthlyExpenseReport(context.admin, new Date(`${month.data}-01T00:00:00Z`)),
    buildFinanceReportPackSupplement(context.admin, month.data),
  ]);
  const report = { ...monthly, ...supplement };
  const { data: snapshots, error } = await (context.admin as any)
    .from('finance_report_snapshots')
    .select('id,status,exception_count,created_at,finalized_at')
    .eq('report_month', `${month.data}-01`)
    .order('created_at', { ascending: false });
  if (error) return NextResponse.json({ error: 'Could not load report history' }, { status: 500 });
  return NextResponse.json({ data: { report, snapshots } });
}

export async function POST(request: NextRequest) {
  const context = await getFinanceContext();
  if (!context.ok) return NextResponse.json({ error: context.error }, { status: context.status });
  if (!canReviewFinance(context.capabilities))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success)
    return NextResponse.json({ error: 'Invalid report request' }, { status: 400 });
  if (parsed.data.status === 'final')
    return NextResponse.json(
      { error: 'Finalization is paused while Finance confirms the complete blocking policy' },
      { status: 409 }
    );
  const [monthly, supplement] = await Promise.all([
    buildMonthlyExpenseReport(context.admin, new Date(`${parsed.data.month}-01T00:00:00Z`)),
    buildFinanceReportPackSupplement(context.admin, parsed.data.month),
  ]);
  const report = { ...monthly, ...supplement };
  const { data, error } = await (context.admin as any).rpc('create_finance_report_snapshot', {
    target_month: `${parsed.data.month}-01`,
    actor_id: context.user.id,
    payload: report,
    make_final: false,
  });
  if (error)
    return rpcErrorResponse(
      'POST /api/finance/reports',
      error,
      'Failed to save the report snapshot'
    );
  return NextResponse.json({ data: { id: data, status: parsed.data.status } }, { status: 201 });
}

/** DELETE /api/finance/reports?snapshot=<uuid> removes a draft; final snapshots are retained. */
export async function DELETE(request: NextRequest) {
  const context = await getFinanceContext();
  if (!context.ok) return NextResponse.json({ error: context.error }, { status: context.status });
  if (!canReviewFinance(context.capabilities))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const snapshotId = z.string().uuid().safeParse(request.nextUrl.searchParams.get('snapshot'));
  if (!snapshotId.success)
    return NextResponse.json({ error: 'Invalid snapshot ID' }, { status: 400 });
  const db = context.admin as any;
  const { data, error } = await db
    .from('finance_report_snapshots')
    .delete()
    .eq('id', snapshotId.data)
    .eq('status', 'draft')
    .select('id,report_month');
  if (error) return NextResponse.json({ error: 'Could not delete snapshot' }, { status: 500 });
  if (!data?.length)
    return NextResponse.json(
      { error: 'Only draft snapshots can be deleted; final snapshots are retained' },
      { status: 409 }
    );
  logActivity(context.admin, {
    userId: context.user.id,
    action: 'finance_report_snapshot_delete',
    tableName: 'finance_report_snapshots',
    recordId: snapshotId.data,
    metadata: { reportMonth: data[0].report_month },
  });
  return NextResponse.json({ data: { id: snapshotId.data } });
}
