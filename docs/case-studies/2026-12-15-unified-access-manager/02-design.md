# 02 · Design: one person, one set, one transaction, one lock for every writer

Plan: `docs/features/unified-access-manager/plan.md`, including its "Owner decisions". This file
covers PR1 (shared component, Ad Spend adapter, marketing RPC and migration).
[03-code-walkthrough.md](03-code-walkthrough.md) follows the code; [04-patterns.md](04-patterns.md)
holds what the build taught.

## The shape of the fix

```mermaid
flowchart LR
  subgraph UI["Browser: shared AccessManagerDialog"]
    A["Adapter (Ad Spend)<br/>scopes, flags, eligibility"] --> D["access-manager-model.ts<br/>pure state rules"]
    D --> R["Per-person row<br/>platform menu + flags"]
  end
  subgraph API["Route: /api/marketing/access-grants"]
    G["GET people view<br/>(admin check, then admin client for reads)"]
    P["PUT set<br/>strict Zod, RLS-scoped client"]
  end
  subgraph DB["Postgres (migration 20261215100000)"]
    F["set_marketing_access_grants()<br/>SECURITY INVOKER"]
    T["BEFORE row trigger<br/>same per-person lock"]
    U["partial unique index<br/>one active row per user+platform"]
    TBL[("marketing_access_grants<br/>RLS")]
  end
  R -- "expectedVersion + full grant set" --> P
  P --> F
  F -- "advisory lock, version check, writes, 1 audit row" --> TBL
  X["Any other writer<br/>(PostgREST, maintenance)"] --> T --> TBL
  U --- TBL
  G --> R
```

The save has four moving parts, and each had a decision that mattered: the **contract** (what a
save means), the **token** (how it detects a concurrent change), the **lock** (who is serialised),
and the **UI model** (how the screen avoids accidental widening). The component itself is the
smallest of the four.

## Decisions that shaped it

**1. A save is a whole set, not a delta.** The `PUT` body is `{ userId, expectedVersion, grants }`
where `grants` is *every* platform the person should have, each with its two flags. An empty list
means "remove all". The server diffs the set against what is stored. That is what makes "untick
one" and "Select all" the same operation, and it lets one transaction validate the whole outcome.

**2. A version token for optimistic concurrency.** The token is the md5 of the person's
in-domain rows, each formatted `<grant id>:<platform id>:<submit 0|1><overview 0|1>`, sorted by
grant id in byte order and joined with `,`. The empty set is `md5('')`. The admin's browser holds
the token it loaded; the RPC recomputes it *after* taking the lock and refuses a mismatch with
`stale`. The route turns that into a 409 and the dialog reloads the row. Including the grant
**ids**, not just the flags, means a change that only swaps which row holds a grant still moves
the token. TypeScript computes the identical token (`computeMarketingAccessVersion`), and a test
pins the two together.

**3. The domain is active rows on active platforms.** Grants on soft-deleted platforms and rows
with a NULL `platform_id` are outside the token, outside the diff, and never written. A NULL-
platform row grants nothing in any policy, and a deleted platform is not something the dialog
shows, so the save must not touch either. This is what keeps "nothing narrows by accident" true
for data the UI cannot see.

**4. The RPC is `SECURITY INVOKER`, not `SECURITY DEFINER`.** RLS already lets admins insert,
update and soft-delete this table, so the function runs with the caller's rights and RLS remains
the boundary. The row audit trigger records the real `auth.uid()`, and there is no service-role
path to harden. The function still checks the admin role itself so a non-admin gets a clean
`42501` instead of a policy error, and it is `REVOKE`d from `PUBLIC` and `anon`, granted to
`authenticated` only, with `search_path = public, pg_temp`.

**5. One summary audit row, written only when something changed.** The `audit_logs` insert policy
(`20261209000004`) requires `performed_by = auth.uid()`, which an INVOKER function satisfies. The
metadata holds scope ids and booleans only: no names, no emails. A save that changes nothing
writes no audit row, so opening a row and saving is genuinely a no-op.

**6. The unique index and a dedupe come first.** Before the function can promise "one active row
per person and platform", the table has to be made to say so. The migration merges existing
active duplicates (the newest row takes the OR of the flags, the rest are soft-deleted, a
`RAISE NOTICE` reports the counts), then creates a partial unique index on
`(user_id, platform_id) WHERE deleted_at IS NULL AND platform_id IS NOT NULL`. Because RLS
already OR-ed duplicates, merging them to their OR changes nobody's effective access.

**7. Every writer takes the same per-person lock.** The RPC takes
`pg_advisory_xact_lock(hashtextextended('marketing_access_grants:' || user_id, 0))` before it
reads the version. A `BEFORE INSERT OR UPDATE OR DELETE ... FOR EACH ROW` trigger takes the **same
key** for any other writer. The first design took the lock only in the RPC; review round 1 showed
why that is not enough (decision 8, and [05-testing.md](05-testing.md)).

**8. Legacy per-platform writers are removed, not tolerated.** The old `POST` and `DELETE` on the
route had no remaining caller once the dialog moved. They are deleted, along with the
per-platform `GET`. A test asserts the route module exports no `POST` or `DELETE`. The trigger
still covers writers the route does not own (an admin through PostgREST, maintenance functions).

**9. A deadlock is a conflict.** A direct `UPDATE` locks its row before the BEFORE trigger runs,
so a direct write and an RPC save on the same row can each hold what the other wants. Postgres
aborts one with `40P01` and nothing is half-applied. The route maps `40P01` (and `23505`, a
concurrent insert winning the unique index) to the same **409** as a stale version. This is a
documented trade-off, not an oversight: the migration's own comment records the cause, and the
cost is a rare, retryable conflict in exchange for never letting two writers both succeed on the
same person. A conflict the admin can retry is the cheaper failure.

