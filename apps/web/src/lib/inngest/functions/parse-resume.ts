import {
  type EvaluationGeneration,
  claimResumeParse,
  getApplicationEvaluationStatus,
  releaseResumeParse,
  saveResumeParse,
} from '@/lib/ats/evaluation';
import { evaluationEventId } from '@/lib/ats/evaluation-generation';
import { extractApplicantContactInfoFromResumeText } from '@/lib/ats/resume-contact';
import { RESUME_PARSE_FINISH_TIMEOUT } from '@/lib/ats/resume-parse-timing';
import { extractDocxText } from '@/lib/docx/extract-docx-text.server';
import { logEvent } from '@/lib/observability/logger';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { StepError } from 'inngest';
import { getLangWatchTracer } from 'langwatch/observability';
import { extractText, getDocumentProxy } from 'unpdf';
import { inngest } from '../client';

const APPLICATION_RESUMES_BUCKET = 'applications';
const ALLOWED_RESUME_EXTENSIONS = new Set(['pdf', 'doc', 'docx']);
/** Résumés come from the anonymous public form, so Word files are read in a limited Worker. */
const DOCX_EXTRACTION_TIMEOUT_MS = 20_000;
const MIN_RESUME_LENGTH = 20;
const MAX_RESUME_LENGTH = 30_000;

const ALLOWED_RESUME_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/octet-stream',
]);

/**
 * Fixed codes for operational failures. Step errors are kept in Inngest's run history and sent to
 * tracing, so they never carry a driver message, file name or résumé text.
 */
type ResumeParseErrorCode =
  | 'resume_claim_failed'
  | 'resume_download_failed'
  | 'resume_unsupported_type'
  | 'resume_extraction_unavailable'
  | 'resume_save_failed'
  | 'resume_status_write_failed'
  | 'resume_parse_failed';

class ResumeParseError extends Error {
  constructor(readonly code: ResumeParseErrorCode) {
    super(code);
    this.name = 'ResumeParseError';
  }
}

function coded(error: unknown, fallback: ResumeParseErrorCode): ResumeParseError {
  return error instanceof ResumeParseError ? error : new ResumeParseError(fallback);
}

/**
 * What the parse step returns, and so what Inngest stores as its output: status and counts only,
 * never the file or its text.
 */
export type ParseResumeFileResult =
  | {
      status: 'parsed';
      characters: number;
      originalCharacters: number;
      truncated: boolean;
    }
  | { status: 'failed'; reason: 'unreadable' | 'too_short' }
  /** The row was enqueued again under a newer generation: nothing saved. */
  | { status: 'superseded' };

