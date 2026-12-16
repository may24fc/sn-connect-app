import {
  ACCEPTED_MIME_TYPES,
  type KnowledgeFileProblem,
  type KnowledgeFileType,
  isLegacyWordFile,
  resolveKnowledgeFileKind,
  verifyKnowledgeFileBytes,
} from '@/lib/ai/knowledge-file';
import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import { insertAuditRow } from '@/lib/audit';
import { type DocxPackageProblem, extractDocxText } from '@/lib/docx/extract-docx-text.server';
import { logEvent } from '@/lib/observability/logger';
import { resolveStagedFormData } from '@/lib/storage/upload-staging.server';
import { chunkDocument, embedTexts } from '@hr-portal/ai';
import { type NextRequest, NextResponse } from 'next/server';
import { extractText, getDocumentProxy } from 'unpdf';
import { getAdminClient, getAuthedSupabase, isAiAdmin } from '../../_lib';

// Ensure Node.js runtime
export const runtime = 'nodejs';
// The route indexes the file inline, so it needs an explicit ceiling to budget against.
export const maxDuration = 60;

const MAX_DURATION_MS = maxDuration * 1000;
/** Time kept free at the end of the invocation to write the terminal status. */
const STATUS_WRITE_RESERVE_MS = 10_000;

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

/** Ceiling for reading a .docx in its Worker, inside the 60 s invocation. */
const DOCX_EXTRACTION_TIMEOUT_MS = 20_000;

const DOCX_UNAVAILABLE_MESSAGE = 'Word files cannot be read right now. Try again in a few minutes.';

const LEGACY_WORD_MESSAGE =
  'Old Word (.doc) files are not supported. Open the file in Word, save it as .docx, and upload that.';

/** Shortest extracted text that is worth indexing. */
const MIN_EXTRACTED_TEXT_LENGTH = 20;
/**
 * Inputs per embeddings request. `embedTexts` defaults to 96, which long unsplit chunks could push
 * past OpenAI's 300,000-token request limit.
 */
const EMBED_BATCH_INPUTS = 36;
/** Longest extracted text and largest chunk set that are embedded; more ends in `error`. */
const MAX_EXTRACTED_TEXT_LENGTH = 2_000_000;
const MAX_CHUNKS = 2_000;

/**
 * Why a source ended in `error`. Fixed codes only: they are logged, so they must never carry
 * document text, titles, file names, or error messages.
 */
type IndexFailureReason =
  | 'extraction_failed'
  | 'text_too_short'
  | 'text_too_large'
  | 'no_chunks'
  | 'too_many_chunks'
  | 'embedding_failed'
  | 'time_budget_exceeded'
  | 'insert_failed'
  | 'processing_failed';

/** Fixed codes for the failures that end the request with a 500. */
type UploadFailureReason =
  | 'storage_upload_failed'
  | 'source_insert_failed'
  | 'status_write_failed'
  | 'cleanup_failed'
  | 'unexpected_error';

const AI_KNOWLEDGE_BUCKET = 'ai-knowledge';

/** Logs the fixed reason only (never the error, the file name or any text) and returns a 500. */
function failureResponse(reason: UploadFailureReason, message: string) {
  logEvent('error', 'ai_knowledge_upload_failed', { reason });
  return NextResponse.json({ error: message }, { status: 500 });
}

function contentProblemMessage(
  problem: KnowledgeFileProblem | DocxPackageProblem | 'extraction_failed'
): string {
  switch (problem) {
    case 'too_many_entries':
    case 'entry_too_large':
    case 'package_too_large':
      return 'This Word file is too large once unpacked. Save a smaller copy as .docx and upload that.';
    case 'content_mismatch':
      return 'The file content does not match its type. Check the file and try again.';
    case 'extraction_failed':
      return 'This Word file could not be read. Open it in Word, save it as .docx, and upload that.';
    default:
      return 'This is not a valid .docx file. Open it in Word, save it as .docx, and upload that.';
  }
}