**10. Server-confirmed, row by row.** No optimistic cache write. A save's promise settles only
after the people view has refetched, so the row stays pending until the screen shows the
server's state. Each row saves on its own; one row failing never blocks or rolls back another.
There is no cross-person atomicity, by design.

**11. The component is configured by an adapter; the rules are pure functions.** The shared
dialog takes `{ title, noun, flags, eligibility, useGrants, useSave }`. With no `scopes` a
feature is single-scope (no dropdown). All the rules that prevent accidental widening, namely
effective state, diff, dirty check, re-tick behaviour and the save-block reason, live in
`access-manager-model.ts` as pure functions with their own tests.

**12. Flags live per platform, inline, not in the dropdown.** A single per-person flag applied
to every chosen platform would collapse mixed rows on save, which is exactly the widening risk.
The flags render under the row as checkboxes, because nesting interactive controls inside
`DropdownMenuCheckboxItem` breaks its accessibility contract.

## Deviations from the plan, all deliberate

| Plan said | What shipped | Why |
|---|---|---|
| RPC returns `ineligible_user` → 422 | Dropped; a soft-deleted target returns `user_not_found` → 404 | The INVOKER function cannot see soft-deleted accounts through admin RLS on `public.users`, so the branch was unreachable. The owner chose not to add a `SECURITY DEFINER` lookup to reach it. PR3 keeps `ineligible_user` for role- and department-based eligibility. |
| One audit row per save | One audit row per save **that changed something** | A no-op save should leave no trace |
| (not in the plan) | `empty_permissions` → 400 | The server twin of the UI rule: a new or changed platform with both flags off is refused. An unchanged legacy both-off row still passes. |
| Per-platform `POST`/`DELETE` stay | Removed in review round 1 | Their continued existence was the hole (decision 8) |

## Alternatives considered

### A. Keep the per-platform requests and call them in a loop from the dialog

- Not atomic: a failure on the second of three requests leaves a half-set person.
- Each request is its own transaction, so no version can span them.

### B. A `SECURITY DEFINER` function using the service role

- It would remove the need for an in-function role check, but it re-creates the problem the old
  route had: RLS no longer protects the write, the row audit trigger records no real actor, and
  the function becomes a second door to harden.
- RLS already permits what the function needs, so there is nothing a definer function would add.

### C. Optimistic locking with `updated_at` or a row-level `version` column

- A whole-set save spans several rows (inserts, soft-deletes, updates), so no single column on one
  row can stand for "the person's state".
- A derived token over the person's rows costs no schema change and also catches duplicate
  collapse and platform swaps.

### D. Pessimistic locking held by the UI (open an edit session, lock the person)

- The lock would outlive a transaction and a browser tab. A closed tab would strand it.
- Admins editing different people never conflict; the rare same-person case is better handled by
  detecting it and asking the second admin to review.

### E. Protect only the RPC with the advisory lock

- This was the first shape and it shipped to review. A direct revoke can commit between the RPC's
  version check and its writes, and the RPC's insert step then recreates the grant it thinks is
  missing. Both writers report success and the revoked access is back.

### Comparison

| | A. Request loop | B. Definer RPC | C. Row version column | D. UI-held lock | E. RPC-only lock | Chosen |
|---|---|---|---|---|---|---|
| Whole set in one transaction | No | Yes | Yes | n/a | Yes | **Yes** |
| RLS stays the boundary | Yes | **No** | Yes | Yes | Yes | **Yes** |
| Real actor in the audit | Partly | Needs care | Yes | Yes | Yes | **Yes** |
| Detects a concurrent change | No | Yes | Partly (one row) | Prevents it | Yes | **Yes** |
| Safe against direct writers | No | No | No | No | **No** | **Yes** (trigger) |
| Survives a closed tab | Yes | Yes | Yes | **No** | Yes | **Yes** |

## Risks

| Risk | Mitigation |
|---|---|
| **Permission widening or narrowing on save** | Per-platform flags; effective-OR display; an unchanged platform is a server-side no-op; deleted-platform and NULL-platform rows are outside the domain; a new platform needs an explicit tick; re-ticking restores the *loaded* flags |
| **Two admins editing one person** | Version token plus the per-person lock; the second save gets 409 and writes nothing; the dialog shows a notice and reloads the row |
| **A writer that is not the RPC** | The BEFORE row trigger takes the same lock; the legacy POST/DELETE are deleted; a red-green RLS test races a direct revoke against a save |
| **Deadlock between a direct write and a save** | Postgres aborts one side (`40P01`), nothing half-applies, the route maps it to 409. Documented trade-off |
| **Existing duplicates block the unique index** | The dedupe runs first in the same migration, keeping effective access, and the migration holds a write lock from the dedupe until the index exists |
| **A blocked production migration stalling the app** | `SET LOCAL lock_timeout = '5s'` so the push aborts and can be retried |
| **The RPC is callable by any signed-in user through `/rpc/`** | `SECURITY INVOKER`: RLS still denies non-admins; an in-function check gives a clean `42501`; anon cannot execute it. RLS tests prove all three |
| **PII in logs or audit** | Audit metadata is ids and booleans; the route logs a fixed event name and a SQLSTATE only |
| **Rebase conflict with the Ad Spend platform-access fix** | The overlap is only the dashboard render site; the dialog no longer imports the dashboard's `PlatformOption` |

## What is not in this PR

PR2 (ATS, Revenue Forecast and AI Spending adapters, UI only), PR3 (UHP and CRM, a second
migration with two more RPCs, plus the CRM server-side department rule) and PR4 (PA Tasks) follow
once PR1 merges. PR3 reuses the pattern in this study, so most of what is decided here carries
over: the token, the lock and the trigger.
