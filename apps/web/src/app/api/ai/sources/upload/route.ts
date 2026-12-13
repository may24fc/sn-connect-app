import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import { internalErrorResponse } from '@/lib/api/responses';
import { insertAuditRow } from '@/lib/audit';
import { logEvent } from '@/lib/observability/logger';
import { resolveStagedFormData } from '@/lib/storage/upload-staging.server';
import { chunkDocument, generateBatchEmbeddings } from '@hr-portal/ai';
import { type NextRequest, NextResponse } from 'next/server';
import { extractText, getDocumentProxy } from 'unpdf';
import { getAdminClient, getAuthedSupabase, isAiAdmin } from '../../_lib';

// Ensure Node.js runtime
export const runtime = 'nodejs';

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
];

const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.txt', '.md'];

const LEGACY_WORD_MIME_TYPE = 'application/msword';
const LEGACY_WORD_MESSAGE =
  'Old Word (.doc) files are not supported. Open the file in Word, save it as .docx, and upload that.';

/** Shortest extracted text that is worth indexing. */
const MIN_EXTRACTED_TEXT_LENGTH = 20;

/**
 * Why a source ended in `error`. Fixed codes only: they are logged, so they must never carry
 * document text, titles, or error messages.
 */
type IndexFailureReason =
  | 'extraction_failed'
  | 'text_too_short'
  | 'no_chunks'
  | 'embedding_failed'
  | 'insert_failed'
  | 'processing_failed';

const AI_KNOWLEDGE_BUCKET = 'ai-knowledge';

/** Legacy binary Word (.doc) cannot be read by mammoth, so it is refused up front. */
function isLegacyWordFile(filename: string, mimeType: string): boolean {
  const extension = getFileExtension(filename);
  return extension === '.doc' || (mimeType === LEGACY_WORD_MIME_TYPE && extension !== '.docx');
}

function getFileExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  return lastDot >= 0 ? filename.slice(lastDot).toLowerCase() : '';
}

/** Map file extension to the knowledge_source_type DB enum */
function getKnowledgeSourceType(filename: string): 'pdf' | 'docx' | 'txt' {
  const ext = getFileExtension(filename);
  switch (ext) {
    case '.pdf':
      return 'pdf';
    case '.docx':
      return 'docx';
    case '.txt':
    case '.md':
      return 'txt';
    default:
      return 'pdf';
  }
}

/** Text of the file, or `null` when the file cannot be read as its declared type. */
async function extractSourceText(
  sourceType: 'pdf' | 'docx' | 'txt',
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

    if (sourceType === 'docx') {
      // A .docx is a ZIP of compressed XML; only mammoth can read its text.
      const mammoth = await import('mammoth');
      const result = await mammoth.extractRawText({ buffer: Buffer.from(fileBuffer) });
      return result.value
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
    }

    return Buffer.from(fileBuffer).toString('utf-8');
  } catch {
    return null;
  }
}

/**
 * Extracts, chunks, embeds and stores one source. Returns `null` only when every chunk was
 * embedded and inserted; otherwise a fixed reason and nothing is left in `knowledge_embeddings`
 * for the source (the insert is a single statement, and nothing is inserted unless all chunks
 * embedded).
 */
async function indexKnowledgeSource(params: {
  adminClient: ReturnType<typeof getAdminClient>;
  sourceId: string;
  title: string;
  sourceType: 'pdf' | 'docx' | 'txt';
  fileBuffer: ArrayBuffer;
}): Promise<IndexFailureReason | null> {
  const { adminClient, sourceId, title, sourceType, fileBuffer } = params;

  const rawText = await extractSourceText(sourceType, fileBuffer);
  if (rawText === null) return 'extraction_failed';
  if (rawText.trim().length < MIN_EXTRACTED_TEXT_LENGTH) return 'text_too_short';

  const { chunks } = chunkDocument({
    id: sourceId,
    content: rawText,
    sourceType: sourceType === 'txt' ? 'manual' : sourceType,
    title,
  });
  if (chunks.length === 0) return 'no_chunks';

  const batchResult = await generateBatchEmbeddings(chunks.map((c) => c.content));

  const rows: Array<{
    source_id: string;
    chunk_index: number;
    chunk_text: string;
    embedding: string;
    metadata: Record<string, unknown>;
  }> = [];
  for (const [i, chunk] of chunks.entries()) {
    const result = batchResult.results[i];
    if (!result || result.embedding.length === 0) return 'embedding_failed';
    rows.push({
      source_id: sourceId,
      chunk_index: chunk.metadata.chunkIndex,
      chunk_text: chunk.content,
      embedding: JSON.stringify(result.embedding),
      metadata: { ...chunk.metadata },
    });
  }

  const { error: insertError } = await adminClient.from('knowledge_embeddings').insert(rows);
  return insertError ? 'insert_failed' : null;
}

