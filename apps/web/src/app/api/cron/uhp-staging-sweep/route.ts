import {
  type StagingSweepStorage,
  isAuthorizedCronRequest,
  sweepUhpStagedUploads,
} from '@/lib/storage/uhp-staging-sweep';
import { UPLOAD_STAGING_BUCKET } from '@/lib/storage/upload-staging';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const SWEEP_TIME_BUDGET_MS = 45_000;

/**
 * Daily Vercel cron: deletes UHP screenshot uploads staged under
 * `<user id>/uhp/` in `upload-staging` that are older than 24 hours.
 * Responses and logs carry counts only, never paths, names or user ids.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCronRequest(request.headers.get('authorization'), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const admin = createSupabaseAdminClient();
    const bucket = admin.storage.from(UPLOAD_STAGING_BUCKET);
    const storage: StagingSweepStorage = {
      list: (prefix, options) => bucket.list(prefix, options),
      remove: (paths) => bucket.remove(paths),
    };

    // Stop well inside maxDuration (60 s) so the audit row and counts are always written.
    const result = await sweepUhpStagedUploads(storage, {
      now: new Date(),
      deadline: Date.now() + SWEEP_TIME_BUDGET_MS,
    });

    const { error: auditError } = await admin.from('audit_logs').insert({
      action: 'sweep_uhp_staged_uploads',
      operation: 'DELETE',
      table_name: 'storage.objects',
      record_id: crypto.randomUUID(),
      performed_by: null,
      metadata: { ...result },
    });
    if (auditError) console.error('Failed to audit UHP staging sweep');

    console.info('UHP staging sweep complete', result);
    return NextResponse.json(result);
  } catch {
    console.error('UHP staging sweep failed');
    return NextResponse.json({ error: 'UHP staging sweep failed' }, { status: 500 });
  }
}
