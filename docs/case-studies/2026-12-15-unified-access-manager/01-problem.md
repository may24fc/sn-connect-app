# 01. The problem: access was granted one platform at a time, by a writer nobody could serialise

## What the owner asked

The owner's request was about the people doing the granting, not the data. The "Manage ad spend
access" dialog made an admin pick one platform, then grant people to that platform. Giving one
person three platforms took three passes through the dialog. The owner wanted the opposite
shape: pick a *person*, tick the platforms that person gets from a dropdown of checkboxes, and
save once.

The same request had a second half. Six features had their own copy of a "members list +
directory search + Grant / Revoke" dialog (Ad Spend, UHP, CRM, ATS, Revenue Forecast, AI
Spending), and a seventh, PA Tasks, had the same idea built into its page. The owner wanted one
component for all of them. The plan ([`docs/features/unified-access-manager/plan.md`](../../features/unified-access-manager/plan.md))
split that into four PRs by risk class. This study covers **PR1**: the shared
`AccessManagerDialog`, the Ad Spend adapter, and the one database function and migration that
make the save atomic.

## What the old Ad Spend path really was

Reading the old code before designing anything turned a UI request into a data-integrity one.
All facts below are from the plan's inventory of the code at the time.

| What the old path did | Why it mattered |
|---|---|
| One platform at a time, one `POST` per grant | The UI could never express "this person's whole set". A grant and a revoke were independent requests, so a failure halfway left a person with a half-applied set. |
| Role check in the route, then the **admin (service-role) client** for the writes | RLS was bypassed for every write. The route was the only boundary, and nothing in the database knew who the actor was. |
| Check-then-insert in the route, and **no unique index** | Two admins granting the same person the same platform could both pass the existence check and both insert. The table could hold duplicate active rows. |
| The UI always sent `can_submit = true, can_view_overview = true` | Rows that someone had set to mixed or both-off values (through the database, or an earlier build) were invisible in the UI and silently rewritten if touched. |
| No application audit entry, and the row-level audit trigger recorded `performed_by` as NULL | Under the service role there is no `auth.uid()`, so the audit trail could not say *who* granted access. |
| Raw `fetch` plus `useState` in a 384-line dialog | No shared error handling, no cache discipline, and six near-copies drifting apart in their 409, 404 and eligibility behaviour. |

The effective-permission rule makes the duplicate-row problem more than cosmetic. The RLS
policies on entries, campaigns, receipts and storage grant access through `EXISTS` over the
person's active grant rows. Two active rows for one person and platform therefore mean the
effective permission is the **OR** of their flags. The database already behaved as if duplicates
were merged; the UI and the route did not.

## Why this is a concurrency problem, not a layout problem

A person-first save sets a person's *entire* set of platforms in one go. That is a different
contract from "grant one platform", and it raises three questions the old design never had to
answer:

1. **What if two admins edit the same person at once?** A whole-set save built from a stale view
   would silently undo the other admin's change. The save has to notice.
2. **What if the save fails halfway?** Inserting two rows, soft-deleting one and updating a flag
   as separate requests can leave a mix. The set has to be one transaction.
3. **What if something other than the save writes to the same rows?** The table is writable by
   admins through PostgREST (that is what RLS allows), and by maintenance code. Whatever protects
   the save from a concurrent edit has to protect it from *every* writer, not just the new one.

The third question is the one that review round 1 found the answer to the hard way (see
[05-testing.md](05-testing.md)), and it is the reason this study exists.

## Constraints

These came from the plan and `AGENTS.md`, not from taste:

- **Nobody's access changes by accident.** Opening a row and saving without edits must be a
  no-op. Saving after one edit changes only that scope. A platform is never granted unless an
  admin ticked it, including platforms created later.
- **Existing odd data survives.** A row whose two flags are both off grants nothing, but it
  exists, and an untouched save must not delete or "fix" it.
- **RLS stays the security boundary.** No new service-role write path. The write function must be
  `SECURITY INVOKER`, called through the RLS-scoped client, so the policies and the row audit
  trigger see the real admin.
- **Server-confirmed UI.** Access changes authorization and is audited, so the client never
  predicts it. This follows `docs/apps/web/architecture/optimistic-ui.md` and adds a row to that
  doc.
- **Migrations are append-only, production is gated.** The migration is applied and tested
  locally; production gets it only as a release step after a clean `supabase db push --linked
  --dry-run` that lists nothing else.
- **No real data.** Fixtures and examples use fictional people.

## What was decided up front

On 2026-12-15 the owner made two calls that shape later PRs but are recorded in the plan from
the start:

- **PA Tasks joins as PR4.** Its member / manager / admin level becomes a dropdown on each row
  and can be changed after granting. It needs its own plan addendum because a *manager* can also
  grant access, so its admin check differs.
- **The CRM department rule moves to the server (PR3).** Today only the picker limits CRM access
  to Marketing staff. The server will refuse to *add* a tracker for anyone outside Marketing,
  while removal always works.

## The question this study answers

How do you replace "grant one thing to one person" with "set this person's whole access, once"
when the data has duplicates in it, two admins can be editing at the same time, and other code
also writes to the same table, without ever widening or narrowing anyone's access by accident?

[02-design.md](02-design.md) lays out the shape. The short answer is a version token, a
per-person lock that *every* writer takes, and a UI whose state model is a set of pure functions.
