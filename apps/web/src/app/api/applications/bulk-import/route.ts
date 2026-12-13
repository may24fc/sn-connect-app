import { performance } from 'node:perf_hooks';
import { insertAuditRow } from '@/lib/audit';
import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import { type OpenedFormData, openStagedFormData } from '@/lib/storage/upload-staging.server';
import { type NextRequest, NextResponse } from 'next/server';
import { extractText, getDocumentProxy } from 'unpdf';
import { evaluationEventId, newEvaluationGeneration } from '@/lib/ats/evaluation-generation';
import { extractApplicantContactInfoFromResumeText } from '@/lib/ats/resume-contact';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { extractDocxText } from '@/lib/docx/extract-docx-text.server';
import { getAuthedSupabase, hasAtsAccess } from '../../jobs/_lib';
import { inngest } from '@/lib/inngest/client';

export const runtime = 'nodejs';

const MAX_FILES = 50;
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
const ALLOWED_EXTENSIONS = new Set(['.pdf', '.docx', '.doc']);
const APPLICATION_RESUMES_BUCKET = 'applications';
/**
 * Word files are read here only to find the applicant's name and email (parse-resume reads them
 * again later), so each gets a short Worker deadline and the whole request a total budget of
 * elapsed time from the start of the import loop (PDF parsing, storage uploads, inserts and event
 * sends spend it too). Files read after it is spent, or that cannot be read, are imported with a
 * placeholder identity.
 */
const DOCX_CONTACT_TIMEOUT_MS = 8_000;
const DOCX_CONTACT_BUDGET_MS = 60_000;
const FILENAME_NOISE_TOKENS = new Set([
  'resume',
  'cv',
  'curriculum',
  'vitae',
  'final',
  'latest',
  'updated',
  'update',
  'draft',
  'copy',
]);

function getExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  return lastDot >= 0 ? filename.slice(lastDot).toLowerCase() : '';
}

/**
 * Extract a display name from a filename.
 * e.g. "John_Doe_Resume.pdf" → "John Doe Resume"
 */
function nameFromFilename(filename: string): string {
  const withoutExt = filename.replace(/\.[^.]+$/, '');

  const cleanedTokens = withoutExt
    .replace(/[()\[\]{}]+/g, ' ')
    .replace(/[._-]+/g, ' ')
    // Split camelCase / PascalCase boundaries: "ResumeArabellaAndrada" → "Resume Arabella Andrada"
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/\b\d{4}(?:\d{2})?(?:\d{2})?\b/g, ' ')
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean)
    .filter((token) => !FILENAME_NOISE_TOKENS.has(token.toLowerCase()));

  if (cleanedTokens.length === 0) {
    return 'Imported Applicant';
  }

  return cleanedTokens
    .map((token) => token.charAt(0).toUpperCase() + token.slice(1).toLowerCase())
    .join(' ');
}

async function extractResumeText(
  buffer: Buffer,
  ext: string,
  docxTimeoutMs: number
): Promise<string> {
  if (ext === '.pdf') {
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    try {
      const { text } = await extractText(pdf, { mergePages: true });
      return text
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
    } finally {
      await pdf.destroy();
    }
  }

  if (ext === '.docx' || ext === '.doc') {
    // Untrusted Word XML is parsed only in a resource-limited Worker; a legacy .doc is not a
    // ZIP and fails its package check. Any failure (unreadable or unavailable) just means no
    // contact details.
    if (docxTimeoutMs <= 0) return '';
    const result = await extractDocxText(new Uint8Array(buffer), { timeoutMs: docxTimeoutMs });
    return result.ok ? result.text : '';
  }

  return '';
}

