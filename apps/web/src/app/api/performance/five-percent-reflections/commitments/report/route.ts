import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import { internalErrorResponse } from '@/lib/api/responses';
import { withRoute } from '@/lib/api/route';
import { logActivity } from '@/lib/audit';
import {
  getCommitmentReportFileName,
  renderCommitmentReportPdf,
} from '@/lib/performance/five-percent-commitment-report-pdf';
import {
  COMMITMENT_COLUMNS,
  type CommitmentReportReflection,
  buildCommitmentReport,
  getCommitmentTrackingStartMonth,
} from '@/lib/performance/five-percent-commitments';
import { fivePercentCommitmentReportQuerySchema } from '@/lib/schemas/performance.schema';
import { NextResponse } from 'next/server';
import { listPerformanceAudience, requirePerformanceManager } from '../../../_lib';

export const runtime = 'nodejs';

const ROUTE_NAME = 'GET /api/performance/five-percent-reflections/commitments/report';

/**
 * GET /api/performance/five-percent-reflections/commitments/report?monthKey=YYYY-MM
 *
 * Performance admins download a PDF of everyone's commitment progress for the
 * reflections written in that month, plus who has not submitted yet.
 */
export const GET = withRoute(
  {
    name: ROUTE_NAME,
    auth: requirePerformanceManager,
    query: fivePercentCommitmentReportQuerySchema,
  },
  async ({ auth, query }) => {
    const limited = await enforceRateLimit(RATE_LIMITS.exports, auth.user.id);
    if (limited) return limited;

    const [{ data, error }, audience] = await Promise.all([
      auth.supabase
        .from('five_percent_reflections')
        .select(`${COMMITMENT_COLUMNS}, full_name, department_role`)
        .eq('month_key', query.monthKey)
        .is('deleted_at', null),
      listPerformanceAudience(auth.supabaseAdmin),
    ]);

    if (error) {
      return internalErrorResponse(ROUTE_NAME, error, 'Failed to build commitment report');
    }

    const reflections = (data ?? []) as Array<CommitmentReportReflection>;
    const report = buildCommitmentReport(
      query.monthKey,
      reflections,
      audience,
      new Date(),
      getCommitmentTrackingStartMonth()
    );
    const pdf = await renderCommitmentReportPdf(report);

    // The report spans many reflections, so the audit row is keyed to the exporting admin.
    logActivity(auth.supabaseAdmin, {
      userId: auth.user.id,
      action: 'export_five_percent_commitment_report',
      tableName: 'users',
      recordId: auth.user.id,
      metadata: { monthKey: query.monthKey, people: report.submittedCount },
    });

    return new NextResponse(new Uint8Array(pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${getCommitmentReportFileName(query.monthKey)}"`,
        'Cache-Control': 'private, no-store',
      },
    });
  }
);
