// Core of `pnpm drive:ingest --direct` (scripts/drive/ingest-drive-doc.mjs), split out so the
// database tests can run it with a fake Drive client and fake embeddings.
//
// Same order as the sync job: metadata, then the source row and its revocation fence (a
// placeholder row is created if the Doc has none), then the export, embeddings and staging, then
// publish_knowledge_staging() with that fence. A revocation at any point after the fence was read
// makes the publish refuse ('fenced'), so the run cannot reactivate the Doc.

import { randomUUID } from 'node:crypto';

export const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
const EMBED_BATCH = 96;
const INSERT_BATCH = 50;
const MIN_DOC_CHARS = 20;
const MAX_DOC_CHARS = 300_000;

/** A failure with a fixed code; never carries a provider or database message. */
export class IngestError extends Error {
  constructor(code) {
    super(code);
    this.name = 'IngestError';
  }
}

/** Same sliding window as packages/ai/src/drive-chunking.ts (1,000 characters, 200 overlap). */
export function chunkText(text, chunkSize = 1000, overlap = 200) {
  const chunks = [];
  if (!text || text.trim().length === 0) return chunks;
  const step = chunkSize - overlap;
  for (let start = 0, index = 0; start < text.length; start += step, index++) {
    const end = Math.min(start + chunkSize, text.length);
    chunks.push({ text: text.slice(start, end), index, startOffset: start, endOffset: end });
    if (end === text.length) break;
  }
  return chunks;
}

function googleStatus(error) {
  const status = error?.status ?? error?.response?.status;
  return typeof status === 'number' ? status : null;
}

function googleFailure(error) {
  if (error instanceof IngestError) return error;
  const status = googleStatus(error);
  return new IngestError(status ? `google_http_${status}` : 'google_unavailable');
}

const dbError = (error) => new IngestError(`db_${error?.code || 'error'}`);

/**
 * Indexes one Google Doc. `embed(texts)` returns one 1536-number vector per text, in order.
 * Returns ids and counts only.
 */
export async function ingestDirect({ supabase, drive, embed, fileId }) {
  let meta;
  try {
    meta = await drive.files.get({
      fileId,
      fields: 'id,name,mimeType,modifiedTime,trashed',
      supportsAllDrives: true,
    });
    if (meta.data.trashed) throw new IngestError('google_access_revoked');
    if (meta.data.mimeType !== GOOGLE_DOC_MIME) throw new IngestError('unsupported_mime_type');
    if (!meta.data.modifiedTime) throw new IngestError('google_rejected');
  } catch (error) {
    throw googleFailure(error);
  }

  // Fence before export: a revocation from here on blocks the publish.
  const { data: ensured, error: ensureError } = await supabase.rpc(
    'ensure_drive_knowledge_source',
    { p_drive_file_id: fileId }
  );
  if (ensureError) throw dbError(ensureError);
  const source = Array.isArray(ensured) ? ensured[0] : null;
  if (!source) throw new IngestError('db_error');

  let text;
  try {
    const exported = await drive.files.export({ fileId, mimeType: 'text/plain' });
    if (typeof exported.data !== 'string') throw new IngestError('google_export_failed');
    text = exported.data;
  } catch (error) {
    throw googleFailure(error);
  }

  const cleared = text.trim().length < MIN_DOC_CHARS;
  if (!cleared && text.length > MAX_DOC_CHARS) throw new IngestError('doc_too_large');
  const chunks = cleared ? [] : chunkText(text);

  const vectors = [];
  for (let offset = 0; offset < chunks.length; offset += EMBED_BATCH) {
    const batch = chunks.slice(offset, offset + EMBED_BATCH).map((chunk) => chunk.text);
    vectors.push(...(await embed(batch)));
  }

  const runId = randomUUID();
  const discard = () =>
    supabase.rpc('discard_knowledge_staging', { p_source_id: source.source_id, p_run_id: runId });
  const { error: discardError } = await discard();
  if (discardError) throw dbError(discardError);

  const rows = chunks.map((chunk, i) => ({
    source_id: source.source_id,
    run_id: runId,
    chunk_index: chunk.index,
    chunk_text: chunk.text,
    embedding: JSON.stringify(vectors[i]),
    metadata: {
      startOffset: chunk.startOffset,
      endOffset: chunk.endOffset,
      google_drive_file_id: fileId,
    },
  }));
  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH) {
    const { error } = await supabase
      .from('knowledge_embeddings_staging')
      .insert(rows.slice(offset, offset + INSERT_BATCH));
    if (error) {
      await discard();
      throw dbError(error);
    }
  }

  const { data: outcome, error: publishError } = await supabase.rpc('publish_knowledge_staging', {
    p_source_id: source.source_id,
    p_run_id: runId,
    p_expected_fence: source.fence,
    p_expected_chunks: rows.length,
    p_title: meta.data.name?.trim() || 'Google Doc',
    p_content: text,
    p_drive_file_id: fileId,
    p_modified_time: meta.data.modifiedTime,
    p_synced_at: new Date().toISOString(),
  });
  if (publishError || outcome !== 'published') {
    await discard();
    throw publishError ? dbError(publishError) : new IngestError(`publish_${outcome}`);
  }

  // Audit failures must not fail the ingest; ids and counts only.
  try {
    const { error: auditError } = await supabase.from('audit_logs').insert({
      table_name: 'knowledge_sources',
      record_id: source.source_id,
      operation: 'UPDATE',
      action: 'drive_document_sync',
      metadata: {
        google_drive_file_id: fileId,
        chunks_count: rows.length,
        cleared,
        ingest_mode: 'manual_direct',
      },
    });
    if (auditError) console.error('[audit] write failed', { code: auditError.code || 'unknown' });
  } catch {
    console.error('[audit] write failed', { code: 'unexpected' });
  }

  return { sourceId: source.source_id, chunksInserted: rows.length, cleared };
}
