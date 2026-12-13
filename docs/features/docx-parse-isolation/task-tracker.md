# Word File Parse Isolation Task Tracker

## Current Status

Word files are read in an isolated, limited Worker by all three callers: the résumé parser, bulk import and knowledge upload. The résumé parser runs as `ats-parse-resume-v2`. The previous parser stays registered unchanged under `ats-parse-resume` so runs in flight at deploy can finish. One follow-up is open: delete that legacy function once it has no runs left.

## Tasks

### Done
- [x] Isolate `.docx` parsing in a `worker_threads` Worker (256 MiB heap, deadline, admission queue) for all three callers - 2026-12-13; `apps/web/src/lib/docx/`; tests in `tests/lib/`, revert checks, production-build memory measurement on the knowledge upload route (see `docs/apps/web/api/ai.md`)
- [x] New parser id `ats-parse-resume-v2`; previous code kept verbatim under the old id with a trigger nothing sends - 2026-12-13; `apps/web/src/lib/inngest/functions/parse-resume-legacy.ts`, `apps/web/src/app/api/inngest/route.ts`, `apps/web/src/lib/inngest/client.ts`; `tests/lib/parse-resume-deploy.test.ts` (SDK `serve()`)
- [x] Run-owned status writes (`ai_evaluation_run_id`, migration `20261213100000`, applied to local Supabase only) - 2026-12-13; `apps/web/src/lib/ats/evaluation.ts`, `apps/web/src/lib/inngest/functions/parse-resume.ts`; `tests/lib/ats-evaluation-enqueue.test.ts`, local-DB check of claim, release and takeover
- [x] One retry rule for stuck applications, shared by the evaluate route and the applications page; enqueue revert on a failed send - 2026-12-13; `apps/web/src/lib/ats/resume-parse-timing.ts`, `apps/web/src/app/api/applications/[id]/evaluate/route.ts`, `apps/web/src/app/(app)/(admin)/admin/jobs/applications/page.tsx`; `tests/api/applications-evaluate-enqueue.test.ts`, local-DB check of all states and 5 concurrent enqueues
- [x] Bulk import reads staged files one at a time - 2026-12-13; `apps/web/src/lib/storage/upload-staging.server.ts`, `apps/web/src/app/api/applications/bulk-import/route.ts`; `tests/api/applications-bulk-import-staged.test.ts`, `tests/lib/upload-staging.test.ts`

### Deferred
- [ ] Delete the legacy parser: `parse-resume-legacy.ts`, its registration in `apps/web/src/app/api/inngest/route.ts`, and the `ats/resume.upload.legacy` event in `apps/web/src/lib/inngest/client.ts` - kept so runs started before the deploy finish on their own code; resume when the Inngest dashboard shows no runs (running or waiting on a retry) for function `ats-parse-resume`, at the earliest 6 hours after the production deploy (worst-case legacy run is about 5.8 hours)
- [ ] Measure peak memory on bulk import and the résumé parser - only the knowledge upload route was measured; resume if function memory is changed or the Worker limits are raised
- [ ] Operating-system-enforced child process instead of a Worker - the heap limit does not bound memory V8 does not account for; resume if a Word file is found that bypasses the Worker limits

## Session History
- 2026-12-13: Replaced the deploy hand-off drain with standard function versioning (old code kept verbatim under the old id). Accepted residual: runs in flight at deploy finish with the old in-process Word parse. Added run-id fencing for parse status writes, a single retry rule (queued 30 min, parsing 15 min, old-parser parsing 6 h), enqueue revert on a failed send, and one-at-a-time staged reads in bulk import. Validation: typecheck, focused tests (87), revert checks for every guard, local-DB checks. Remaining risk: the legacy function must be deleted later.