export async function POST(request: NextRequest) {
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

    // Validate file type by MIME and extension
    const extension = getFileExtension(file.name);
    if (!ALLOWED_MIME_TYPES.includes(file.type) && !ALLOWED_EXTENSIONS.includes(extension)) {
      return NextResponse.json(
        {
          error: 'File type not allowed. Accepted types: PDF, DOCX, TXT, MD',
        },
        { status: 400 }
      );
    }

    // Validate required fields
    if (!title || title.trim().length === 0) {
      return NextResponse.json({ error: 'Title is required' }, { status: 400 });
    }

    const sourceType = getKnowledgeSourceType(file.name);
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
        allowedMimeTypes: ALLOWED_MIME_TYPES,
      });
    }

    // Generate unique file path
    const timestamp = Date.now();
    const sanitizedFileName = file.name.replace(/[^a-zA-Z0-9.-]/g, '_');
    const filePath = `knowledge-sources/${sourceType}/${timestamp}_${sanitizedFileName}`;

    // Upload file to Supabase Storage
    const fileBuffer = await file.arrayBuffer();
    const { data: uploadData, error: uploadError } = await adminClient.storage
      .from(AI_KNOWLEDGE_BUCKET)
      .upload(filePath, fileBuffer, {
        contentType: file.type,
        upsert: false,
      });

    if (uploadError) {
      return internalErrorResponse(
        'POST /api/ai/sources/upload: storage upload',
        uploadError,
        'Failed to upload file'
      );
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
        mime_type: file.type,
        tags,
        processing_status: 'pending',
        access_level: accessLevel,
      })
      .select('*')
      .single();

    if (sourceError || !sourceData) {
      // Rollback: delete uploaded file
      await adminClient.storage.from(AI_KNOWLEDGE_BUCKET).remove([filePath]);
      return internalErrorResponse(
        'POST /api/ai/sources/upload: create source record',
        sourceError,
        'Failed to create knowledge source record'
      );
    }

    // ── Extract text & generate embeddings inline ──
    // A source leaves `pending` exactly once: `ready` only when every chunk is stored,
    // `error` for every other outcome. Logs carry the source id and a fixed reason only.
    const embedTask = (async () => {
      let failure: IndexFailureReason | null;
      try {
        failure = await indexKnowledgeSource({
          adminClient,
          sourceId: sourceData.id,
          title: title.trim(),
          sourceType,
          fileBuffer,
        });
      } catch {
        failure = 'processing_failed';
      }

      if (failure) {
        logEvent('error', 'ai_knowledge_index_failed', {
          source_id: sourceData.id,
          reason: failure,
        });
      }

      const { error: statusError } = await adminClient
        .from('knowledge_sources')
        .update({ processing_status: failure ? 'error' : 'ready' })
        .eq('id', sourceData.id);
      if (statusError) {
        logEvent('error', 'ai_knowledge_status_update_failed', {
          source_id: sourceData.id,
          code: typeof statusError.code === 'string' ? statusError.code : null,
        });
      }
    })();

    // On serverless (Vercel), we await to prevent early termination
    await embedTask;

    // Log to audit_logs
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

    // Re-fetch to get the final processing_status (updated by embed task above)
    const { data: finalData } = await adminClient
      .from('knowledge_sources')
      .select('*')
      .eq('id', sourceData.id)
      .single();

    const src = finalData ?? sourceData;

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
  } catch (error) {
    return internalErrorResponse('POST /api/ai/sources/upload', error, 'Internal server error');
  }
}
