/**
 * How long a résumé parse run may live, retries included. Inngest cancels the run after this
 * (`timeouts.finish`), so a run that has not finished by then never will.
 */
export const RESUME_PARSE_FINISH_TIMEOUT = '10m';
const RESUME_PARSE_FINISH_TIMEOUT_MS = 10 * 60_000;

/**
 * A `parsing` status older than this has no live run behind it: the run that claimed it finished,
 * failed or was cancelled without writing a final status. The claim step is the run's first step
 * and stamps `updated_at`, so this is the finish timeout plus a margin for queueing and clock skew.
 */
export const STALE_PARSING_AFTER_MS = RESUME_PARSE_FINISH_TIMEOUT_MS + 5 * 60_000;

/** True when a `parsing` status is old enough that the evaluate route will accept a retry. */
export function isStaleParsing(
  status: string | null | undefined,
  updatedAt: string | null | undefined,
  now: number = Date.now()
): boolean {
  if (status !== 'parsing' || !updatedAt) return false;
  const writtenAt = Date.parse(updatedAt);
  return Number.isFinite(writtenAt) && now - writtenAt > STALE_PARSING_AFTER_MS;
}