function normalize(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Downloads, reads and stores one résumé. Runs as a single durable step so the file and its text
 * never cross a step boundary. `null` text: a Word file that could not be read.
 */
async function readResumeText(bytes: Uint8Array, ext: string): Promise<string | null> {
  if (ext === 'pdf') {
    const pdf = await getDocumentProxy(bytes);
    try {
      const { text } = await extractText(pdf, { mergePages: true });
      return text;
    } finally {
      await pdf.destroy();
    }
  }
  if (ext === 'docx' || ext === 'doc') {
    // The download is not needed after this, so its memory is handed to the Worker, not copied.
    const result = await extractDocxText(bytes, {
      timeoutMs: DOCX_EXTRACTION_TIMEOUT_MS,
      transfer: true,
    });
    if (result.ok) return result.text;
    // Busy or broken worker: not the file's fault, so the step fails and Inngest retries it.
    if (result.kind === 'unavailable') throw new ResumeParseError('resume_extraction_unavailable');
    return null;
  }
  return Buffer.from(bytes).toString('utf-8');
}

async function parseResumeFile(
  applicationId: string,
  filePath: string,
  generation: EvaluationGeneration,
  runId: string
): Promise<ParseResumeFileResult> {
  const supabase = createSupabaseAdminClient();

  const { data, error } = await supabase.storage
    .from(APPLICATION_RESUMES_BUCKET)
    .download(filePath);
  if (error || !data) throw new ResumeParseError('resume_download_failed');

  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  const contentType = data.type?.toLowerCase() ?? null;
  if (!ALLOWED_RESUME_EXTENSIONS.has(ext)) throw new ResumeParseError('resume_unsupported_type');
  if (contentType && !ALLOWED_RESUME_MIME_TYPES.has(contentType)) {
    throw new ResumeParseError('resume_unsupported_type');
  }

  const raw = await readResumeText(new Uint8Array(await data.arrayBuffer()), ext);
  const markdown = raw === null ? null : normalize(raw);

  if (markdown === null || markdown.length < MIN_RESUME_LENGTH) {
    // The same bytes would fail again, so the run ends instead of retrying. The caller records the
    // status in its own step, so a failed write is retried without reading the file again.
    return { status: 'failed', reason: markdown === null ? 'unreadable' : 'too_short' };
  }

  const truncated = markdown.length > MAX_RESUME_LENGTH;
  const stored = truncated
    ? `${markdown.slice(0, MAX_RESUME_LENGTH)}\n\n[Resume truncated — ${markdown.length} characters total]`
    : markdown;

  // Bulk-imported rows have placeholder emails: take the real name and email from the résumé.
  const { data: app } = await supabase
    .from('job_applications')
    .select('email')
    .eq('id', applicationId)
    .single();
  const contact = app?.email?.endsWith('@placeholder.local')
    ? extractApplicantContactInfoFromResumeText(stored)
    : {};

  // Text, contact details and the status in one write, applied only while the row still carries
  // this event's generation, so a run of an older enqueue cannot overwrite a newer one. A retry of
  // this step after the save committed writes the same values again and succeeds.
  let saved: boolean;
  try {
    saved = await saveResumeParse(applicationId, generation, runId, {
      parsed_resume_markdown: stored,
      ...contact,
    });
  } catch {
    throw new ResumeParseError('resume_save_failed');
  }
  if (!saved) {
    logEvent('warn', 'ats_fence_mismatch', { stage: 'parse_save' });
    return { status: 'superseded' };
  }

  return {
    status: 'parsed',
    characters: stored.length,
    originalCharacters: markdown.length,
    truncated,
  };
}

/**
 * The evaluation event for a parsed résumé. One id per enqueue (or per run, for an event without a
 * generation): a resend, from a retried step or a retried save, is deduplicated by Inngest, so the
 * evaluation runs once.
 */
function evaluationEvent(applicationId: string, generation: EvaluationGeneration, runId: string) {
  return generation
    ? {
        id: evaluationEventId('parsed', generation),
        name: 'ats/resume.parsed' as const,
        data: { applicationId, generation },
      }
    : {
        id: `ats-resume-parsed-run-${runId}`,
        name: 'ats/resume.parsed' as const,
        data: { applicationId },
      };
}

/**
 * Inngest function: Parse an uploaded resume (PDF/DOCX) to markdown.
 *
 * Triggered by `ats/resume.upload`.
 * Downloads the file from Supabase Storage, extracts text,
 * stores the markdown on the application row, and fires
 * `ats/resume.parsed` for AI evaluation.
 *
 * The id is new (`-v2`) because the step graph changed. Runs of the old graph that were scheduled
 * or in flight at deploy keep the old id and its unchanged code (parse-resume-legacy.ts).
 *
 * Every claim and status write is conditional on the event's enqueue generation
 * (lib/ats/evaluation-generation.ts) and on this run's id, so once the row is enqueued again, or
 * when another run of the same event holds it, this run can no longer change it. A retry of this
 * run's own steps matches both, so the claim and the save re-apply, and the evaluation event keeps
 * one id per generation.
 */
export const parseResume = inngest.createFunction(
  {
    id: 'ats-parse-resume-v2',
    retries: 3,
    throttle: { limit: 10, period: '1m' },
    // Bounds the run, retries included, so a `parsing` status older than this is known stale.
    timeouts: { finish: RESUME_PARSE_FINISH_TIMEOUT },
  },
  { event: 'ats/resume.upload' },
  async ({ event, step, runId }) => {
    const { applicationId, filePath } = event.data;
    const generation = event.data.generation ?? null;
    const fileExtension = filePath.split('.').pop()?.toLowerCase() ?? 'unknown';
    const atsTracer = getLangWatchTracer('sn-connect-ai-ats');

    return await atsTracer.withActiveSpan('ats-parse-resume', async (workflowSpan) => {
      workflowSpan.setType('workflow');
      workflowSpan.setInput('json', {
        applicationId,
        fileExtension,
        storageBucket: APPLICATION_RESUMES_BUCKET,
      });
      workflowSpan.setAttribute('ai.feature', 'ats');
      workflowSpan.setAttribute('ats.stage', 'parse');
      workflowSpan.setAttribute('ats.application.id', applicationId);
      workflowSpan.setAttribute('langwatch.thread.id', `ats:${applicationId}`);
      workflowSpan.setAttribute('langwatch.labels', ['ATS', 'Resume Parsing']);

      try {
        const parseClaim = await step.run('claim-parse-work', async () => {
          try {
            const claimed = await claimResumeParse(applicationId, generation, runId);
            if (claimed) return { claimed: true, status: 'parsing' };
            logEvent('warn', 'ats_fence_mismatch', { stage: 'parse_claim' });
            const currentStatus = await getApplicationEvaluationStatus(applicationId);
            return { claimed: false, status: currentStatus };
          } catch {
            throw new ResumeParseError('resume_claim_failed');
          }
        });

        if (!parseClaim.claimed) {
          const result = {
            status: 'ignored',
            reason: `Resume parse already handled with status ${parseClaim.status ?? 'unknown'}`,
            applicationId,
          };

          workflowSpan.setOutput('json', result);
          return result;
        }

        const parsed = await atsTracer.withActiveSpan(
          'ats-resume-text-extraction',
          async (extractSpan) => {
            extractSpan.setType('tool');
            extractSpan.setInput('json', { applicationId, fileExtension });
            extractSpan.setAttribute('ai.feature', 'ats');
            extractSpan.setAttribute('ats.stage', 'extract');
            extractSpan.setAttribute('ats.application.id', applicationId);
            extractSpan.setAttribute('langwatch.thread.id', `ats:${applicationId}`);
            extractSpan.setAttribute('langwatch.labels', ['ATS', 'Resume Extraction']);

            const result = await step.run(
              'parse-resume-file',
              async (): Promise<ParseResumeFileResult> => {
                try {
                  return await parseResumeFile(applicationId, filePath, generation, runId);
                } catch (error) {
                  throw coded(error, 'resume_parse_failed');
                }
              }
            );
            extractSpan.setOutput('json', result);
            return result;
          }
        );

        if (parsed.status === 'superseded') {
          const result = {
            status: 'ignored',
            reason: 'Application was enqueued again',
            applicationId,
          };
          workflowSpan.setOutput('json', result);
          return result;
        }

        if (parsed.status === 'failed') {
          // A no-op when the row has been enqueued again since.
          await step.run('mark-parse-rejected', async () => {
            try {
              const released = await releaseResumeParse(applicationId, generation, runId);
              if (!released) {
                logEvent('warn', 'ats_fence_mismatch', { stage: 'parse_rejected' });
              }
            } catch {
              throw new ResumeParseError('resume_status_write_failed');
            }
          });
          const reason =
            parsed.reason === 'unreadable'
              ? 'Resume file could not be read'
              : 'Resume text too short or empty';
          workflowSpan.setOutput('json', { status: 'failed', reason });
          return { status: 'failed', reason };
        }

        await step.sendEvent(
          'trigger-evaluation',
          evaluationEvent(applicationId, generation, runId)
        );

        const result = {
          status: 'parsed',
          applicationId,
          characters: parsed.characters,
        };

        workflowSpan.setOutput('json', {
          ...result,
          originalCharacters: parsed.originalCharacters,
          truncated: parsed.truncated,
          fileExtension,
        });

        return result;
      } catch (error) {
        await step.run('mark-parse-failed', async () => {
          try {
            const released = await releaseResumeParse(applicationId, generation, runId);
            if (!released) logEvent('warn', 'ats_fence_mismatch', { stage: 'parse_failed' });
          } catch {
            logEvent('error', 'ats_parse_status_write_failed', { reason: 'mark_failed' });
          }
        });
        // Only the fixed code reaches tracing and Inngest, never the underlying message. A StepError
        // (a step that used up its retries) is passed through as is: Inngest recognises that exact
        // object and ends the run, where a new error would make it retry the whole function.
        const failure = error instanceof StepError ? error : coded(error, 'resume_parse_failed');
        workflowSpan.recordException(failure);
        throw failure;
      }
    });
  }
);
