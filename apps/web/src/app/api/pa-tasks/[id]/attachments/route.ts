import { logActivity } from '@/lib/audit';
import { paTaskAttachmentCreateSchema } from '@/lib/schemas/pa-task.schema';
import { signRecordFile, uploadRecordFile } from '@/lib/storage/record-storage.server';
import { resolveStagedFormData } from '@/lib/storage/upload-staging.server';
import type { createSupabaseAdminClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';
import { getPaTaskAuthedContext, getPaTaskWriteErrorMessage } from '../../_lib';

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]);

const ALLOWED_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.pdf',
  '.doc',
  '.docx',
  '.txt',
]);
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;
const MAX_TITLE_LENGTH = 200;
const PA_TASK_ATTACHMENTS_BUCKET = 'pa-task-attachments';

function normalizeAttachmentTitle(value: string | null | undefined): string {
  return String(value ?? '')
    .trim()
    .slice(0, MAX_TITLE_LENGTH);
}

async function resolveAttachmentTitle(
  supabaseAdmin: AdminClient,
  taskId: string,
  attachmentType: 'file' | 'link',
  providedTitle: string | null | undefined,
  fileName?: string | null
): Promise<string> {
  const normalizedTitle = normalizeAttachmentTitle(providedTitle);
  if (normalizedTitle) {
    return normalizedTitle;
  }

  if (attachmentType === 'file') {
    const extractedFileName = String(fileName ?? '')
      .split(/[\\/]/)
      .pop();
    const normalizedFileName = normalizeAttachmentTitle(extractedFileName);
    if (normalizedFileName) {
      return normalizedFileName;
    }
  }

  const { count, error } = await supabaseAdmin
    .from('pa_task_attachments')
    .select('id', { count: 'exact', head: true })
    .eq('pa_task_id', taskId)
    .eq('attachment_type', attachmentType)
    .is('deleted_at', null);

  if (error) {
    console.error('Failed to resolve PA task attachment fallback title:', error);
    return attachmentType === 'file' ? 'File 1' : 'Link 1';
  }

  const nextIndex = (count ?? 0) + 1;
  return attachmentType === 'file' ? `File ${nextIndex}` : `Link ${nextIndex}`;
}

function getAttachmentFileError(file: File): string | null {
  const fileName = file.name.toLowerCase();
  const hasAllowedMime = ALLOWED_MIME_TYPES.has(file.type.toLowerCase());
  const hasAllowedExtension = Array.from(ALLOWED_EXTENSIONS).some((extension) =>
    fileName.endsWith(extension)
  );

  if (!hasAllowedMime && !hasAllowedExtension) {
    return 'Unsupported file type. Allowed: JPG, JPEG, PNG, WEBP, GIF, PDF, DOC, DOCX, and TXT.';
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    return 'File exceeds 10MB size limit.';
  }

  return null;
}

