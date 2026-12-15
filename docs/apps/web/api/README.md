# API Reference — Index

> Audience: Developers

All API routes live under `apps/web/src/app/api/`. Every endpoint requires authentication via Supabase session cookie unless noted otherwise. Row Level Security (RLS) is the final gatekeeper — application-level checks are secondary.

**Total: 359 HTTP method handlers across 45 domains (route audit: 2026-07-20).**

---

## Quick Reference

| Domain | Endpoints | Base Path | Doc |
|--------|-----------|-----------|-----|
| [Auth](#auth) | 3 | `/api/auth/` | [auth.md](auth.md) |
| [Employees](#employees) | 5 | `/api/employees/` | [employees.md](employees.md) |
| [Documents](#documents) | 4 | `/api/documents/` | [documents.md](documents.md) |
| [Departments](#departments) | 2 | `/api/departments/` | [departments.md](departments.md) |
| [Onboarding](#onboarding) | 21 | `/api/onboarding/` | [onboarding.md](onboarding.md) |
| [Users](#users) | 9 | `/api/users/` | [users.md](users.md) |
| [Tasks](#tasks) | 12 | `/api/tasks/` | [tasks.md](tasks.md) |
| [Reports](#reports) | 7 | `/api/reports/` | [reports.md](reports.md) |
| [Invoices](#invoices) | 6 | `/api/invoices/` | [invoices.md](invoices.md) |
| [Announcements](#announcements) | 22 | `/api/announcements/` | [announcements.md](announcements.md) |
| [Resources](#resources) | 27 | `/api/resources/` | [resources.md](resources.md) |
| [Collections](#collections) | 8 | `/api/collections/` | [collections.md](collections.md) |
| [Performance](#performance) | 20 | `/api/performance/` | [performance.md](performance.md) |
| [Probation](#probation) | 3 | `/api/probation/` | [probation.md](probation.md) |
| [Internships](#internships) | 11 | `/api/internships/` | [internships.md](internships.md) |
| [Standups](#standups) | 6 | `/api/standups/` | [standups.md](standups.md) |
| [AI](#ai) | 15 | `/api/ai/` | [ai.md](ai.md) |
| [Notifications](#notifications) | 4 | `/api/notifications/` | [notifications.md](notifications.md) |
| [Dashboard](#dashboard) | 3 | `/api/dashboard/` | [dashboard.md](dashboard.md) |
| [Directory](#directory) | 3 | `/api/directory/` | [directory.md](directory.md) |
| [Jobs](#jobs) | 7 | `/api/jobs/` | [jobs.md](jobs.md) |
| [Applications](#applications) | 7 | `/api/applications/` | [applications.md](applications.md) |
| [ATS Access](#ats-access) | 4 | `/api/ats/` | [ats.md](ats.md) |
| [Profile](#profile) | 3 | `/api/profile/` | [profile.md](profile.md) |
| [Profile Change Requests](#profile-change-requests) | 3 | `/api/profile-change-requests/` | [profile-change-requests.md](profile-change-requests.md) |
| [Banks](#banks) | 1 | `/api/banks/` | [banks.md](banks.md) |
| [Tickets](#tickets) | 8 | `/api/tickets/` | [tickets.md](tickets.md) |
| [Ticket Handlers](#ticket-handlers) | 4 | `/api/ticket-handlers/` | [tickets.md](tickets.md) |
| [Calendar](#calendar) | 1 | `/api/calendar/` | [calendar.md](calendar.md) |
| [Audit Logs](#audit-logs) | 1 | `/api/audit-logs/` | — |
| [Milestones](#milestones) | 1 | `/api/milestones/` | — |
| [Checklist Templates](#checklist-templates) | 2 | `/api/checklist-templates/` | — |
| [Offboarding](#offboarding) | 5 | `/api/offboarding/` | — |
| [Admin](#admin) | 2 | `/api/admin/` | — |
| [Webhooks](#webhooks) | 2 | `/api/webhooks/` | — |
| [Cron](#cron) | 4 | `/api/cron/` | — |
| [Health](#health) | 1 | `/api/health` | — |
| [Inngest](#inngest) | 1 | `/api/inngest` | — |

---

## Auth

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/auth/callback` | None | OAuth PKCE code exchange and redirect |
| `POST` | `/api/auth/signout` | Session | Signs out the current user |
| `POST` | `/api/auth/forgot-password` | None | Send password reset email via custom SMTP |

→ [Full reference](auth.md)

---

## Employees

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/employees` | Any authenticated | List employees with search, filters, pagination |
| `POST` | `/api/employees` | admin, super_admin | Create a new employee record |
| `GET` | `/api/employees/[id]` | Any (RLS) | Get employee details with user and manager info |
| `PATCH` | `/api/employees/[id]` | Any (RLS) | Update employee fields |
| `DELETE` | `/api/employees/[id]` | super_admin | Soft-delete an employee record |

→ [Full reference](employees.md)

---

## Documents

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/documents` | Any (RLS) | List documents with type/confidential filters |
| `POST` | `/api/documents` | Any authenticated | Create document metadata record |
| `POST` | `/api/documents/upload` | Any (RLS) | Upload file to storage + create DB record |
| `GET` | `/api/documents/[id]/download` | Any (RLS) | Generate 60-second signed download URL |

→ [Full reference](documents.md)

---

## Departments

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/departments` | Any authenticated | List departments with search and pagination |
| `POST` | `/api/departments` | admin, super_admin | Create a new department |

→ [Full reference](departments.md)

---

## Onboarding

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/onboarding` | Any authenticated | Fetch onboarding checklists |
| `POST` | `/api/onboarding` | admin, super_admin | Create checklist with tasks |
| `GET` | `/api/onboarding/profile` | Any authenticated | Get current user's onboarding profile |
| `POST` | `/api/onboarding/profile` | Any authenticated | Create onboarding profile (idempotent) |
| `PATCH` | `/api/onboarding/profile/step` | Any authenticated | Update wizard step data (personal/payment) |
| `POST` | `/api/onboarding/profile/complete` | Any authenticated | Mark onboarding complete → awaiting_approval |
| `GET` | `/api/onboarding/documents` | Any authenticated | List user's onboarding documents |
| `POST` | `/api/onboarding/documents` | Any authenticated | Upload onboarding document |
| `DELETE` | `/api/onboarding/documents/[id]` | Owner or admin | Soft-delete onboarding document |
| `GET` | `/api/onboarding/documents/[id]/preview` | Owner or admin | 10-minute signed preview URL |
| `GET` | `/api/onboarding/profiles` | admin, super_admin | List all onboarding profiles (admin) |
| `GET` | `/api/onboarding/profiles/[id]` | admin, super_admin | Get onboarding profile detail (admin) |
| `DELETE` | `/api/onboarding/profiles/[id]` | admin, super_admin | Soft-delete onboarding profile |
| `GET` | `/api/onboarding/profiles/[id]/documents` | admin, super_admin | List profile's documents (admin) |
| `GET` | `/api/onboarding/profile/admin-status` | admin, super_admin | Get aggregate onboarding status metrics |
| `POST` | `/api/onboarding/profile/admin-complete` | admin, super_admin | Mark onboarding complete on behalf of a user |
| `GET` | `/api/onboarding/[id]/tasks` | Owner or admin | List checklist tasks |
| `POST` | `/api/onboarding/[id]/tasks` | admin, super_admin | Create checklist task |
| `PUT` | `/api/onboarding/[id]/tasks` | Owner or admin | Update checklist task fields |
| `PATCH` | `/api/onboarding/[id]/tasks` | Owner or admin | Toggle task completion |
| `DELETE` | `/api/onboarding/[id]/tasks` | admin, super_admin | Delete checklist task |

→ [Full reference](onboarding.md)

---

## Users

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/users/invite` | admin, super_admin | Invite user with email, role, temp password |
| `POST` | `/api/users/approve-onboarding` | admin, super_admin | Approve or reject onboarding |
| `POST` | `/api/users/assign-employee` | admin, super_admin | Assign probation details to employee |
| `POST` | `/api/users/assign-associate` | admin, super_admin | Assign associate details + create record |
| `POST` | `/api/users/assign-intern` | admin, super_admin | Legacy alias for assign-associate |
| `GET` | `/api/users/[id]/kpi-entries` | admin, super_admin | List KPI entries for user |
| `POST` | `/api/users/[id]/kpi-entries` | admin, super_admin | Create KPI entry for user |
| `GET` | `/api/users/[id]/metadata` | Any authenticated | Get user role metadata |
| `PUT` | `/api/users/[id]/metadata` | admin, super_admin | Update user role metadata |
| `DELETE` | `/api/users/[id]/metadata` | admin, super_admin | Delete user role metadata |

→ [Full reference](users.md)

---

## Tasks

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/tasks` | Any authenticated | List tasks with filters and pagination |
| `POST` | `/api/tasks` | super_admin | Create and assign a task |
| `GET` | `/api/tasks/[id]` | Any authenticated | Get task detail with names |
| `PATCH` | `/api/tasks/[id]` | Any (reassign: super_admin) | Update task fields |
| `DELETE` | `/api/tasks/[id]` | Any authenticated | Soft-delete a task |
| `GET` | `/api/tasks/assignees` | super_admin | List eligible assignees |
| `GET` | `/api/tasks/[id]/comments` | Any authenticated | List task comments |
| `POST` | `/api/tasks/[id]/comments` | Any authenticated | Create a comment on a task |
| `GET` | `/api/tasks/[id]/proofs` | Any authenticated | List proof submissions for a task |
| `POST` | `/api/tasks/[id]/proofs` | Any authenticated | Submit proof of task completion |
| `GET` | `/api/tasks/[id]/proofs/[proofId]` | Any authenticated | Get proof detail |
| `DELETE` | `/api/tasks/[id]/proofs/[proofId]` | super_admin | Delete a proof submission |

→ [Full reference](tasks.md)

---

## Reports

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/reports` | Any (scoped) | List reports; non-admins see own only |
| `POST` | `/api/reports` | Any authenticated | Create report with metrics |
| `GET` | `/api/reports/[id]` | Any (RLS) | Get report detail with metrics |
| `PATCH` | `/api/reports/[id]` | Any (RLS) | Update report and replace metrics |
| `DELETE` | `/api/reports/[id]` | Any (RLS) | Soft-delete a report |
| `POST` | `/api/reports/[id]/submit` | Any authenticated | Submit report for review |
| `POST` | `/api/reports/[id]/approve` | admin, super_admin | Approve or reject a report |

→ [Full reference](reports.md)

---

## Invoices

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/invoices` | Any (scoped) | List invoices; non-admins see own only |
| `POST` | `/api/invoices` | Any authenticated | Create invoice with line items |
| `GET` | `/api/invoices/[id]` | Any (RLS) | Get invoice detail with line items |
| `PATCH` | `/api/invoices/[id]` | Any (RLS) | Update invoice and replace line items |
| `POST` | `/api/invoices/[id]/submit` | Any authenticated | Submit invoice for approval |
| `POST` | `/api/invoices/[id]/approve` | admin, super_admin | Approve or reject an invoice |

→ [Full reference](invoices.md)

---

## Announcements

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/announcements` | admin, super_admin | List all announcements (admin view) |
| `POST` | `/api/announcements` | admin, super_admin | Create an announcement |
| `GET` | `/api/announcements/feed` | Any authenticated | Published announcement feed with read status |
| `GET` | `/api/announcements/[id]` | admin, super_admin | Get announcement detail (admin) |
| `PATCH` | `/api/announcements/[id]` | admin, super_admin | Update announcement fields |
| `DELETE` | `/api/announcements/[id]` | admin, super_admin | Soft-delete an announcement |
| `POST` | `/api/announcements/[id]/publish` | admin, super_admin | Publish an announcement |
| `POST` | `/api/announcements/[id]/read` | Any authenticated | Mark announcement as read |
| `POST` | `/api/announcements/[id]/pin` | admin, super_admin | Pin an announcement |
| `DELETE` | `/api/announcements/[id]/pin` | admin, super_admin | Unpin an announcement |
| `POST` | `/api/announcements/[id]/archive` | admin, super_admin | Archive an announcement |
| `POST` | `/api/announcements/[id]/restore` | admin, super_admin | Restore an archived announcement |
| `POST` | `/api/announcements/[id]/star` | Any authenticated | Star/unstar (favourite) an announcement |
| `GET` | `/api/announcements/starred` | Any authenticated | List user's starred announcements |
| `GET` | `/api/announcements/[id]/analytics` | admin, super_admin | Read analytics (count, readers, time series) |
| `POST` | `/api/announcements/[id]/remind` | admin, super_admin | Send reminder notification to unread users |
| `GET` | `/api/announcements/[id]/comments` | Any authenticated | List announcement comments |
| `POST` | `/api/announcements/[id]/comments` | Any authenticated | Comment on an announcement |
| `GET` | `/api/announcements/[id]/attachments` | Any authenticated | List announcement attachments |
| `POST` | `/api/announcements/[id]/attachments` | admin, super_admin | Upload attachment |
| `DELETE` | `/api/announcements/[id]/attachments/[attachmentId]` | admin, super_admin | Delete attachment |

→ [Full reference](announcements.md)

---

## Resources

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/resources` | admin, super_admin | List all resources (admin, includes drafts) |
| `POST` | `/api/resources` | admin, super_admin | Create a resource (defaults to draft) |
| `GET` | `/api/resources/feed` | Any authenticated | Published resource feed |
| `GET` | `/api/resources/search` | Any authenticated | Full-text search published resources |
| `GET` | `/api/resources/featured` | Any authenticated | Up to 10 featured resources |
| `GET` | `/api/resources/recent` | Any authenticated | User's recently viewed resources |
| `GET` | `/api/resources/bookmarks` | Any authenticated | User's bookmarked resources |
| `POST` | `/api/resources/upload` | admin, super_admin | Upload resource file (up to 100MB) |
| `POST` | `/api/resources/bulk-upload` | admin, super_admin | Bulk upload with shared metadata |
| `GET` | `/api/resources/categories` | Any authenticated | List resource categories (tree) |
| `POST` | `/api/resources/categories` | admin, super_admin | Create a resource category |
| `PATCH` | `/api/resources/categories` | admin, super_admin | Update a resource category |
| `DELETE` | `/api/resources/categories` | admin, super_admin | Delete a resource category |
| `GET` | `/api/resources/[id]` | Any authenticated | Get resource detail |
| `PATCH` | `/api/resources/[id]` | admin, super_admin | Update resource fields |
| `DELETE` | `/api/resources/[id]` | admin, super_admin | Soft-delete a resource |
| `POST` | `/api/resources/[id]/publish` | admin, super_admin | Publish a resource |
| `POST` | `/api/resources/[id]/archive` | admin, super_admin | Archive a resource |
| `POST` | `/api/resources/[id]/featured` | admin, super_admin | Mark as featured |
| `DELETE` | `/api/resources/[id]/featured` | admin, super_admin | Remove featured status |
| `POST` | `/api/resources/[id]/bookmark` | Any authenticated | Bookmark a resource |
| `DELETE` | `/api/resources/[id]/bookmark` | Any authenticated | Remove bookmark |
| `POST` | `/api/resources/[id]/view` | Any authenticated | Track resource view |
| `GET` | `/api/resources/[id]/analytics` | admin, super_admin | View analytics (counts, time series) |
| `GET` | `/api/resources/[id]/download` | Any authenticated | 15-minute signed download URL |
| `GET` | `/api/resources/[id]/stream` | Any authenticated | Stream resource file content |
| `POST` | `/api/resources/[id]/restore` | admin, super_admin | Restore an archived resource |

→ [Full reference](resources.md)

---

## Collections

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/collections` | Any authenticated | List collections with pagination |
| `POST` | `/api/collections` | admin, super_admin | Create a collection |
| `GET` | `/api/collections/[id]` | Any authenticated | Get collection detail |
| `PATCH` | `/api/collections/[id]` | admin, super_admin | Update collection fields |
| `DELETE` | `/api/collections/[id]` | admin, super_admin | Soft-delete a collection |
| `GET` | `/api/collections/[id]/resources` | Any authenticated | List resources in collection (ordered) |
| `POST` | `/api/collections/[id]/resources` | admin, super_admin | Add resource to collection |
| `DELETE` | `/api/collections/[id]/resources` | admin, super_admin | Remove resource from collection |

→ [Full reference](collections.md)

---

## Performance

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/performance/cycles` | Any authenticated | List review cycles |
| `POST` | `/api/performance/cycles` | admin, super_admin | Create a review cycle |
| `PATCH` | `/api/performance/cycles` | admin, super_admin | Update a review cycle |
| `DELETE` | `/api/performance/cycles` | admin, super_admin | Delete a review cycle |
| `GET` | `/api/performance/kpis` | Any (scoped) | List KPIs; non-admins see own only |
| `POST` | `/api/performance/kpis` | Any authenticated | Create a KPI |
| `PATCH` | `/api/performance/kpis` | Any authenticated | Update KPI value/status |
| `GET` | `/api/performance/okrs` | Any (scoped) | List OKRs; non-admins see own only |
| `POST` | `/api/performance/okrs` | Any authenticated | Create an OKR |
| `PATCH` | `/api/performance/okrs` | Any authenticated | Update OKR progress/status |
| `GET` | `/api/performance/okr-targets` | Any (scoped) | List OKR targets |
| `POST` | `/api/performance/okr-targets` | Any authenticated | Create an OKR target |
| `PATCH` | `/api/performance/okr-targets` | Any authenticated | Update OKR target progress |
| `DELETE` | `/api/performance/okr-targets` | Any authenticated | Delete an OKR target |
| `GET` | `/api/performance/reviews` | Any (scoped) | List performance reviews |
| `POST` | `/api/performance/reviews` | Any authenticated | Create a performance review |
| `PATCH` | `/api/performance/reviews` | Any authenticated | Update review ratings/status |
| `GET` | `/api/performance/individual/[employeeId]` | Any (scoped) | Get individual performance summary |
| `GET` | `/api/performance/team` | admin, super_admin | Get team performance overview |
| `GET` | `/api/performance/kpis/[id]/evidence` | Any (scoped) | List evidence attachments for a KPI |
| `POST` | `/api/performance/kpis/[id]/evidence` | Any authenticated | Upload evidence for a KPI entry |

→ [Full reference](performance.md)

---

## Probation

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/probation` | admin, super_admin | List probation employees with details |
| `POST` | `/api/probation` | admin, super_admin | Extend or complete probation |
| `GET` | `/api/probation/me` | Any authenticated | Get own probation status |

→ [Full reference](probation.md)

---

## Internships

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/internships` | Any (scoped) | List internships with filters |
| `POST` | `/api/internships` | admin, super_admin | Create an internship record |
| `POST` | `/api/internships/initialize` | associate | Disabled for self-service (returns 403, admin-managed assignment flow) |
| `GET` | `/api/internships/[id]` | Owner, supervisor, admin | Get internship detail with logs |
| `PATCH` | `/api/internships/[id]` | Admin or supervisor | Update internship fields |
| `DELETE` | `/api/internships/[id]` | admin, super_admin | Soft-delete an internship record |
| `PATCH` | `/api/internships/[id]/extend` | admin, super_admin | Extend internship end date |
| `GET` | `/api/internships/[id]/logs` | Owner, supervisor, admin | List daily logs |
| `POST` | `/api/internships/[id]/logs` | Associate (self) or admin | Create daily log entry |
| `PATCH` | `/api/internships/[id]/logs` | Admin or supervisor | Approve/review daily log |
| `POST` | `/api/internships/[id]/actions` | admin, super_admin | End internship or hire associate as employee |

→ [Full reference](internships.md)

---

## Standups

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/standups` | Any authenticated | List standup recordings |
| `POST` | `/api/standups` | admin, super_admin | Create standup record + trigger transcription |
| `POST` | `/api/standups/upload` | admin, super_admin | Upload recording file (up to 500MB) |
| `GET` | `/api/standups/[id]` | Any authenticated | Get standup detail with topics |
| `PATCH` | `/api/standups/[id]` | admin, super_admin | Update standup fields |
| `DELETE` | `/api/standups/[id]` | admin, super_admin | Soft-delete standup recording |

→ [Full reference](standups.md)

---

## AI

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/ai/sources` | admin, super_admin | List knowledge sources (admin) |
| `POST` | `/api/ai/sources` | admin, super_admin | Create knowledge source + audit log |
| `GET` | `/api/ai/sources/[id]` | admin, super_admin | Get source with embedding count |
| `PATCH` | `/api/ai/sources/[id]` | admin, super_admin | Update source, clear stale embeddings |
| `DELETE` | `/api/ai/sources/[id]` | admin, super_admin | Soft-delete source + cleanup embeddings |
| `POST` | `/api/ai/sources/upload` | admin, super_admin | Upload knowledge file (PDF/DOCX/TXT/MD, 10MB; legacy `.doc` is rejected) |
| `GET` | `/api/ai/sources/[id]/versions` | admin, super_admin | List source version history |
| `POST` | `/api/ai/sources/[id]/versions` | admin, super_admin | Restore a specific source version |
| `POST` | `/api/ai/unified-chat` | AI chat roles | Unified assistant (streamed events; replaced `/api/ai/chat` and `/api/bsb/chat` in PR6) |
| `GET` | `/api/ai/unified-chat/conversations/unified/[id]` | Owner | Reload a unified thread in one request (`limit` up to 500; `before` pages older turns); returns `reflectionPeriod`; v2 answers are read through `read_unified_turn_answers_v2` |
| `DELETE` | `/api/ai/unified-chat/conversations/unified/[id]` | Owner | Close the thread (`close_unified_thread`), soft-delete every reflection conversation it referenced, then the thread |
| `GET` | `/api/ai/suggestions` | Any authenticated | Get AI-generated suggestions for the chatbot |
| `POST` | `/api/ai/suggestions/click` | Any authenticated | Track a suggestion click |
| `GET` | `/api/ai/conversations` | Any authenticated | List user's saved AI conversations |
| `POST` | `/api/ai/conversations` | Any authenticated | Create a new AI conversation |
| `PATCH` | `/api/ai/conversations/[id]` | Any authenticated | Update conversation title |
| `DELETE` | `/api/ai/conversations/[id]` | Any authenticated | Delete a saved conversation |
| `GET` | `/api/ai/conversations/[id]/messages` | Any authenticated | Get messages for a conversation |

→ [Full reference](ai.md)

---

## Dashboard

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/dashboard/stats` | Any authenticated | Role-aware dashboard statistics |
| `GET` | `/api/dashboard/super-admin-stats` | super_admin | Super-admin aggregate stats |
| `GET` | `/api/dashboard/pending` | admin, super_admin | Pending approvals count |

→ [Full reference](dashboard.md)

---

## Directory

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/directory` | admin, super_admin | List employees for directory |
| `GET` | `/api/directory/export` | admin, super_admin | CSV export of directory |
| `GET` | `/api/directory/[userId]` | admin, super_admin | Get employee detail by user ID |

→ [Full reference](directory.md)

---

## Jobs

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/jobs` | Any authenticated | List job postings |
| `POST` | `/api/jobs` | admin, super_admin | Create a job posting |
| `GET` | `/api/jobs/[id]` | Any authenticated | Get job detail |
| `PATCH` | `/api/jobs/[id]` | admin, super_admin | Update a job posting |
| `DELETE` | `/api/jobs/[id]` | admin, super_admin | Archive a job posting |
| `GET` | `/api/jobs/archived` | admin, super_admin | List archived job postings |
| `POST` | `/api/jobs/[id]/restore` | admin, super_admin | Restore an archived job posting |

→ [Full reference](jobs.md)

---

## Applications

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/applications` | admin, super_admin | List job applications |
| `GET` | `/api/applications/[id]` | admin, super_admin | Get application detail |
| `PATCH` | `/api/applications/[id]` | admin, super_admin | Update application status |
| `POST` | `/api/applications/[id]/hire` | admin, super_admin | Convert applicant to employee (hire action) |

→ [Full reference](applications.md)

---

## Profile

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/profile/avatar` | Any authenticated | Upload profile avatar |
| `DELETE` | `/api/profile/avatar` | Any authenticated | Remove profile avatar |
| `PATCH` | `/api/profile/info` | Any authenticated | Update own profile information |

→ [Full reference](profile.md)

---

## Profile Change Requests

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/profile-change-requests` | Any (scoped) | List profile change requests |
| `POST` | `/api/profile-change-requests` | Any authenticated | Submit profile change request |
| `PATCH` | `/api/profile-change-requests/[id]` | admin, super_admin | Approve or reject request |

→ [Full reference](profile-change-requests.md)

---

## Banks

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/banks` | Any authenticated | List available banks |

→ [Full reference](banks.md)

---

## Audit Logs

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/audit-logs` | admin, super_admin | List scoped activity feed entries for admin or super-admin surfaces |

Query parameters:

| Param | Type | Description |
|-------|------|-------------|
| `limit` | number | Number of entries to return. Defaults to `10`, max `50`. |
| `scope` | `admin` \| `super_admin` | Role-scoped feed. `admin` shows admin-actor activity only. `super_admin` shows super-admin activity plus system entries. |
| `own` | boolean | If `true`, narrows the feed to the current user's own activity only. |

---

## Milestones

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/milestones` | admin, super_admin | List upcoming employee milestones (birthdays, anniversaries) |

---

## Webhooks

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/webhooks/wise` | HMAC signature | Wise payment gateway webhook receiver |
| `POST` | `/api/webhooks/drive` | `x-goog-channel-token` = `GOOGLE_DRIVE_WEBHOOK_TOKEN` (`403` otherwise) | Google Drive push notifications. Checks the Doc's stored, unexpired channel (`drive_watch_channels`) and a newer `x-goog-message-number`, queues a sync for content changes, then advances the message number. A failed queue returns `503` so Google redelivers; every other authenticated outcome returns the same `200 {"ok":true}` |

> Webhook endpoints validate request authenticity via HMAC signature / service key — not user sessions.

---

## Tickets

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/tickets` | Any authenticated | List tickets with filters and pagination |
| `POST` | `/api/tickets` | Any authenticated | Create a new support ticket |
| `GET` | `/api/tickets/[id]` | Any (RLS) | Get ticket detail with comments |
| `PATCH` | `/api/tickets/[id]` | Any (RLS) | Update ticket fields (status, priority, assignment) |
| `GET` | `/api/tickets/assignees` | admin, super_admin | List eligible ticket assignees |

---

## Ticket Handlers

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/ticket-handlers` | admin, super_admin | List all ticket handlers |
| `POST` | `/api/ticket-handlers` | admin, super_admin | Add a user as a ticket handler |
| `DELETE` | `/api/ticket-handlers` | admin, super_admin | Remove a ticket handler |
| `GET` | `/api/ticket-handlers/me` | Any authenticated | Check if current user is a ticket handler |

---

## Checklist Templates

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/checklist-templates` | admin, super_admin | List onboarding/offboarding checklist templates |
| `PUT` | `/api/checklist-templates` | admin, super_admin | Create or update a checklist template |

---

## Admin

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/admin/banking-info-status` | admin, super_admin | Get banking info completion status across employees |
| `POST` | `/api/admin/backfill-wise-recipients` | super_admin | Backfill Wise recipient IDs for existing employees |

---

## Offboarding

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/offboarding` | admin, super_admin | List offboarding records |
| `PATCH` | `/api/offboarding/[id]/tasks` | admin, super_admin | Update offboarding task status |
| `POST` | `/api/offboarding/[id]/tasks` | admin, super_admin | Create offboarding task |
| `PUT` | `/api/offboarding/[id]/tasks` | admin, super_admin | Replace offboarding tasks |
| `DELETE` | `/api/offboarding/[id]/tasks` | admin, super_admin | Delete offboarding task |

---

## Calendar

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/calendar/events` | Any authenticated | List calendar events |

> **Note:** Calendar page was removed but the API route is still available for programmatic use.

---

## Cron

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/cron/probation-check` | Service / admin | Run scheduled probation status check |
| `GET` | `/api/cron/drive-watch-renew` | `Authorization: Bearer $CRON_SECRET` | Daily (01:00 UTC): renews every `GOOGLE_DRIVE_WATCH_FILE_IDS` push channel at the 24 h maximum under a per-file lease, stores the new channel, then stops the old one (failed stops are retried next run). The daily poll covers any gap. `/api/internal/renew-drive-watches` (GET/POST, `GOOGLE_DRIVE_WATCH_RENEW_SECRET` or `CRON_SECRET`; used by `pnpm drive:watch`) renews only channels within 6 h of expiry unless `?force=1` |
| `GET` | `/api/cron/drive-doc-sync` | `Authorization: Bearer $CRON_SECRET` | Daily (02:00 UTC) fallback for missed pushes: checks each Doc separately, least recently checked first, and queues it when its Drive revision differs from the stored source, when a Doc revoked by the pipeline is readable again (`access_restored`), or when the source has been `indexing` for over 30 minutes (eligible again at the next poll). Stops queuing after a 40 s budget (`deferred`; those lead the next run). Trashed or unshared Docs are deactivated. `?force=1` re-syncs all through `process-drive-doc-forced`. Returns file ids and reason codes only |
| `GET` | `/api/cron/uhp-staging-sweep` | `Authorization: Bearer $CRON_SECRET` | Daily (03:30 UTC): delete UHP screenshot uploads staged under `<user id>/uhp/` in `upload-staging` that are older than 24 h. Unscoped staged objects are never touched. Returns counts only (`foldersScanned`, `candidates`, `deleted`, `failed`, `capped`); writes one `audit_logs` row per run |

> Internal cron endpoint triggered by scheduled jobs.

---

## Health

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/health` | None | Application health check |

> Returns `200 OK` when the application is running. Used by monitoring and deployment probes.

---

## Inngest

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/inngest` | Inngest SDK | Inngest introspection endpoint |
| `POST` | `/api/inngest` | Inngest SDK | Inngest event handler |
| `PUT` | `/api/inngest` | Inngest SDK | Inngest registration endpoint |

> Managed by the Inngest SDK `serve()` handler. Used for background job processing.
>
> **`process-drive-doc`** (`drive/document.updated`): debounced 3 min per file (max wait 15 min); **`process-drive-doc-forced`** (`drive/document.force-sync`) has no debounce. Both share one run per file at a time. Step 1 reads Drive metadata only and ends the run when the stored source already has that `modifiedTime`, is `ready` and was not revoked; otherwise, before any export, it calls `ensure_drive_knowledge_source` (creating an empty, inactive `drive_pending` placeholder on a first sync; never searched, hidden from `GET /api/ai/sources`) and returns the source's revocation fence. Step 2 exports, re-checks freshness, chunks, embeds, writes the chunks to `knowledge_embeddings_staging` under its run id (service-role only, never searched) and publishes them with `publish_knowledge_staging` (one transaction: lock the source and the run's staged rows, check the fence, replace its `knowledge_embeddings` rows with exactly that run, raising if the copied count differs, clear the run's staging, mark `ready`), so no Doc text or vectors enter Inngest state and search never sees a partial index. A Doc cleared to near-empty text publishes an empty index. Deterministic failures (unsupported MIME type, missing credentials, Doc over 300,000 characters, SQLSTATE 22xxx/23xxx) record `drive_watch_channels.last_sync_error_code` and throw `NonRetriableError`; 404, 403 `insufficientPermissions` or a trashed Doc deactivate the source and move its fence, so an in-flight run's publish is refused (`sync_fenced`). Publish reactivates only a Doc the pipeline switched off, never one an admin did. A published source keeps serving after a failed re-sync.

---

## Common Patterns

### Authentication

All endpoints (except auth callbacks and webhooks) use Supabase session cookies. The server creates a Supabase client per request using the cookie, which enforces RLS automatically.

```typescript
import { createServerClient } from '@/lib/supabase/server';

const supabase = await createServerClient();
const { data: { user } } = await supabase.auth.getUser();
```

Admin endpoints additionally check the user's role from `public.users`:

```typescript
const { data: userData } = await supabase
  .from('users')
  .select('role')
  .eq('auth_id', user.id)
  .single();

const isAdmin = ['admin', 'super_admin'].includes(userData.role);
```

### Error Response Format

All endpoints return errors in a consistent shape:

```json
{
  "error": "Human-readable error message",
  "details": "Technical details (development mode only)"
}
```

| Status | Meaning |
|--------|---------|
| `400` | Bad request — validation failed (including a body that is not valid JSON) |
| `401` | Unauthorized — no valid session |
| `403` | Forbidden — insufficient role |
| `404` | Not found |
| `409` | Conflict — a business rule rejected the change; `error` is the rule's message (for database functions, only rules raised with `RAISE EXCEPTION '<message>'`, SQLSTATE `P0001`) |
| `429` | Too many requests — see [Rate Limiting](#rate-limiting) |
| `500` | Internal server error |

Unexpected server failures return a short `"Failed to …"` message; database and exception messages are logged server-side only (`internalErrorResponse` in `apps/web/src/lib/api/responses.ts`).

### Route Handler Wrapper

New and refactored route handlers should use `withRoute` (`apps/web/src/lib/api/route.ts`) instead of hand-written try/catch blocks. It runs the domain auth helper (any `_lib.ts` function returning `{ ok, context } | { ok, status, error }`), validates `params`, `query`, and the JSON `body` with Zod (400 `{ error: "Invalid request body", details }`, including bodies that are not valid JSON), maps a thrown `HttpError(status, message)` to `{ error }`, turns anything unexpected into a logged generic 500, and adds `X-Request-Id` (echoing a valid incoming `x-request-id`) and a `Server-Timing: route` metric. Each request writes one JSON log line (`event: "api_request"`, route template, status, duration, request ID) via `logEvent` in `apps/web/src/lib/observability/logger.ts`; never add PII or record IDs to log fields.

```typescript
export const POST = withRoute(
  { name: 'POST /api/tickets', auth: getTicketAuthedContext, body: ticketCreateSchema },
  async ({ auth, body }) => {
    // auth = TicketAuthedContext, body = validated input
    return NextResponse.json({ data }, { status: 201 });
  }
);
```

For dynamic segments, pass a `params` schema such as `z.object({ id: z.string().uuid() })`; the handler's segment type is inferred from it, which is what Next.js type-checks for `[id]` routes. Pass `invalidParams: { status: 404, error: 'Ticket not found' }` when a malformed ID should look like a missing record instead of a 400. Select explicit columns rather than `'*'` in migrated routes. Migrated so far: the tickets domain (`/api/tickets`, `/api/tickets/[id]`, `/api/tickets/[id]/comments`, `/api/tickets/[id]/attachments`, `/api/tickets/[id]/attachments/[attachmentId]`, `/api/tickets/assignees`).

Routes not yet on the wrapper that read a body before Zod validation should reject non-object bodies with `isJsonObject` (`apps/web/src/lib/api/request-body.ts`) and return `400 { error: "Invalid JSON body" }`.

### Rate Limiting

Costly or abuse-prone routes have per-user budgets, enforced by `enforceRateLimit` (`apps/web/src/lib/api/rate-limit.ts`) and the `consume_api_rate_limit` token bucket (`20261202000006_api_rate_limits.sql`). A budget holds the listed number of requests and refills evenly over the window. Routes sharing a budget draw from the same bucket. Over budget, the route returns `429` with a `Retry-After` header (seconds) and `{ "error": "Too many requests. Please try again in N minutes." }`.

| Budget | Requests / window | Routes |
|--------|-------------------|--------|
| Unified assistant | 60 / hour and 300 / day (two budgets; both must allow) | `POST /api/ai/unified-chat` |
| Unified thread reload | 300 / hour | `GET /api/ai/unified-chat/conversations/unified/[id]` (live note checks and Google Doc reads) |
| AI suggestions | 30 / hour | `GET /api/ai/suggestions` (over budget returns non-AI suggestions instead of `429`) |
| Document extraction | 100 / hour | `POST /api/expenses/extract`, `POST /api/expenses/ingest`, `POST /api/uhp/clients/extract-contact` |
| Knowledge upload | 50 / hour | `POST /api/ai/sources/upload` |
| Invitations | 100 / hour | `POST /api/users/invite`, `POST /api/review/invitations` |
| Exports | 30 / 10 minutes | `GET /api/directory/export`, `GET /api/expenses/export`, `GET /api/finance/expenses/export`, `GET /api/finance/reports/export`, `POST /api/finance/wise-batches/[id]/export`, `GET /api/performance/five-percent-reflections/export-pdf` |
| Bulk imports | 20 / hour | `POST /api/applications/bulk-import`, `POST /api/expenses/import`, `POST /api/marketing/ad-spend/import`, `POST /api/uhp/clients/import`, `POST /api/uhp/clients/import/parse-sheet` (one shared budget: a UHP CSV import uses two tokens, one to parse and one to commit; a `403`, a `429`, or a `400` for a malformed upload is returned before the staged file is read, so the staged object stays in Storage until the PR4 staging sweeper ships) |
| Outbound messages | 30 / hour | `POST /api/announcements/[id]/remind`, `POST /api/uhp/clients/send-telegram`, `POST /api/uhp/volume-points/send-telegram` |
| Uploads | 120 / hour | `POST /api/uploads/staging` |
| Telegram ticket progress (inline) | 10 / minute per user | Inline delivery after `POST /api/tickets`, `PATCH /api/tickets/[id]` and a forum `/ticket` conversion. Over budget, the save still succeeds and its posts wait for the daily sweep; no `429` |
| Telegram community bot (shared) | 20 / minute, one bucket for all users | Every ticket progress post: inline delivery, `/api/cron/telegram-ticket-sweep` and the super-admin retry (which answers `429`). Over budget, rows stay `pending` with no attempt charged |

Earlier route-specific limits remain: password reset (`/api/auth/forgot-password`), performance insights chat, and BSB chat. The unified assistant (v2) also applies two of them per turn: the BSB chat limit (`consume_bsb_chat_limit`, 20 / hour, fail-closed) is spent only when meeting-note text is about to enter the prompt, and a reflection question applies the performance insights limit (30 / hour, 150 / day) and answers over budget with a `rate_limited` stream error. Other routes are not rate-limited. If the limiter itself fails, the request is allowed and the failure is logged by error class and code only (never the message); the unified assistant also counts these failures on its turn span.

### Pagination

List endpoints accept `page` (1-based) and `pageSize` (default 10, max 100) query params and return:

```json
{
  "data": [...],
  "pagination": {
    "page": 1,
    "pageSize": 10,
    "total": 42,
    "totalPages": 5
  }
}
```

### Soft Delete

All delete operations set `deleted_at` rather than removing rows. Soft-deleted records are excluded from all queries by default.

---

*Last updated: 2026-03-08*
