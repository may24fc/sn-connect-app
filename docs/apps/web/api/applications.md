# Applications API

> Audience: Developers

Management of job applications submitted through job postings. Supports listing with search/filter/pagination, viewing individual applications with associated job posting and requisition data, status updates, and a dedicated hire action that atomically updates requisition headcount.

**Related hooks:** `useApplications`, `useApplication`  
**Zod schemas:** `apps/web/src/lib/schemas/job.schema.ts` (`applicationFiltersSchema`, `updateApplicationStatusSchema`)  
**Database tables:** `job_applications`, `job_postings`, `job_requisitions`

---

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/applications` | admin | List job applications |
| `GET` | `/api/applications/[id]` | admin | Get application detail with job posting |
| `PATCH` | `/api/applications/[id]` | admin | Update application status |
| `DELETE` | `/api/applications/[id]` | admin | Soft-delete an application |
| `POST` | `/api/applications/[id]/evaluate` | admin | Queue the AI review (parses the résumé first if needed) |
| `POST` | `/api/applications/[id]/hire` | admin | Hire an approved application and update headcount atomically |
| `POST` | `/api/applications/bulk-import` | admin | Bulk import applications |

---

## GET /api/applications

List job applications with optional search, filter, and pagination.

### Authentication

Requires `admin` role.

### Query Parameters

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `search` | string | — | Search in applicant name and email |
| `status` | string | — | Filter by application status |
| `jobPostingId` | UUID | — | Filter by job posting |
| `page` | number | `1` | Page number (1-based) |
| `pageSize` | number | `10` | Items per page |

### Response

```json
{
  "data": [
    {
      "id": "uuid",
      "job_posting_id": "uuid",
      "full_name": "Juan Dela Cruz",
      "email": "juan@email.com",
      "status": "pending",
      "notes": null,
      "created_at": "2026-03-05T10:00:00Z",
      "job_postings": {
        "id": "uuid",
        "title": "Software Engineer",
        "job_requisition": {
          "id": "uuid",
          "total_headcount": 2,
          "filled_headcount": 1,
          "status": "open"
        }
      }
    }
  ],
  "pagination": {
    "page": 1,
    "pageSize": 10,
    "total": 15,
    "totalPages": 2
  }
}
```

---

## GET /api/applications/[id]

Get a single application with full job posting details.

### Authentication

Requires `admin` role.

### Response

```json
{
  "data": {
    "id": "uuid",
    "job_posting_id": "uuid",
    "full_name": "Juan Dela Cruz",
    "email": "juan@email.com",
    "status": "pending",
    "notes": null,
    "reviewed_by": null,
    "reviewed_at": null,
    "created_at": "2026-03-05T10:00:00Z",
    "job_postings": {
      "id": "uuid",
      "title": "Software Engineer",
      "department": "Engineering",
      "location": "Manila, PH",
      "employment_type": "regular",
      "job_requisition": {
        "id": "uuid",
        "total_headcount": 2,
        "filled_headcount": 1,
        "status": "open"
      }
    }
  }
}
```

Returns `404` if application not found or soft-deleted.

---

## PATCH /api/applications/[id]

Update the status of a job application. Validated with `updateApplicationStatusSchema`.

### Authentication

Requires `admin` role.

### Request Body

```json
{
  "status": "shortlisted",
  "notes": "Strong candidate, schedule interview"
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `status` | Yes | New status value |
| `notes` | No | Review notes |

The endpoint automatically sets `reviewed_by` (user ID) and `reviewed_at` (current timestamp).

> `status: "hired"` is not allowed through this generic status endpoint. Use the dedicated hire action so requisition headcount stays accurate.

### Response

Returns the updated application with job posting title.

---

## POST /api/applications/[id]/hire

Hire an approved application and atomically update the linked requisition.

### Authentication

Requires `admin` role.

### Behavior

1. Confirms the application exists and is already `approved`
2. Marks the application as `hired`
3. Increments `job_requisitions.filled_headcount`
4. Marks the requisition `filled` when capacity is reached
5. Closes the linked posting by setting `job_postings.is_active = false` when the final slot is filled

### Response

```json
{
  "data": {
    "applicationId": "uuid",
    "jobPostingId": "uuid",
    "requisitionId": "uuid",
    "applicationStatus": "hired",
    "filledHeadcount": 2,
    "totalHeadcount": 2,
    "requisitionStatus": "filled",
    "postingIsActive": false,
    "autoClosed": true
  }
}
```

---

## POST /api/applications/bulk-import

Imports up to 50 résumés (PDF, `.docx` or `.doc`, 10 MB each) for one job posting as `multipart/form-data` (`job_posting_id`, repeated `files`). Each file is stored, an application row is created (status `pending`, AI evaluation `queued`) and `ats/resume.upload` is sent for parsing. Rate limited (`bulk imports`).

Files are usually sent as upload-staging references (the browser uploads them to the `upload-staging` bucket first, because Vercel caps a request body at 4.5 MB). The route checks every reference before reading any file (`openStagedFormData`, `apps/web/src/lib/storage/upload-staging.server.ts`), then reads them one at a time: download a file, remove its staged object, read and store it, then move to the next. At most one staged file's bytes are held at once. A staged file over 10 MB gets its own error in `errors` instead of failing the whole import. Staged objects that were never read, for example because the request was refused, are removed before the response.

### Requirements

The caller needs ATS access (`hasAtsAccess`: an admin role or an ATS access grant).

### Reading Word files

The route reads each résumé only to prefill the applicant's name and email. A Word file is never parsed in the request's own thread: it goes through `extractDocxText` (`apps/web/src/lib/docx/extract-docx-text.server.ts`), which checks the package and runs mammoth in a `worker_threads` Worker with a 256 MiB old-generation heap limit and a deadline, behind a per-process admission queue (see [AI: reading a .docx](./ai.md#reading-a-docx)). Here each file gets at most 8 s, and all Word reads share a 60 s budget measured on the monotonic clock as elapsed time from the start of the import loop: PDF parsing, storage uploads, row inserts and event sends spend that budget too. Once it is spent, the remaining Word files are not read. A file that is not read, cannot be read (`unreadable`, including a legacy `.doc`) or meets a busy server (`unavailable`) is still imported, with a name taken from the file name and a `@placeholder.local` email. The résumé parser replaces those only if it later reads the file successfully; otherwise the placeholders stay.

The name and email are taken from the first 200,000 characters of the text (`extractApplicantContactInfoFromResumeText`, `apps/web/src/lib/ats/resume-contact.ts`) by a single linear pass: an email candidate's local part is at most 64 characters and its domain at most 255. A backtracking regular expression is not used, because on long runs without a match it costs quadratic time on the server thread.

### Résumé parsing (`ats/resume.upload`)

The Inngest function `ats-parse-resume-v2` (`apps/web/src/lib/inngest/functions/parse-resume.ts`) handles résumés from this route and from the anonymous public application form on the website, which only stores the file and sends the event. Download, text extraction, saving the text and the contact-detail update run in one durable step (`parse-resume-file`), so neither the file nor its text crosses a step boundary: the step's stored output is its status and character counts only. A Word résumé is read through the same Worker with a 20 s deadline, and the downloaded bytes are moved to the Worker rather than copied.

- `unreadable` (bad package, parse error, over the heap limit, past the deadline while running): the run ends without retrying the read, because the same file would fail again, and the AI evaluation status is set to `failed` in its own durable step (`mark-parse-rejected`), so a failed status write is retried without reading the file again. Text shorter than 20 characters ends the same way.
- `unavailable` (queue full, too little time left to start, Worker could not start or died for a reason other than the file): the step fails with `resume_extraction_unavailable` and Inngest retries it (up to the function's 3 retries); if every retry fails, the status is set to `failed`.

Operational failures are raised with fixed codes only (`resume_claim_failed`, `resume_download_failed`, `resume_unsupported_type`, `resume_extraction_unavailable`, `resume_save_failed`, `resume_status_write_failed`, `resume_parse_failed`), so Inngest's run history and tracing never hold a driver message, file name or résumé text. A step that used up its retries reaches the function as Inngest's own `StepError`, which is rethrown unchanged after `mark-parse-failed`: Inngest only ends the run when it gets that exact error back, and would otherwise retry the whole function.

The run has a 10 minute finish timeout (`timeouts.finish`, retries included). A run cancelled by that timeout writes no final status.

#### Run ownership

When a run claims a row (`claimResumeParse`), it sets `ai_evaluation_status = parsing` and writes its own Inngest run id to `ai_evaluation_run_id` (migration `20261213100000`). Every later status write from the run (`releaseResumeParse`: saving the text, `mark-parse-rejected`, `mark-parse-failed`) applies only while the row is still `parsing` with that run id. Each of those writes also clears the id. If the row was retried and claimed by a newer run in the meantime, the old run's write matches no row and changes nothing. A save that matches no row ends the run as `ignored`, without sending the evaluation event. The id is set only while a run holds the claim; queueing a row also clears it.

#### Retrying a stuck application

`POST /api/applications/[id]/evaluate` queues an application with one conditional update. That update succeeds only if the row is in one of these states, so it never takes a row from a run that may still be live (`evaluationRetryConditions`, `apps/web/src/lib/ats/resume-parse-timing.ts`):

| Status | Retryable when |
| --- | --- |
| `idle`, `completed`, `failed` | Always |
| `queued` | Unchanged for 30 minutes (a send that failed or was lost) |
| `parsing` with a run id (current parser) | Unchanged for 15 minutes: the 10 minute finish timeout plus a margin |
| `parsing` without a run id (old parser, see below) | Unchanged for 6 hours |

A fresher `queued` or `parsing` status, or `evaluating`, returns `409`. Of two concurrent retries, only one update matches the row, so only one event is sent. The update returns the row's new `updated_at`, and the event id is `ats-evaluate-<id>-<updated_at>`, so a resend of the same enqueue is deduplicated by Inngest while a later retry is not. A row with saved text is sent `ats/resume.parsed`; otherwise it is sent `ats/resume.upload` with its file. If the send fails, the route puts the row back to `failed`, but only if it is still the `queued` row with that `updated_at`, and returns `502` ("Try again"). If that write also fails, or the send succeeded and only its acknowledgement was lost, the row stays `queued` and becomes retryable after 30 minutes. A row whose run was cancelled after saving the text, before the evaluation event was sent, is `queued` with saved text, and the same rule applies to it. The applications page uses the same function (`canRequestEvaluation`) to show "Run AI review" and the Retry AI Evaluation button.

The 6 hour cutoff for old-parser rows is longer than any old run can live. The old function has 3 retries (4 attempts) per step and no finish timeout. Inngest's default backoff waits at most 15 s, 30 s and 1 min between attempts, plus up to 30 s of jitter each time (under 5 minutes per step). An attempt can last at most 800 s, Vercel's longest function duration (`/api/inngest` sets none, so the default is 300 s). Worst case across its 6 sequential steps: 6 × (4 × 800 s + 5 min) ≈ 5.8 hours.

#### Deploying over the old parser

The old function id `ats-parse-resume` had a different step graph (`claim-parse-work` → `download-file` → `extract-text` → `save-parsed-text` → `extract-contact-info` → `trigger-evaluation`, with `mark-parse-too-short` and `mark-parse-failed`). Inngest finds a run's code by function id and asks for its next step by the hash of the step id. If the new graph were served under the old id, a run retrying, for example, `extract-text` would ask for a step the code no longer reaches. The SDK (3.54.2) answers "step not found" as a retryable error until the run fails, and the row stays `parsing`.

So the new parser has a new id, and the previous code stays registered unchanged under the old id (`parseResumeLegacy`, `apps/web/src/lib/inngest/functions/parse-resume-legacy.ts`). It is a copy of the previous `parse-resume.ts` with the same id, steps, retries and throttle. Only its trigger changed: `ats/resume.upload.legacy`, an event nothing sends. Runs that were in flight at deploy finish on the code they started with, and a new upload starts only `ats-parse-resume-v2`. No manual step is needed at deploy. `tests/lib/parse-resume-deploy.test.ts` drives both functions through the real SDK `serve()` handler with executor-shaped requests.

**Accepted residual:** runs in flight at deploy finish with the old in-process Word parse, not the isolated Worker. Only runs already started before the deploy are affected.

**Follow-up:** delete `parse-resume-legacy.ts`, its registration in `apps/web/src/app/api/inngest/route.ts` and the `ats/resume.upload.legacy` event in `apps/web/src/lib/inngest/client.ts` once Inngest shows no runs for `ats-parse-resume`. After that, old-parser rows (status `parsing` without a run id) exist only if a run died, and they are retryable after 6 hours.

---

*Last updated: 2026-12-13*