/**
 * Text of a PDF or text file, or `null` when it cannot be read as its resolved type. A .docx is
 * read before anything is stored, by `extractDocxText`.
 */
async function extractSourceText(
  sourceType: Exclude<KnowledgeFileType, 'docx'>,
  fileBuffer: ArrayBuffer
): Promise<string | null> {
  try {
    if (sourceType === 'pdf') {
      const pdf = await getDocumentProxy(new Uint8Array(fileBuffer));
      try {
        const { text } = await extractText(pdf, { mergePages: true });
        return text;
      } finally {
        await pdf.destroy();
      }
    }

    return Buffer.from(fileBuffer).toString('utf-8');
  } catch {
    return null;
  }
}

/**
 * Extracts, chunks, embeds and stores one source. Returns `null` only when every chunk was
 * embedded and inserted; otherwise a fixed reason, and nothing is left in `knowledge_embeddings`
 * for the source (embedding is all-or-nothing, and the insert is one statement).
 */
async function indexKnowledgeSource(params: {
  adminClient: ReturnType<typeof getAdminClient>;
  sourceId: string;
  title: string;
  sourceType: KnowledgeFileType;
  fileBuffer: ArrayBuffer;
  /** Text already read from a .docx (in its Worker, before storage). */
  docxText: { text: string; truncated: boolean } | null;
  /** Epoch ms after which no new work starts, so the terminal status can still be written. */
  deadlineAt: number;
}): Promise<IndexFailureReason | null> {
  const { adminClient, sourceId, title, sourceType, fileBuffer, docxText, deadlineAt } = params;

  let rawText: string | null;
  if (sourceType === 'docx') {
    if (!docxText) return 'extraction_failed';
    // The Worker cuts the text at the cap and says so.
    if (docxText.truncated) return 'text_too_large';
    rawText = docxText.text;
  } else {
    rawText = await extractSourceText(sourceType, fileBuffer);
  }
  if (rawText === null) return 'extraction_failed';
  if (rawText.trim().length < MIN_EXTRACTED_TEXT_LENGTH) return 'text_too_short';
  if (rawText.length > MAX_EXTRACTED_TEXT_LENGTH) return 'text_too_large';

  const { chunks } = chunkDocument({
    id: sourceId,
    content: rawText,
    sourceType: sourceType === 'txt' ? 'manual' : sourceType,
    title,
  });
  if (chunks.length === 0) return 'no_chunks';
  if (chunks.length > MAX_CHUNKS) return 'too_many_chunks';

  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) return 'time_budget_exceeded';
  const signal = AbortSignal.timeout(remainingMs);

  let embeddings: Array<Array<number>>;
  try {
    // All or nothing: any batch that still fails rejects, so a partial set is never stored.
    ({ embeddings } = await embedTexts(
      chunks.map((chunk) => chunk.content),
      { signal, batchSize: EMBED_BATCH_INPUTS }
    ));
  } catch {
    return signal.aborted ? 'time_budget_exceeded' : 'embedding_failed';
  }

  const rows: Array<{
    source_id: string;
    chunk_index: number;
    chunk_text: string;
    embedding: string;
    metadata: Record<string, unknown>;
  }> = [];
  for (const [i, chunk] of chunks.entries()) {
    const embedding = embeddings[i];
    if (!embedding || embedding.length === 0) return 'embedding_failed';
    rows.push({
      source_id: sourceId,
      chunk_index: chunk.metadata.chunkIndex,
      chunk_text: chunk.content,
      embedding: JSON.stringify(embedding),
      metadata: { ...chunk.metadata },
    });
  }

  if (Date.now() >= deadlineAt) return 'time_budget_exceeded';
  const { error: insertError } = await adminClient.from('knowledge_embeddings').insert(rows);
  return insertError ? 'insert_failed' : null;
}

