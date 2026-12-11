import { type ReconcileReport, runReconcile } from '@/lib/ai/rag/bsb-reconcile';
import { insertAuditRow } from '@/lib/audit';
import { inngest } from '@/lib/inngest/client';
import { isAuthorizedCronRequest, withTimeout } from '@/lib/storage/uhp-staging-sweep';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/** Work budget from the start of the request; the audit insert gets its own 5 s after it. */
const WORK_BUDGET_MS = 50_000;
const AUDIT_TIMEOUT_MS = 5_000;

/** The cron sends no query parameters; anything else is rejected. */
const querySchema = z.object({}).strict();

/**
 * Daily Vercel cron (D3): the erasure sweep, the deleted-thread answer purge, then re-enqueueing
 * meeting notes whose retrieval index is missing or stale (`runReconcile`). The service role is
 * used only after the constant-time `CRON_SECRET` check. Responses, logs and the audit row carry
 * counts and fixed labels only.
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
    await audit(admin, report);
    const body = summarize(report);
    return NextResponse.json(body, { status: report.failed.length > 0 ? 503 : 200 });
  } catch {
    console.error('BSB index reconcile failed');
    return NextResponse.json({ error: 'BSB index reconcile failed' }, { status: 500 });
  }
}

function summarize(report: ReconcileReport) {
  const total = (key: keyof ReconcileReport['sweepRuns'][number]) =>
    report.sweepRuns.reduce((sum, run) => sum + run[key], 0);
  return {
    sweep: {
      runs: report.sweepRuns.length,
      sourcesSwept: total('sources_swept'),
      sourcesSkipped: total('sources_skipped'),
      chunksDeleted: total('chunks_deleted'),
      answersPurged: total('answers_purged'),
      incomplete: report.sweepIncomplete,
    },
    purge: {
      runs: report.purgeRuns.length,
      answersPurged: report.purgeRuns.reduce((sum, n) => sum + n, 0),
      incomplete: report.purgeIncomplete,
    },
    reconcile: { candidates: report.candidates, enqueued: report.enqueued },
    failed: report.failed,
  };
}

/** One audit row per run, counts only (the sweep and purge erase stored answer text). */
async function audit(
  admin: ReturnType<typeof createSupabaseAdminClient>,
  report: ReconcileReport
): Promise<void> {
  try {
    const written = await withTimeout(
      insertAuditRow(admin, {
        action: 'bsb_index_reconcile',
        operation: 'DELETE',
        table_name: 'bsb_note_chunks',
        record_id: crypto.randomUUID(),
        performed_by: null,
        metadata: summarize(report),
      }),
      AUDIT_TIMEOUT_MS
    );
    if (!written.ok) console.error('Failed to audit BSB index reconcile');
  } catch {
    console.error('Failed to audit BSB index reconcile');
  }
}
