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
| `POST` | `/api/applications/[id]/evaluate` | admin | Persist interview/evaluation details |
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

The run has a 10 minute finish timeout (`timeouts.finish`, retries included). A run cancelled by it writes no final status, so a `parsing` status older than 15 minutes (the timeout plus a margin; `STALE_PARSING_AFTER_MS` in `apps/web/src/lib/ats/resume-parse-timing.ts`) has no run behind it. For such a row the evaluate route (`POST /api/applications/[id]/evaluate`) moves it back to `queued` with one conditional update (`status = parsing` and `updated_at` before the cutoff, so of two racing retries only one wins) and sends the upload again; the applications page shows "Run AI review" for it. A fresher `parsing` status still returns `409`.

#### Deploying over the old parser

The old function id `ats-parse-resume` had a different step graph (`claim-parse-work` → `download-file` → `extract-text` → `save-parsed-text` → `extract-contact-info` → `trigger-evaluation`, with `mark-parse-too-short` and `mark-parse-failed`). Inngest finds a run's code by function id and asks for its next step by the hash of the step id, so serving the new graph under the old id would leave a run that is retrying, say, `extract-text` asking for a step the code no longer reaches: the SDK (3.54.2) answers "step not found" as a retryable error until the run fails, and the row stays `parsing`.

So the old id stays registered as a drain (`parseResumeLegacyDrain`, `parse-resume-drain.ts`). It declares the old step ids in the old order, but no step does the old work: the first step of a run that has not run yet hands the résumé to `ats-parse-resume-v2` (releasing the run's `parsing` claim first) with an event id fixed per run, `ats-parse-resume-handoff-<runId>`, so a retried hand-off is deduplicated by Inngest. Steps store only `{ handedOff: true }`. A run that had already saved its text only sends the evaluation trigger, and failures still end in `mark-parse-too-short` or `mark-parse-failed`. Its trigger is `ats/resume.upload.legacy-drain`, an event nothing sends, so a new upload starts only the new function and no event runs both. This needs no manual step at deploy; remove the drain once Inngest shows no runs for the old id. `tests/lib/parse-resume-deploy.test.ts` drives both functions through the real SDK `serve()` handler with executor-shaped requests.

---

*Last updated: 2026-12-13*