async function ensureTaskExists(supabaseAdmin: AdminClient, taskId: string) {
  const { data, error } = await supabaseAdmin
    .from('pa_tasks')
    .select('id')
    .eq('id', taskId)
    .is('deleted_at', null)
    .maybeSingle();

  if (error) {
    console.error('Failed to validate PA task id for attachment:', error);
    return { ok: false as const, status: 500, error: 'Failed to validate task' };
  }

  if (!data) {
    return { ok: false as const, status: 404, error: 'PA task not found' };
  }

  // The stored id (canonical lower-case form) is what storage keys are built from.
  return { ok: true as const, taskId: data.id as string };
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await getPaTaskAuthedContext();
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { supabaseAdmin, canAccess } = auth.context;
    if (!canAccess) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { id } = await params;
    const taskCheck = await ensureTaskExists(supabaseAdmin, id);
    if (!taskCheck.ok) {
      return NextResponse.json({ error: taskCheck.error }, { status: taskCheck.status });
    }

    const { data, error } = await supabaseAdmin
      .from('pa_task_attachments')
      .select('*')
      .eq('pa_task_id', id)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (error) {
      console.error('Failed to fetch PA task attachments:', error);
      return NextResponse.json({ error: 'Failed to fetch attachments' }, { status: 500 });
    }

    const attachmentsWithUrls = await Promise.all(
      (data ?? []).map(async (attachment) => {
        if (attachment.attachment_type !== 'file' || !attachment.storage_path) {
          return attachment;
        }

        return {
          ...attachment,
          signed_url: await signRecordFile(
            supabaseAdmin.storage.from(PA_TASK_ATTACHMENTS_BUCKET),
            attachment.storage_path,
            [taskCheck.taskId],
            60 * 10
          ),
        };
      })
    );

    return NextResponse.json({ data: attachmentsWithUrls });
  } catch (error) {
    console.error('Unexpected error in GET /api/pa-tasks/[id]/attachments:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await getPaTaskAuthedContext();
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { supabaseAdmin, user, canAccess } = auth.context;
    if (!canAccess) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { id } = await params;
    const taskCheck = await ensureTaskExists(supabaseAdmin, id);
    if (!taskCheck.ok) {
      return NextResponse.json({ error: taskCheck.error }, { status: taskCheck.status });
    }

    const contentType = request.headers.get('content-type') ?? '';
    const insertQuery = supabaseAdmin.from('pa_task_attachments');
    let data: { id: string; attachment_type: string } | null = null;
    let error: { code?: string; message?: string } | null = null;

    if (contentType.includes('multipart/form-data')) {
      const formData = await resolveStagedFormData(await request.formData());
      const title = String(formData.get('title') ?? '').trim();
      const file = formData.get('file');

      if (!(file instanceof File)) {
        return NextResponse.json({ error: 'A file is required' }, { status: 400 });
      }

      const fileValidationError = getAttachmentFileError(file);
      if (fileValidationError) {
        return NextResponse.json({ error: fileValidationError }, { status: 400 });
      }

      const resolvedTitle = await resolveAttachmentTitle(
        supabaseAdmin,
        id,
        'file',
        title,
        file.name
      );

      const storagePath = await uploadRecordFile(
        supabaseAdmin.storage.from(PA_TASK_ATTACHMENTS_BUCKET),
        [taskCheck.taskId],
        file
      );

      if (!storagePath) {
        console.error('Failed to upload PA task attachment file');
        return NextResponse.json({ error: 'Failed to upload file' }, { status: 500 });
      }

      const insertResult = await insertQuery
        .insert({
          pa_task_id: id,
          attachment_type: 'file',
          title: resolvedTitle,
          storage_path: storagePath,
          file_size_bytes: file.size,
          mime_type: file.type,
          created_by: user.id,
        })
        .select('*')
        .single();

      data = insertResult.data;
      error = insertResult.error;
      if (error || !data) {
        await supabaseAdmin.storage.from(PA_TASK_ATTACHMENTS_BUCKET).remove([storagePath]);
      }
    } else {
      const rawBody = await request.text();

      if (!rawBody.trim()) {
        return NextResponse.json({ error: 'Request body is required.' }, { status: 400 });
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
      }

      const parsed = paTaskAttachmentCreateSchema.safeParse(parsedJson);
      if (!parsed.success) {
        return NextResponse.json(
          { error: 'Invalid request body', details: parsed.error.flatten() },
          { status: 400 }
        );
      }

      const insertResult = await insertQuery
        .insert({
          pa_task_id: id,
          attachment_type: 'link',
          title: await resolveAttachmentTitle(supabaseAdmin, id, 'link', parsed.data.title),
          url: parsed.data.url,
          created_by: user.id,
        })
        .select('*')
        .single();

      data = insertResult.data;
      error = insertResult.error;
    }

    if (error || !data) {
      console.error('Failed to create PA task attachment:', error);
      return NextResponse.json({ error: getPaTaskWriteErrorMessage(error) }, { status: 500 });
    }

    logActivity(supabaseAdmin, {
      userId: user.id,
      action: 'create_pa_task_attachment',
      tableName: 'pa_task_attachments',
      recordId: data.id,
      metadata: { paTaskId: id, attachmentType: data.attachment_type },
    });

    return NextResponse.json({ data }, { status: 201 });
  } catch (error) {
    console.error('Unexpected error in POST /api/pa-tasks/[id]/attachments:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
