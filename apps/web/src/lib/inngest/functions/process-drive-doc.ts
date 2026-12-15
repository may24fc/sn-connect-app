import { createDriveClient, isDriveFileId } from '@/lib/drive-sync/google';
import {
  DriveSyncError,
  type EmbedFn,
  checkRevision,
  recordSyncFailure,
  syncDocument,
} from '@/lib/drive-sync/sync';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { embedTexts } from '@hr-portal/ai';
import { NonRetriableError } from 'inngest';
import { z } from 'zod';
import { inngest } from '../client';

const eventData = z.object({ fileId: z.string().refine(isDriveFileId) });

const embedChunks: EmbedFn = async (texts) => {
  const { embeddings, totalTokens } = await embedTexts(texts);
  return { embeddings, totalTokens };
};

/**
 * One run per Doc at a time across both functions below: the key is shared at env scope, so a
 * forced sync never runs beside a debounced one for the same file.
 */
const PER_FILE_CONCURRENCY = {
  key: '"drive-doc:" + event.data.fileId',
  limit: 1,
  scope: 'env' as const,
};

/**
 * Runs one step body. A deterministic failure is recorded and ends the run without retries; a
 * transient one is retried by Inngest. Errors carry the code only, never Google or DB messages.
 */
async function guarded<T>(fileId: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    const failure =
      error instanceof DriveSyncError ? error : new DriveSyncError('db_unavailable', true);
    if (!failure.retriable) {
      // A fenced run is stale: the revocation that moved the fence already recorded the state.
      if (failure.code !== 'sync_fenced')
        await recordSyncFailure(createSupabaseAdminClient(), fileId, failure.code);
      console.warn('[drive-sync] sync failed', { code: failure.code });
      throw new NonRetriableError(failure.code);
    }
    throw new Error(failure.code);
  }
}

function parseFileId(data: unknown): string {
  const parsed = eventData.safeParse(data);
  if (!parsed.success) throw new NonRetriableError('invalid_event');
  return parsed.data.fileId;
}

/** Step 1: metadata only; an unchanged revision ends the run (about 2 executions). */
function checkStep(fileId: string, force: boolean) {
  return guarded(fileId, () =>
    checkRevision({ admin: createSupabaseAdminClient(), drive: createDriveClient, fileId, force })
  );
}

/**
 * Step 2: export, chunk, embed, stage and publish, returning a label and counts only. It re-checks
 * freshness itself, so two queued runs never index the same revision twice, and publishes only
 * while the revocation fence still has the value step 1 read (else `sync_fenced`, not retried).
 */
function syncStep(fileId: string, force: boolean, fence: number) {
  return guarded(fileId, () =>
    syncDocument({
      admin: createSupabaseAdminClient(),
      drive: createDriveClient,
      fileId,
      embed: embedChunks,
      force,
      fence,
    })
  );
}

/**
 * Push and poll syncs. Edit bursts coalesce: debounce keyed by file runs once after 3 quiet
 * minutes (at most 15 minutes after the first event).
 */
export const processDriveDoc = inngest.createFunction(
  {
    id: 'process-drive-doc',
    retries: 3,
    debounce: { key: 'event.data.fileId', period: '3m', timeout: '15m' },
    concurrency: PER_FILE_CONCURRENCY,
  },
  { event: 'drive/document.updated' },
  async ({ event, step }) => {
    const fileId = parseFileId(event.data);
    const revision = await step.run('check-revision', () => checkStep(fileId, false));
    if (revision.action === 'unchanged') return { status: 'unchanged' as const };
    return step.run('sync-document', () => syncStep(fileId, false, revision.fence));
  }
);

/** Forced re-sync (`?force=1` on the poll). No debounce, so a push event cannot swallow it. */
export const processDriveDocForced = inngest.createFunction(
  {
    id: 'process-drive-doc-forced',
    retries: 3,
    concurrency: PER_FILE_CONCURRENCY,
  },
  { event: 'drive/document.force-sync' },
  async ({ event, step }) => {
    const fileId = parseFileId(event.data);
    const revision = await step.run('check-revision', () => checkStep(fileId, true));
    // A forced check always returns 'sync'; the guard narrows the type.
    if (revision.action === 'unchanged') return { status: 'unchanged' as const };
    return step.run('sync-document', () => syncStep(fileId, true, revision.fence));
  }
);