export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  try {
    const { user, role, error: authError } = await getAuthedSupabase();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!isAiAdmin(role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const limited = await enforceRateLimit(RATE_LIMITS.aiKnowledgeUpload, user.id);
    if (limited) return limited;

    const formData = await resolveStagedFormData(await request.formData());
    const file = formData.get('file') as File | null;
    const title = formData.get('title') as string | null;
    const description = formData.get('description') as string | null;
    const tagsRaw = formData.get('tags') as string | null;
    const accessLevelRaw = formData.get('access_level') as string | null;

    // Validate file presence
    if (!file) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }

    // Validate file size
    if (file.size > MAX_FILE_SIZE) {
      return NextResponse.json({ error: 'File size exceeds 10MB limit' }, { status: 400 });
    }

    if (isLegacyWordFile(file.name, file.type)) {
      return NextResponse.json({ error: LEGACY_WORD_MESSAGE }, { status: 400 });
    }

    // One resolved type, from a required allowed extension, drives validation, the storage
    // path and content type, and the parser.
    const resolved = resolveKnowledgeFileKind(file.name, file.type);
    if (!resolved.ok) {
      return NextResponse.json(
        {
          error:
            resolved.reason === 'mime_conflict'
              ? 'The file type does not match its extension. Check the file and try again.'
              : 'File type not allowed. Accepted types: PDF, DOCX, TXT, MD',
        },
        { status: 400 }
      );
    }
    const { type: sourceType, mime: canonicalMime } = resolved.kind;

    // Validate required fields
    if (!title || title.trim().length === 0) {
      return NextResponse.json({ error: 'Title is required' }, { status: 400 });
    }

    // The bytes must be the type the extension claims before anything is stored. A .docx is
    // read here too, in a resource-limited Worker (package within the inflate budget, then
    // mammoth), so a file that cannot be read is a 400 that leaves no file and no row behind.
    // A client that goes away stops its extraction (it is answered `unavailable`).
    const fileBuffer = await file.arrayBuffer();
    let docxText: { text: string; truncated: boolean } | null = null;
    if (sourceType === 'docx') {
      const extraction = await extractDocxText(new Uint8Array(fileBuffer), {
        timeoutMs: DOCX_EXTRACTION_TIMEOUT_MS,
        signal: request.signal,
      });
      if (!extraction.ok) {
        // `unavailable` is the server's state (worker busy or broken), not the file's: retry later.
        return extraction.kind === 'unavailable'
          ? NextResponse.json({ error: DOCX_UNAVAILABLE_MESSAGE }, { status: 503 })
          : NextResponse.json({ error: contentProblemMessage(extraction.reason) }, { status: 400 });
      }
      docxText = { text: extraction.text, truncated: extraction.truncated };
    } else {
      const contentProblem = verifyKnowledgeFileBytes(sourceType, new Uint8Array(fileBuffer));
      if (contentProblem) {
        return NextResponse.json({ error: contentProblemMessage(contentProblem) }, { status: 400 });
      }
    }

    const accessLevel = accessLevelRaw === 'admin' ? 'admin' : 'all';

    const tags: string[] = tagsRaw
      ? tagsRaw
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : [];

    const adminClient = getAdminClient();

    // Ensure the storage bucket exists (creates if missing)
    const { error: bucketCheckError } = await adminClient.storage.getBucket(AI_KNOWLEDGE_BUCKET);
    if (bucketCheckError) {
      await adminClient.storage.createBucket(AI_KNOWLEDGE_BUCKET, {
        public: false,
        fileSizeLimit: MAX_FILE_SIZE,
        allowedMimeTypes: [...ACCEPTED_MIME_TYPES],
      });
    }

    // Generate unique file path
    const timestamp = Date.now();
    const sanitizedFileName = file.name.replace(/[^a-zA-Z0-9.-]/g, '_');
    const filePath = `knowledge-sources/${sourceType}/${timestamp}_${sanitizedFileName}`;

    // Upload file to Supabase Storage
    const { data: uploadData, error: uploadError } = await adminClient.storage
      .from(AI_KNOWLEDGE_BUCKET)
      .upload(filePath, fileBuffer, {
        contentType: canonicalMime,
        upsert: false,
      });

    if (uploadError) {
      return failureResponse('storage_upload_failed', 'Failed to upload file');
    }

    // Create knowledge_sources record
    const { data: sourceData, error: sourceError } = await adminClient
      .from('knowledge_sources')
      .insert({
        title: title.trim(),
        source_type: sourceType,
        file_path: uploadData.path,
        is_active: true,
        created_by: user.id,
        description: description?.trim() || null,
        file_name: file.name,
        file_size: file.size,
        mime_type: canonicalMime,
        tags,
        processing_status: 'pending',
        access_level: accessLevel,
      })
      .select('*')
      .single();

    if (sourceError || !sourceData) {
      // Rollback: delete uploaded file
      await adminClient.storage.from(AI_KNOWLEDGE_BUCKET).remove([filePath]);
      return failureResponse('source_insert_failed', 'Failed to create knowledge source record');
    }

    // Audit at creation, so an invocation cut off while indexing still leaves its record.
    await insertAuditRow(adminClient, {
      table_name: 'knowledge_sources',
      record_id: sourceData.id,
      operation: 'INSERT',
      performed_by: user.id,
      action: 'upload_knowledge_source',
      metadata: {
        title: title.trim(),
        source_type: sourceType,
        file_name: file.name,
        file_size: file.size,
      },
    });

    // ── Extract text & generate embeddings inline ──
    // A source leaves `pending` exactly once: `ready` only when every chunk is stored,
    // `error` for every other outcome. Logs carry fixed reason codes only.
    let failure: IndexFailureReason | null;
    try {
      failure = await indexKnowledgeSource({
        adminClient,
        sourceId: sourceData.id,
        title: title.trim(),
        sourceType,
        fileBuffer,
        docxText,
        deadlineAt: startedAt + MAX_DURATION_MS - STATUS_WRITE_RESERVE_MS,
      });
    } catch {
      failure = 'processing_failed';
    }
    if (failure) {
      logEvent('error', 'ai_knowledge_index_failed', { reason: failure });
    }

    const writeStatus = async (status: 'ready' | 'error') => {
      try {
        const { data, error } = await adminClient
          .from('knowledge_sources')
          .update({ processing_status: status })
          .eq('id', sourceData.id)
          .select('*')
          .single();
        return error || !data ? null : data;
      } catch {
        return null;
      }
    };

    const src = await writeStatus(failure ? 'error' : 'ready');
    if (!src) {
      // Retrieval does not look at `processing_status`, so chunks left behind would stay
      // searchable under a source that never became ready: remove them, then try `error`.
      const cleanedUp = await adminClient
        .from('knowledge_embeddings')
        .delete()
        .eq('source_id', sourceData.id)
        .then(
          ({ error }) => !error,
          () => false
        );
      // Not cleaned up: the chunks may still be searchable. Say so in the log, keep the 500.
      if (!cleanedUp) logEvent('error', 'ai_knowledge_upload_failed', { reason: 'cleanup_failed' });
      if (!failure) await writeStatus('error');
      return failureResponse('status_write_failed', 'Failed to finalize knowledge source');
    }

    // Transform to KnowledgeSource shape for frontend
    const fileTypeMap: Record<string, string> = { pdf: 'pdf', docx: 'docx', txt: 'txt' };
    const response = {
      id: src.id,
      fileName: src.file_name ?? src.title,
      fileType: fileTypeMap[src.source_type] ?? 'pdf',
      uploadedAt: src.created_at,
      uploadedBy: src.created_by ?? 'system',
      status: src.processing_status ?? 'ready',
      accessLevel: src.access_level ?? 'all',
      title: src.title,
      description: src.description,
      sourceType: src.source_type,
      filePath: src.file_path,
      tags: src.tags ?? [],
      isActive: src.is_active,
    };

    return NextResponse.json({ data: response }, { status: 201 });
  } catch {
    return failureResponse('unexpected_error', 'Internal server error');
  }
}
