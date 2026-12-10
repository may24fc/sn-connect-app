# Bounded, resumable, idempotent cleanup job

A scheduled job that deletes data deletes only what it can identify with certainty, caps its work per run, bounds every I/O call, and resumes from a cursor only it can write.

## What it is

Cleanup jobs (sweeps, expiries, backfills) run unattended with privileged credentials, so their mistakes are silent and large. A safe job has six properties:

1. **Certain identification.** It deletes only objects it can prove are its own (exact key format, age), never "anything old".
2. **Idempotent.** Running it twice is safe; the second run finds nothing left to do.
3. **Capped.** Each run has limits on items, time, and per-user or per-tenant share, so one large tenant cannot consume the whole run.
4. **Bounded I/O.** Every awaited call has a timeout, and the sum fits inside the platform's maximum duration with room for the final audit write.
5. **Resumable.** A capped run saves a cursor, so the next run continues where it stopped, and no fixed set of early items can starve later ones.
6. **Trusted state.** The cursor lives where only the job's role can write it.

The job reports counts, not identifiers.

## Why it matters

Each property, when missing, produces a specific failure: deleting another feature's files from a shared bucket; capped runs that always restart at offset 0 and never reach later folders; a run killed by the platform mid-delete, leaving no record; a cursor a user can forge to steer a privileged job; one slow item pinning the cursor forever. Abandoned uploads often hold personal data, so "never cleaned up" is a privacy problem, not just a storage bill.

## When not to use it

Data with a database-level expiry feature, or volumes small enough that one unbounded query is simpler and cannot time out.

## How we apply it in this codebase

- `.github/agents/planner.md` (step 3) requires every scheduled or batch job's contract to state its resume cursor, bounded I/O inside `maxDuration`, and per-user cap; and requires steering state to be writable only by the service role. `audit_logs` accepts inserts from any signed-in user, so it is never read back as control state.
- Schedules are Vercel Cron entries in `apps/web/vercel.json`; routes live under `apps/web/src/app/api/cron/` and check `CRON_SECRET` before doing anything. Compare the secret in constant time, as `apps/web/src/lib/storage/uhp-staging-sweep.ts` does.
- Set `export const maxDuration` on the route and budget every awaited call against it.
- Make "now" an injectable option so the age rule is testable ([Pinned clocks and injected time](pinned-clocks-in-tests.md)), and test against the local stack under `tests/rls/`.
- Shared buckets: identify your own objects with a scope segment ([Staged upload with issued keys](staged-upload-with-issued-keys.md)) and an exact-match check.
- Ship the job in its own PR ([Split PRs by risk class](split-prs-by-risk-class.md)); scheduled jobs are a risk class.

## Seen in

- [UHP outreach contact import, pattern 8](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#8-bounded-resumable-idempotent-cleanup-job): the staging sweep deletes abandoned UHP screenshots; review found four Blockers (restart at offset 0, unbounded paging, a forgeable cursor, a pinned cursor) that became the planner checklist.

## References

- Vercel, cron jobs: https://vercel.com/docs/schedules/cron-jobs
- Vercel, securing cron jobs with `CRON_SECRET`: https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs
- Node.js, `crypto.timingSafeEqual`: https://nodejs.org/api/crypto.html#cryptotimingsafeequala-b
- Next.js, route segment config (`maxDuration`): https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config
