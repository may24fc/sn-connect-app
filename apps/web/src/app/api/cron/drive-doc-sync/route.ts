import { CHANNELS_TABLE } from '@/lib/drive-sync/channels';
import {
  DRIVE_REQUEST_TIMEOUT_MS,
  type DriveClient,
  GOOGLE_DOC_MIME,
  createDriveClient,
  parseWatchFileIds,
} from '@/lib/drive-sync/google';
import {
  DriveSyncError,
  classifyGoogleError,
  findDriveSource,
  isDriveRevoked,
  isStaleIndexing,
  isUpToDate,
  recordSyncFailure,
} from '@/lib/drive-sync/sync';
import { inngest } from '@/lib/inngest/client';
import { isAuthorizedCronRequest } from '@/lib/storage/uhp-staging-sweep';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const maxDuration = 60;

const query = z.object({ force: z.enum(['1', 'true', '0', 'false']).nullable() });

type PollResult = {
  fileId: string;
  action: 'queued' | 'skipped';
  /** A fixed label or a DriveSyncError code; never a Google or DB message. */
  reason: string;
};

/** Stop starting new files after this, well inside maxDuration; the rest wait for the next run. */
const POLL_BUDGET_MS = 40_000;

/** One file. Every failure is caught here, so one bad file never strands the rest. */
async function pollFile({
  drive,
  admin,
  fileId,
  force,
  now,
}: {
  drive: DriveClient;
  admin: SupabaseClient;
  fileId: string;
  force: boolean;
  now: Date;
}): Promise<PollResult> {
  let modifiedTime: string;
  try {
    const { data } = await drive.files.get(
      { fileId, fields: 'id,mimeType,modifiedTime,trashed', supportsAllDrives: true },
      { timeout: DRIVE_REQUEST_TIMEOUT_MS }
    );
    if (data.trashed) throw new DriveSyncError('google_access_revoked', false);
    if (data.mimeType !== GOOGLE_DOC_MIME || !data.modifiedTime) {
      return { fileId, action: 'skipped', reason: 'unsupported_mime_type' };
    }
    modifiedTime = data.modifiedTime;
  } catch (error) {
    const code = classifyGoogleError(error).code;
    // Lost access: take the source out of search here; no job run needed.
    if (code === 'google_access_revoked') await recordSyncFailure(admin, fileId, code);
    return { fileId, action: 'skipped', reason: code };
  }

  try {
    const source = await findDriveSource(admin, fileId);
    const stale = source ? isStaleIndexing(source, now) : false;
    if (!force && source?.processing_status === 'indexing' && !stale) {
      return { fileId, action: 'skipped', reason: 'already_indexing' };
    }
    if (!(force || stale) && isUpToDate(source, modifiedTime)) {
      return { fileId, action: 'skipped', reason: 'up_to_date' };
    }

    // Access restored without an edit: the revision matches, but the source needs a publish to
    // come back. The fence is in the event id, so each revocation gets one restore event.
    const restored = isDriveRevoked(source);

    if (force) {
      await inngest.send({
        id: `drive-force:${fileId}:${now.getTime()}`,
        name: 'drive/document.force-sync',
        data: { fileId },
      });
    } else {
      await inngest.send({
        // Per revision, so a re-run of the poll for the same revision is dropped by Inngest.
        id: `drive-poll:${fileId}:${modifiedTime}${stale ? `:stale:${now.toISOString().slice(0, 13)}` : ''}${restored ? `:restored:${source?.drive_sync_fence ?? 0}` : ''}`,
        name: 'drive/document.updated',
        data: { fileId, trigger: 'poll' },
      });
    }
    return {
      fileId,
      action: 'queued',
      reason: force
        ? 'forced'
        : stale
          ? 'stale_indexing'
          : restored
            ? 'access_restored'
            : source
              ? 'outdated_source'
              : 'missing_source',
    };
  } catch (error) {
    return {
      fileId,
      action: 'skipped',
      reason: error instanceof DriveSyncError ? error.code : 'dispatch_failed',
    };
  }
}

/**
 * Least recently checked first (never checked before all), so files deferred by the time budget
 * lead the next run instead of starving behind the configured order. Ordering only, so best
 * effort: on any failure the configured order is used.
 */
async function byLeastRecentlyChecked(admin: SupabaseClient, fileIds: string[]): Promise<string[]> {
  let data: unknown;
  try {
    const result = await admin
      .from(CHANNELS_TABLE)
      .select('file_id, last_checked_at')
      .in('file_id', fileIds);
    if (result.error) return fileIds;
    data = result.data;
  } catch {
    return fileIds;
  }
  const checkedAt = new Map(
    ((data ?? []) as Array<{ file_id: string; last_checked_at: string | null }>).map((row) => [
      row.file_id,
      row.last_checked_at ? Date.parse(row.last_checked_at) : Number.NEGATIVE_INFINITY,
    ])
  );
  const rank = (fileId: string) => checkedAt.get(fileId) ?? Number.NEGATIVE_INFINITY;
  return fileIds
    .map((fileId, index) => ({ fileId, index }))
    .sort((a, b) => rank(a.fileId) - rank(b.fileId) || a.index - b.index)
    .map((entry) => entry.fileId);
}

/** Best effort: a lost check time only affects the next run's order. */
async function markChecked(admin: SupabaseClient, fileId: string, at: Date): Promise<void> {
  try {
    const { error } = await admin
      .from(CHANNELS_TABLE)
      .upsert({ file_id: fileId, last_checked_at: at.toISOString() }, { onConflict: 'file_id' });
    if (error) console.error('[cron/drive-doc-sync] check time not written', { code: error.code });
  } catch {
    console.error('[cron/drive-doc-sync] check time not written', { code: 'unexpected' });
  }
}

/**
 * Daily fallback for missed push notifications: queues a Doc only when its Drive revision differs
 * from the stored source, or a source revoked by the pipeline is readable again. Files are checked
 * least recently checked first. A never-published source left 'indexing' for over 30 minutes becomes
 * eligible again at the next poll. `?force=1` queues every Doc on the force function.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!isAuthorizedCronRequest(request.headers.get('authorization'), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const parsedQuery = query.safeParse({ force: new URL(request.url).searchParams.get('force') });
  if (!parsedQuery.success) return NextResponse.json({ error: 'Invalid query' }, { status: 400 });
  const force = parsedQuery.data.force === '1' || parsedQuery.data.force === 'true';

  const fileIds = parseWatchFileIds(process.env.GOOGLE_DRIVE_WATCH_FILE_IDS);
  if (fileIds.length === 0) {
    return NextResponse.json(
      { error: 'GOOGLE_DRIVE_WATCH_FILE_IDS is not configured' },
      { status: 503 }
    );
  }

  try {
    const drive = createDriveClient();
    const admin = createSupabaseAdminClient();
    const now = new Date();
    const deadline = Date.now() + POLL_BUDGET_MS;
    const results: PollResult[] = [];

    for (const fileId of await byLeastRecentlyChecked(admin, fileIds)) {
      if (Date.now() > deadline) {
        results.push({ fileId, action: 'skipped', reason: 'deferred' });
        continue;
      }
      results.push(await pollFile({ drive, admin, fileId, force, now }));
      await markChecked(admin, fileId, new Date());
    }

    const queuedCount = results.filter((result) => result.action === 'queued').length;
    return NextResponse.json({
      ok: true,
      force,
      docsChecked: results.length,
      queuedCount,
      skippedCount: results.length - queuedCount,
      results,
    });
  } catch (error) {
    const code = error instanceof Error ? error.name : 'unknown';
    console.error('[cron/drive-doc-sync] failed', { code });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
