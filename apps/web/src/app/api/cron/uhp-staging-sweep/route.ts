import { insertAuditRow } from '@/lib/audit';
import {
  type StagingSweepStorage,
  UHP_SWEEP_CURSOR_PATH,
  isAuthorizedCronRequest,
  sweepUhpStagedUploads,
  withTimeout,
} from '@/lib/storage/uhp-staging-sweep';
import { UPLOAD_STAGING_BUCKET } from '@/lib/storage/upload-staging';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/** Sweep budget from the start of the request, including the cursor read. */
const SWEEP_TIME_BUDGET_MS = 40_000;
/** Bound for the cursor read, and for each of the cursor write and audit insert. */
const IO_TIMEOUT_MS = 5_000;

const cursorSchema = z.object({
  nextOffset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

type StagingBucket = ReturnType<ReturnType<typeof createSupabaseAdminClient>['storage']['from']>;

/**
 * The previous run's `nextOffset` from the service-role-only cursor object.
 * A missing object, an error, a timeout or an invalid body gives 0.
 */
async function readCursor(bucket: StagingBucket, deadline: number): Promise<number> {
  try {
    const read = await withTimeout(
      (async () => {
        const { data, error } = await bucket.download(UHP_SWEEP_CURSOR_PATH);
        if (error || !data) return null;
        return data.text();
      })(),
      Math.min(IO_TIMEOUT_MS, deadline - Date.now())
    );
    if (!(read.ok && read.value)) return 0;
    const parsed = cursorSchema.safeParse(JSON.parse(read.value));
    return parsed.success ? parsed.data.nextOffset : 0;
  } catch {
    return 0;
  }
}

async function writeCursor(bucket: StagingBucket, nextOffset: number): Promise<void> {
  try {
    const write = await withTimeout(
      bucket.upload(
        UHP_SWEEP_CURSOR_PATH,
        new Blob([JSON.stringify({ nextOffset })], { type: 'application/json' }),
        { upsert: true, contentType: 'application/json' }
      ),
      IO_TIMEOUT_MS
    );
    if (!write.ok || write.value.error) console.error('Failed to save UHP staging sweep cursor');
  } catch {
    console.error('Failed to save UHP staging sweep cursor');
  }
}

/**
 * Daily Vercel cron: deletes UHP screenshot uploads staged under
 * `<user id>/uhp/` in `upload-staging` that are older than 24 hours.
 *
 * Resumes from the previous run's `nextOffset`, kept at
 * `UHP_SWEEP_CURSOR_PATH` in the service-role-only bucket, never in
 * `audit_logs` (any signed-in user can insert audit rows). Worst case stays
 * inside `maxDuration` (60 s): the cursor read (at most 5 s) and the sweep
 * share a 40 s deadline that bounds every storage call, then the cursor write
 * and the audit insert run in parallel with 5 s each, about 45 s in total.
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

    const startOffset = await readCursor(bucket, deadline);
    const result = await sweepUhpStagedUploads(storage, {
      now: new Date(started),
      startOffset,
      deadline,
    });

    await Promise.all([writeCursor(bucket, result.nextOffset), insertAudit(admin, result)]);

    console.info('UHP staging sweep complete', result);
    return NextResponse.json(result);
  } catch {
    console.error('UHP staging sweep failed');
    return NextResponse.json({ error: 'UHP staging sweep failed' }, { status: 500 });
  }
}

/** One audit row per run, counts only. Write-only: never read back as control state. */
async function insertAudit(
  admin: ReturnType<typeof createSupabaseAdminClient>,
  result: Awaited<ReturnType<typeof sweepUhpStagedUploads>>
): Promise<void> {
  try {
    const audit = await withTimeout(
      insertAuditRow(admin, {
        action: 'sweep_uhp_staged_uploads',
        operation: 'DELETE',
        table_name: 'storage.objects',
        record_id: crypto.randomUUID(),
        performed_by: null,
        metadata: { ...result },
      }),
      IO_TIMEOUT_MS
    );
    // insertAuditRow already logs write failures; log here only the timeout.
    if (!audit.ok) console.error('Failed to audit UHP staging sweep');
  } catch {
    console.error('Failed to audit UHP staging sweep');
  }
}
