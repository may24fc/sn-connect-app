import { randomUUID } from 'node:crypto';
import { insertAuditRow } from '@/lib/audit';
import { chunkText } from '@hr-portal/ai/drive-chunking';
import type { SupabaseClient } from '@supabase/supabase-js';
import { CHANNELS_TABLE } from './channels';
import {
  DRIVE_REQUEST_TIMEOUT_MS,
  type DriveClient,
  DriveNotConfiguredError,
  GOOGLE_DOC_MIME,
  googleErrorStatus,
  isAccessRevokedError,
  isTransientGoogleError,
} from './google';

/** A never-published source left 'indexing' this long is eligible again at the next poll. */
export const STALE_INDEXING_MS = 30 * 60 * 1000;
/** Shorter (trimmed) text is a cleared Doc: it publishes an empty index for that revision. */
export const MIN_DOC_CHARS = 20;
/** About 375 chunks; larger Docs fail with doc_too_large instead of retrying. */
export const MAX_DOC_CHARS = 300_000;
export const CHUNK_SIZE = 1000;
export const CHUNK_OVERLAP = 200;
const EMBEDDING_INSERT_BATCH = 50;

export type DriveSyncErrorCode =
  | 'google_not_configured'
  | 'google_access_revoked'
  | 'google_forbidden'
  | 'google_rejected'
  | 'google_unavailable'
  | 'google_export_failed'
  | 'unsupported_mime_type'
  | 'doc_too_large'
  | 'embedding_not_configured'
  | 'embedding_rejected'
  | 'embedding_unavailable'
  | 'source_deleted'
  | 'publish_incomplete'
  | 'sync_fenced'
  | 'db_constraint'
  | 'db_unavailable';

/** A classified sync failure. The message is the code only: no doc text, title or DB message. */
export class DriveSyncError extends Error {
  constructor(
    readonly code: DriveSyncErrorCode,
    readonly retriable: boolean
  ) {
    super(code);
    this.name = 'DriveSyncError';
  }
}

export interface DriveSourceRow {
  id: string;
  metadata: unknown;
  processing_status: string | null;
  updated_at: string | null;
  is_active?: boolean | null;
  drive_sync_fence?: number | null;
  drive_inactive_reason?: string | null;
}

const SOURCE_COLUMNS =
  'id, metadata, processing_status, updated_at, is_active, drive_sync_fence, drive_inactive_reason';

