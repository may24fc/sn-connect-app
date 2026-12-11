import { auditIndexRun } from '@/lib/ai/rag/bsb-index-audit';
import { isComplete, runReconcile, summarizeReport } from '@/lib/ai/rag/bsb-reconcile';
import { inngest } from '@/lib/inngest/client';
import { isAuthorizedCronRequest } from '@/lib/storage/uhp-staging-sweep';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/** Work budget from the start of the request; the audit insert gets its own 5 s after it. */
const WORK_BUDGET_MS = 50_000;

/** The cron sends no query parameters; anything else is rejected. */
const querySchema = z.object({}).strict();

/**
 * Daily Vercel cron (D3): the erasure sweep, the deleted-thread answer purge, then re-enqueueing
 * meeting notes whose retrieval index is missing or stale (`runReconcile`). The service role is
 * used only after the constant-time `CRON_SECRET` check. Anything left undone (a failed step, a
 * sweep or purge that stopped early, a step skipped for time, a failed audit write) answers 503,
 * so the run shows as failed. Responses, logs and the audit row carry counts and fixed labels
 * only. The 6-hourly Inngest erasure run (`bsb-erasure-sweep`) follows up within the day.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCronRequest(request.headers.get('authorization'), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const query = querySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!query.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

  try {
    const admin = createSupabaseAdminClient();
    const report = await runReconcile({
      admin,
      send: (events) => inngest.send(events),
      deadline: Date.now() + WORK_BUDGET_MS,
      log: (message, counts) => console.info(message, counts),
    });
    const body = summarizeReport(report);
    const audited = await auditIndexRun(admin, 'bsb_index_reconcile', body);
    if (!audited) console.error('Failed to audit BSB index reconcile');
    const failed = audited ? body.failed : [...body.failed, 'audit'];
    const healthy = isComplete(report) && audited;
    return NextResponse.json({ ...body, failed }, { status: healthy ? 200 : 503 });
  } catch {
    console.error('BSB index reconcile failed');
    return NextResponse.json({ error: 'BSB index reconcile failed' }, { status: 500 });
  }
}
