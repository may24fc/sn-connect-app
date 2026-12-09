import {
  type StagingSweepStorage,
  isAuthorizedCronRequest,
  sweepUhpStagedUploads,
  withTimeout,
} from '@/lib/storage/uhp-staging-sweep';
import { UPLOAD_STAGING_BUCKET } from '@/lib/storage/upload-staging';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/** Sweep budget from the start of the request, including the cursor read. */
const SWEEP_TIME_BUDGET_MS = 40_000;
/** Each audit_logs call (cursor read, audit insert) gets its own bounded slot. */
const AUDIT_CALL_TIMEOUT_MS = 5_000;
const SWEEP_AUDIT_ACTION = 'sweep_uhp_staged_uploads';
const SWEEP_AUDIT_TABLE = 'storage.objects';

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isResumeOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** The previous run's `nextOffset`, or 0 when it is missing, invalid, errored or slow. */
async function readResumeOffset(admin: AdminClient): Promise<number> {
  try {
    const read = await withTimeout(
      admin
        .from('audit_logs')
        .select('metadata')
        .eq('action', SWEEP_AUDIT_ACTION)
        .eq('table_name', SWEEP_AUDIT_TABLE)
        .order('performed_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
      AUDIT_CALL_TIMEOUT_MS
    );
    if (!read.ok || read.value.error) return 0;
    const metadata: unknown = read.value.data?.metadata;
    const offset = isRecord(metadata) ? metadata.nextOffset : undefined;
    return isResumeOffset(offset) ? offset : 0;
  } catch {
    return 0;
  }
}

/**
 * Daily Vercel cron: deletes UHP screenshot uploads staged under
 * `<user id>/uhp/` in `upload-staging` that are older than 24 hours.
 *
 * Resumes from the previous run's `nextOffset` (kept in its audit row), so
 * capped runs keep moving through the bucket. Worst case stays inside
 * `maxDuration` (60 s): the cursor read (at most 5 s) and the sweep share a
 * 40 s deadline that bounds every storage call, and the audit insert has its
 * own 5 s slot after it, about 45 s in total.
 *
 * Responses and logs carry counts and the offset only, never paths, names or
 * user ids.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCronRequest(request.headers.get('authorization'), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const started = Date.now();
    const deadline = started + SWEEP_TIME_BUDGET_MS;
    const admin = createSupabaseAdminClient();
    const bucket = admin.storage.from(UPLOAD_STAGING_BUCKET);
    const storage: StagingSweepStorage = {
      list: (prefix, options) => bucket.list(prefix, options),
      remove: (paths) => bucket.remove(paths),
    };

    const startOffset = await readResumeOffset(admin);
    const result = await sweepUhpStagedUploads(storage, {
      now: new Date(started),
      startOffset,
      deadline,
    });

    let auditFailed = false;
    try {
      const audit = await withTimeout(
        admin.from('audit_logs').insert({
          action: SWEEP_AUDIT_ACTION,
          operation: 'DELETE',
          table_name: SWEEP_AUDIT_TABLE,
          record_id: crypto.randomUUID(),
          performed_by: null,
          metadata: { ...result },
        }),
        AUDIT_CALL_TIMEOUT_MS
      );
      auditFailed = !audit.ok || Boolean(audit.value.error);
    } catch {
      auditFailed = true;
    }
    if (auditFailed) console.error('Failed to audit UHP staging sweep');

    console.info('UHP staging sweep complete', result);
    return NextResponse.json(result);
  } catch {
    console.error('UHP staging sweep failed');
    return NextResponse.json({ error: 'UHP staging sweep failed' }, { status: 500 });
  }
}
