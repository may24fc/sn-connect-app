import { requeueParsingApplication, updateApplicationEvaluationStatus } from '@/lib/ats/evaluation';
import { logEvent } from '@/lib/observability/logger';
import { StepError } from 'inngest';
import { inngest } from '../client';

/**
 * Drains runs of the old résumé parser (`ats-parse-resume`) that are in flight at deploy.
 *
 * Inngest finds a run's code by function id (the `fnId` of each call) and asks for its next step
 * by the hash of the step id. The old graph was claim-parse-work → download-file → extract-text →
 * save-parsed-text → extract-contact-info → trigger-evaluation (mark-parse-too-short and
 * mark-parse-failed on failure). If the new graph were served under the old id, a run retrying
 * `extract-text` would ask for a step the code no longer reaches: the SDK answers "step not found"
 * as a retryable error until the run fails, and the row stays `parsing`.
 *
 * So the old id keeps the old step ids in the old order, but no step does the old work. The first
 * step that has not already run hands the résumé to the new function (`ats-parse-resume-v2`) with
 * an event whose id is fixed per run, so a retried hand-off is deduplicated by Inngest and the
 * résumé is parsed once. Steps return only `{ handedOff: true }`, never file bytes or text.
 *
 * The trigger is an event nothing sends, so new uploads only start the new function. Remove this
 * function once the old id shows no runs in Inngest (its runs had no finish timeout).
 */

const MIN_RESUME_LENGTH = 20;

type HandOff = { handedOff: true };

function isHandOff(value: unknown): value is HandOff {
  return (
    typeof value === 'object' && value !== null && 'handedOff' in value && value.handedOff === true
  );
}

function isClaimed(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && 'claimed' in value && value.claimed === true
  );
}

/** Event id for a run's hand-off: the same on every retry, so Inngest keeps only the first. */
export function handOffEventId(runId: string): string {
  return `ats-parse-resume-handoff-${runId}`;
}

async function handOff(
  applicationId: string,
  filePath: string,
  runId: string,
  releaseClaim: boolean
): Promise<HandOff> {
  try {
    // This run holds the `parsing` claim; give it back so the new function can claim the row.
    if (releaseClaim) await requeueParsingApplication(applicationId, new Date());
    await inngest.send({
      id: handOffEventId(runId),
      name: 'ats/resume.upload',
      data: { applicationId, filePath },
    });
  } catch {
    throw new Error('resume_handoff_failed');
  }
  return { handedOff: true };
}

async function markFailed(applicationId: string): Promise<void> {
  try {
    await updateApplicationEvaluationStatus(applicationId, 'failed');
  } catch {
    throw new Error('resume_status_write_failed');
  }
}

export const parseResumeLegacyDrain = inngest.createFunction(
  {
    id: 'ats-parse-resume',
    retries: 3,
    throttle: { limit: 10, period: '1m' },
  },
  { event: 'ats/resume.upload.legacy-drain' },
  async ({ event, step, runId }) => {
    const { applicationId, filePath } = event.data;
    const pass = (releaseClaim: boolean) => () =>
      handOff(applicationId, filePath, runId, releaseClaim);
    const handedOff = { status: 'handed_off', applicationId };

    try {
      // A run that had not started yet: pass the upload on without claiming anything.
      const claim: unknown = await step.run('claim-parse-work', pass(false));
      if (isHandOff(claim)) return handedOff;
      if (!isClaimed(claim)) return { status: 'ignored', applicationId };

      if (isHandOff(await step.run('download-file', pass(true)))) return handedOff;

      // Memoized output of the old step is the text itself; only its length is read here.
      const text: unknown = await step.run('extract-text', pass(true));
      if (isHandOff(text)) return handedOff;
      if (typeof text !== 'string' || text.length < MIN_RESUME_LENGTH) {
        await step.run('mark-parse-too-short', () => markFailed(applicationId));
        return { status: 'failed', applicationId };
      }

      if (isHandOff(await step.run('save-parsed-text', pass(true)))) return handedOff;
      if (isHandOff(await step.run('extract-contact-info', pass(true)))) return handedOff;

      // The old run saved the text already; only the evaluation trigger was left.
      await step.sendEvent('trigger-evaluation', {
        name: 'ats/resume.parsed',
        data: { applicationId },
      });
      return { status: 'parsed', applicationId };
    } catch (error) {
      await step.run('mark-parse-failed', async () => {
        try {
          await updateApplicationEvaluationStatus(applicationId, 'failed');
        } catch {
          logEvent('error', 'ats_parse_status_write_failed', { reason: 'mark_failed' });
        }
      });
      throw error instanceof StepError ? error : new Error('resume_parse_failed');
    }
  }
);