/** The pipeline switched this source off because Google access was revoked. */
export function isDriveRevoked(source: DriveSourceRow | null): boolean {
  return source?.drive_inactive_reason === 'drive_revoked';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function storedModifiedTime(metadata: unknown): string | null {
  if (!isRecord(metadata)) return null;
  const value = metadata.google_drive_modified_time;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function sameInstant(a: string | null, b: string): boolean {
  if (!a) return false;
  const left = Date.parse(a);
  const right = Date.parse(b);
  return !(Number.isNaN(left) || Number.isNaN(right)) && left === right;
}

/** True when the source is 'indexing' and was last touched more than STALE_INDEXING_MS ago. */
export function isStaleIndexing(source: DriveSourceRow, now: Date): boolean {
  if (source.processing_status !== 'indexing') return false;
  const touched = source.updated_at ? Date.parse(source.updated_at) : Number.NaN;
  if (Number.isNaN(touched)) return true;
  return now.getTime() - touched > STALE_INDEXING_MS;
}

/**
 * The stored source already serves this Drive revision. A source revoked by the pipeline is
 * never up to date: once Drive is readable again it needs a sync to come back, even when the
 * Doc itself did not change.
 */
export function isUpToDate(source: DriveSourceRow | null, modifiedTime: string): boolean {
  return (
    source?.processing_status === 'ready' &&
    !isDriveRevoked(source) &&
    sameInstant(storedModifiedTime(source.metadata), modifiedTime)
  );
}

/**
 * Postgres errors that repeat on retry: data exceptions (22xxx) and integrity constraint
 * violations (23xxx). Schema-cache (PGRST), undefined-object (42xxx) and connection errors are
 * left retriable, since a deploy or a reconnect can clear them.
 */
export function isDeterministicDbError(error: { code?: string | undefined } | null): boolean {
  return /^(22|23)[0-9A-Z]{3}$/.test(error?.code ?? '');
}

function dbFailure(error: { code?: string | undefined }): DriveSyncError {
  return isDeterministicDbError(error)
    ? new DriveSyncError('db_constraint', false)
    : new DriveSyncError('db_unavailable', true);
}

export function classifyGoogleError(error: unknown): DriveSyncError {
  if (error instanceof DriveSyncError) return error;
  if (error instanceof DriveNotConfiguredError)
    return new DriveSyncError('google_not_configured', false);
  if (isTransientGoogleError(error)) return new DriveSyncError('google_unavailable', true);
  if (isAccessRevokedError(error)) return new DriveSyncError('google_access_revoked', false);
  if (googleErrorStatus(error) === 403) return new DriveSyncError('google_forbidden', false);
  return new DriveSyncError('google_rejected', false);
}

export function classifyEmbeddingError(error: unknown): DriveSyncError {
  const status = isRecord(error) && typeof error.status === 'number' ? error.status : null;
  if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429)
    return new DriveSyncError('embedding_rejected', false);
  return new DriveSyncError('embedding_unavailable', true);
}

export async function findDriveSource(
  admin: SupabaseClient,
  fileId: string
): Promise<DriveSourceRow | null> {
  const { data, error } = await admin
    .from('knowledge_sources')
    .select(SOURCE_COLUMNS)
    .eq('metadata->>google_drive_file_id', fileId)
    .is('deleted_at', null)
    .order('created_at', { ascending: true })
    .limit(1);
  if (error) throw dbFailure(error);
  return ((data as DriveSourceRow[] | null) ?? [])[0] ?? null;
}

/**
 * Records a deterministic failure per file. Lost access (404, 403 without permission, trashed)
 * moves the source's fence and takes it out of search; any other failure leaves a published
 * index serving and marks only a never-published source 'error'. Best effort; never throws.
 */
export async function recordSyncFailure(
  admin: SupabaseClient,
  fileId: string,
  code: string
): Promise<void> {
  const at = new Date().toISOString();
  try {
    const { error } = await admin
      .from(CHANNELS_TABLE)
      .upsert(
        { file_id: fileId, last_sync_error_code: code, last_sync_error_at: at, updated_at: at },
        { onConflict: 'file_id' }
      );
    if (error) console.error('[drive-sync] failure record not written', { code: error.code });

    const { error: sourceError } =
      code === 'google_access_revoked'
        ? await admin.rpc('revoke_drive_knowledge_source', { p_drive_file_id: fileId })
        : await admin
            .from('knowledge_sources')
            .update({ processing_status: 'error' })
            .eq('metadata->>google_drive_file_id', fileId)
            .is('deleted_at', null)
            .eq('drive_inactive_reason', 'drive_pending');
    if (sourceError)
      console.error('[drive-sync] source status not written', { code: sourceError.code });
  } catch {
    console.error('[drive-sync] failure record not written', { code: 'unexpected' });
  }
}

interface DriveRevision {
  modifiedTime: string;
  title: string;
}

async function readRevision(drive: DriveClient, fileId: string): Promise<DriveRevision> {
  const { data } = await drive.files.get(
    { fileId, fields: 'id,name,mimeType,modifiedTime,trashed', supportsAllDrives: true },
    { timeout: DRIVE_REQUEST_TIMEOUT_MS }
  );
  if (data.trashed) throw new DriveSyncError('google_access_revoked', false);
  if (data.mimeType !== GOOGLE_DOC_MIME) throw new DriveSyncError('unsupported_mime_type', false);
  if (!data.modifiedTime) throw new DriveSyncError('google_rejected', false);
  return { modifiedTime: data.modifiedTime, title: data.name?.trim() || 'Google Doc' };
}

export type RevisionCheck = { action: 'unchanged' } | { action: 'sync'; fence: number };

/**
 * The Doc's source and revocation fence, read before any export. On a first sync this creates an
 * inactive placeholder (`drive_pending`, status 'pending', no content, no chunks; never searched
 * and hidden from the admin list), so a revocation always has a row whose fence it can move.
 */
export async function ensureDriveSource(
  admin: SupabaseClient,
  fileId: string
): Promise<{ id: string; fence: number }> {
  const { data, error } = await admin.rpc('ensure_drive_knowledge_source', {
    p_drive_file_id: fileId,
  });
  if (error) throw dbFailure(error);
  const row = (data as Array<{ source_id: string; fence: number }> | null)?.[0];
  if (!row) throw new DriveSyncError('db_unavailable', true);
  return { id: row.source_id, fence: row.fence };
}

/**
 * Step 1: metadata only. Rejects non-Docs and unreadable files; returns 'unchanged' when the stored
 * source already serves this modifiedTime (unless forced). Otherwise ensures the source row
 * exists and returns its revocation fence: step 2 may publish only while it is unchanged.
 */
export async function checkRevision({
  admin,
  drive,
  fileId,
  force,
}: {
  admin: SupabaseClient;
  drive: () => DriveClient;
  fileId: string;
  force: boolean;
}): Promise<RevisionCheck> {
  let revision: DriveRevision;
  try {
    revision = await readRevision(drive(), fileId);
  } catch (error) {
    throw classifyGoogleError(error);
  }
  const source = await findDriveSource(admin, fileId);
  if (!force && isUpToDate(source, revision.modifiedTime)) return { action: 'unchanged' };
  const ensured = await ensureDriveSource(admin, fileId);
  return { action: 'sync', fence: ensured.fence };
}

export type EmbedFn = (texts: string[]) => Promise<{ embeddings: number[][]; totalTokens: number }>;

export type SyncResult =
  | { status: 'processed'; chunks: number }
  | { status: 'cleared' }
  | { status: 'unchanged' }
  | { status: 'superseded' };

export const STAGING_TABLE = 'knowledge_embeddings_staging';

/** Drops this run's staged rows and runs abandoned for over an hour; never another live run. */
async function discardStaging(admin: SupabaseClient, sourceId: string, runId: string) {
  const { error } = await admin.rpc('discard_knowledge_staging', {
    p_source_id: sourceId,
    p_run_id: runId,
  });
  if (error) throw dbFailure(error);
}

/**
 * Step 2: export, chunk, embed, stage the chunks in knowledge_embeddings_staging (never searched),
 * then publish the run in one transaction. Everything stays inside the step and only a label and
 * counts are returned, so no Doc text or vectors enter Inngest step state. Until publish, the
 * served index is untouched. `fence` is the value step 1 read; without it, the fence is read
 * here, still before the export.
 */
export async function syncDocument({
  admin,
  drive,
  fileId,
  embed,
  force = false,
  fence,
}: {
  admin: SupabaseClient;
  drive: () => DriveClient;
  fileId: string;
  embed: EmbedFn;
  force?: boolean;
  fence?: number;
}): Promise<SyncResult> {
  let revision: DriveRevision;
  let client: DriveClient;
  try {
    client = drive();
    revision = await readRevision(client, fileId);
  } catch (error) {
    throw classifyGoogleError(error);
  }

  // The fence is fixed before the export: a revocation from here on makes the publish refuse.
  const ensured = await ensureDriveSource(admin, fileId);
  const expectedFence = fence ?? ensured.fence;
  if (ensured.fence !== expectedFence) throw new DriveSyncError('sync_fenced', false);

  let text: string;
  try {
    const exported = await client.files.export(
      { fileId, mimeType: 'text/plain' },
      { timeout: DRIVE_REQUEST_TIMEOUT_MS }
    );
    if (typeof exported.data !== 'string') throw new DriveSyncError('google_export_failed', false);
    text = exported.data;
  } catch (error) {
    throw classifyGoogleError(error);
  }

  // Re-check inside the write step: a run that queued earlier must not re-index a revision
  // another run already published.
  const existing = await findDriveSource(admin, fileId);
  if (!force && isUpToDate(existing, revision.modifiedTime)) return { status: 'unchanged' };
  if (!existing) throw new DriveSyncError('source_deleted', false);
  if ((existing.drive_sync_fence ?? 0) !== expectedFence)
    throw new DriveSyncError('sync_fenced', false);

  const cleared = text.trim().length < MIN_DOC_CHARS;
  if (!cleared && text.length > MAX_DOC_CHARS) throw new DriveSyncError('doc_too_large', false);

  const chunks = cleared ? [] : chunkText(text, { chunkSize: CHUNK_SIZE, overlap: CHUNK_OVERLAP });
  let vectors: { embeddings: number[][]; totalTokens: number } = { embeddings: [], totalTokens: 0 };
  if (chunks.length > 0) {
    if (!process.env.OPENAI_API_KEY) throw new DriveSyncError('embedding_not_configured', false);
    try {
      vectors = await embed(chunks.map((chunk) => chunk.text));
    } catch (error) {
      throw classifyEmbeddingError(error);
    }
    if (vectors.embeddings.length !== chunks.length)
      throw new DriveSyncError('embedding_unavailable', true);
  }

  const source = existing;
  const runId = randomUUID();
  await discardStaging(admin, source.id, runId);

  const rows = chunks.map((chunk, i) => ({
    source_id: source.id,
    run_id: runId,
    chunk_index: chunk.index,
    chunk_text: chunk.text,
    embedding: JSON.stringify(vectors.embeddings[i]),
    metadata: {
      startOffset: chunk.startOffset,
      endOffset: chunk.endOffset,
      google_drive_file_id: fileId,
    },
  }));
  try {
    for (let offset = 0; offset < rows.length; offset += EMBEDDING_INSERT_BATCH) {
      const { error } = await admin
        .from(STAGING_TABLE)
        .insert(rows.slice(offset, offset + EMBEDDING_INSERT_BATCH));
      if (error) throw dbFailure(error);
    }
  } catch (error) {
    // The served index is untouched; drop the partial run now (or on the next attempt).
    await discardStaging(admin, source.id, runId).catch(() => undefined);
    throw error instanceof DriveSyncError ? error : new DriveSyncError('db_unavailable', true);
  }

  const { data: outcome, error: publishError } = await admin.rpc('publish_knowledge_staging', {
    p_source_id: source.id,
    p_run_id: runId,
    p_expected_fence: expectedFence,
    p_expected_chunks: rows.length,
    p_title: revision.title,
    p_content: text,
    p_drive_file_id: fileId,
    p_modified_time: revision.modifiedTime,
    p_synced_at: new Date().toISOString(),
  });
  if (publishError) {
    await discardStaging(admin, source.id, runId).catch(() => undefined);
    throw dbFailure(publishError);
  }
  if (outcome !== 'published') {
    await discardStaging(admin, source.id, runId).catch(() => undefined);
    if (outcome === 'superseded') return { status: 'superseded' };
    if (outcome === 'fenced') throw new DriveSyncError('sync_fenced', false);
    if (outcome === 'missing') throw new DriveSyncError('source_deleted', false);
    throw new DriveSyncError('publish_incomplete', true);
  }

  await admin
    .from(CHANNELS_TABLE)
    .update({ last_sync_error_code: null, last_sync_error_at: null })
    .eq('file_id', fileId);

  await insertAuditRow(admin, {
    table_name: 'knowledge_sources',
    record_id: source.id,
    operation: 'UPDATE',
    action: 'drive_document_sync',
    metadata: {
      google_drive_file_id: fileId,
      chunks_count: rows.length,
      total_tokens: vectors.totalTokens,
      cleared,
    },
  });

  return cleared ? { status: 'cleared' } : { status: 'processed', chunks: rows.length };
}