export async function POST(request: NextRequest) {
  let opened: OpenedFormData | null = null;
  try {
    const { supabase, user, role, hasAtsGrant, error: authError } = await getAuthedSupabase();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!hasAtsAccess(role, hasAtsGrant)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const limited = await enforceRateLimit(RATE_LIMITS.bulkImports, user.id);
    if (limited) return limited;

    // Staged files are downloaded one at a time inside the import loop, not all up front, so the
    // request holds one résumé (plus the Word worker) at a time instead of up to 50.
    opened = await openStagedFormData(await request.formData());
    const jobPostingId = opened.fields.get('job_posting_id') as string | null;

    if (!jobPostingId) {
      return NextResponse.json(
        { error: 'job_posting_id is required' },
        { status: 400 },
      );
    }

    // Validate the job posting exists
    const { data: posting, error: postingError } = await supabase
      .from('job_postings')
      .select('id, title')
      .eq('id', jobPostingId)
      .is('deleted_at', null)
      .single();

    if (postingError || !posting) {
      return NextResponse.json(
        { error: 'Job posting not found' },
        { status: 404 },
      );
    }

    const files = opened.files.filter((file) => file.key === 'files');

    if (files.length === 0) {
      return NextResponse.json(
        { error: 'At least one file is required' },
        { status: 400 },
      );
    }

    if (files.length > MAX_FILES) {
      return NextResponse.json(
        { error: `Maximum ${MAX_FILES} files allowed per import` },
        { status: 400 },
      );
    }

    // Validate each file before processing
    // A staged file's size is known only once it is read; it is checked again then.
    for (const file of files) {
      if (file.size !== null && file.size > MAX_FILE_SIZE) {
        return NextResponse.json(
          { error: `File "${file.name}" exceeds 10MB limit` },
          { status: 400 },
        );
      }
      const ext = getExtension(file.name);
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        return NextResponse.json(
          { error: `File "${file.name}" is not a supported format. Use PDF or DOCX.` },
          { status: 400 },
        );
      }
    }

    const adminClient = createSupabaseAdminClient();
    const docxBudgetEndsAt = performance.now() + DOCX_CONTACT_BUDGET_MS;
    const results: Array<{ applicationId: string; fileName: string; status: string }> = [];
    const errors: Array<{ fileName: string; error: string }> = [];

    for (const source of files) {
      try {
        const file = await source.open();
        if (file.size > MAX_FILE_SIZE) {
          errors.push({ fileName: file.name, error: `File "${file.name}" exceeds 10MB limit` });
          continue;
        }
        const ext = getExtension(file.name);
        const storagePath = `${jobPostingId}/${crypto.randomUUID()}${ext}`;

        const buffer = Buffer.from(await file.arrayBuffer());

        let applicantIdentity: {
          email?: string;
          full_name?: string;
        } = {};

        try {
          const extractedText = await extractResumeText(
            buffer,
            ext,
            Math.min(DOCX_CONTACT_TIMEOUT_MS, docxBudgetEndsAt - performance.now())
          );
          if (extractedText.length > 0) {
            applicantIdentity = extractApplicantContactInfoFromResumeText(extractedText);
          }
        } catch (contactError) {
          console.error('[ATS] Failed to extract applicant contact info during import:', contactError);
        }

        // Upload to Supabase Storage
        const { error: uploadError } = await adminClient.storage
          .from(APPLICATION_RESUMES_BUCKET)
          .upload(storagePath, buffer, {
            contentType: file.type || 'application/octet-stream',
            upsert: false,
          });

        if (uploadError) {
          errors.push({ fileName: file.name, error: `Upload failed: ${uploadError.message}` });
          continue;
        }

        // Create application row, enqueued under a fresh generation (the fencing token of its
        // parse and evaluation runs). If the event below is not sent, the row stays `queued` with
        // that generation and can be retried once stale.
        const generation = newEvaluationGeneration();
        const { data: application, error: insertError } = await adminClient
          .from('job_applications')
          .insert({
            job_posting_id: jobPostingId,
            full_name: applicantIdentity.full_name ?? nameFromFilename(file.name),
            email: applicantIdentity.email ?? `imported-${crypto.randomUUID().slice(0, 8)}@placeholder.local`,
            cv_url: storagePath,
            resume_url: storagePath,
            status: 'pending',
            ai_evaluation_status: 'queued',
            ai_evaluation_generation: generation,
          })
          .select('id')
          .single();

        if (insertError || !application) {
          errors.push({ fileName: file.name, error: `Insert failed: ${insertError?.message}` });
          continue;
        }

        // Fire Inngest event for parsing
        await inngest.send({
          id: evaluationEventId('upload', generation),
          name: 'ats/resume.upload',
          data: {
            applicationId: application.id,
            filePath: storagePath,
            generation,
          },
        });

        results.push({
          applicationId: application.id,
          fileName: file.name,
          status: 'queued',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        errors.push({ fileName: source.name, error: message });
      }
    }

    // Audit log the bulk import
    await insertAuditRow(adminClient, {
        performed_by: user.id,
        action: 'ats_bulk_import',
        table_name: 'job_applications',
        record_id: jobPostingId,
        operation: 'INSERT',
        metadata: {
          jobPostingId,
          jobTitle: posting.title,
          totalFiles: files.length,
          successCount: results.length,
          errorCount: errors.length,
        },
      });

    return NextResponse.json({
      data: {
        imported: results,
        errors,
        summary: {
          total: files.length,
          queued: results.length,
          failed: errors.length,
        },
      },
    });
  } catch (err) {
    console.error('Unexpected error in POST /api/applications/bulk-import:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  } finally {
    await opened?.close();
  }
}
