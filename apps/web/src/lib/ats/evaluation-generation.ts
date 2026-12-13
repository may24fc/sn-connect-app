/**
 * The enqueue generation: the fencing token of AI evaluation work on a job application
 * (`job_applications.ai_evaluation_generation`, migration 20261213100000).
 *
 * Every enqueue mints a fresh one and stores it in the same conditional write that sets
 * `queued`. The events sent for that enqueue carry it, and their Inngest event ids are derived from
 * it, so a resend of the same enqueue is deduplicated while a newer enqueue is not. Every claim and
 * status write by the parser and the evaluator applies only while the row still carries the event's
 * generation. `apps/www/src/app/api/applications/route.ts` mints the same way for public
 * applications (it cannot import this module); keep the event id format in step.
 */

export function newEvaluationGeneration(): string {
  return crypto.randomUUID();
}

/** Inngest event id for one enqueue's event of a kind: the same for every resend of it. */
export function evaluationEventId(kind: 'upload' | 'parsed', generation: string): string {
  return `ats-resume-${kind}-${generation}`;
}
