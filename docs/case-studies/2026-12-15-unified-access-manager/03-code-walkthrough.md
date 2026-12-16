# 03 · Code walkthrough

This file follows PR1 roughly in the order it was built. Design choices are in
[02-design.md](02-design.md). Paths are relative to the repository root. Each excerpt names the
commit its line numbers are pinned to: `5de8e4b6` (the end of review round 1) or `6cd81fb8` (review
round 2), so they stay checkable after later edits. Examples and fixtures are fictional.

| Step | Commits | What it adds |
|---|---|---|
| Plan | `8c76daab`, `f589c683` | The plan, then the owner's PA Tasks and CRM decisions |
| Migration, RPC, route | `4f34db3c` | Dedupe, partial unique index, `set_marketing_access_grants`, `GET ?view=people`, `PUT`, `23505` → 409 |
| RLS and route tests | `1121b15c` | Admin-only, stale and parallel race, no-op, legacy both-off, domain, audit, entry policy, dedupe |
| Shared component and adapter | `1ff389b3` | `AccessManagerDialog`, row, scope menu, flags, the pure model, the Ad Spend adapter, `PersonSearchSelect` props |
| Drop an unreachable branch | `34bfef0a`, `314a6690` | Remove `ineligible_user`; model tests; route test updated |
| Indeterminate checkbox | `dcbfcd4a` | `DropdownMenuCheckboxItem` shows a minus for a partly ticked "Select all" |
| Browser specs | `29bed864`, `098c8187`, `1742f4d6` | ui-mocked spec, real-stack spec, spec-map rule |
| Review round 1 | `aeb6a2b1`, `9a52e647`, `5de8e4b6` | Both Blockers, six should-fix items and a nit, with their tests |
| Review round 2 | `6cd81fb8` | Keyset paging for the people view; a conflict refresh that only counts its own fetch; hook and paging tests |

## Reading order

1. `supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql`: the lock, the dedupe,
   the index, the trigger and the function.
2. `apps/web/src/app/api/marketing/access-grants/route.ts` and `_people.ts`: the two endpoints and
   the token.
3. `apps/web/src/components/access/access-manager-model.ts`: the pure state rules.
4. `AccessManagerDialog.tsx` and `AccessPersonRow.tsx`: pinned edits, conflict handling, focus.
5. `apps/web/src/hooks/useMarketingAccess.ts` and
   `components/admin/MarketingAdSpendAccessManagerDialog.tsx`: the server-confirmed mutation and
   the Ad Spend adapter.

## 1. The migration, in the order it runs

The migration is one transaction with five steps. The order is the design.

### Step 0: fail fast, then lock the table

Source: supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql:42-52 @ 389a0255
```sql
-- Fail fast on a production push rather than queueing behind the index build's lock.
SET LOCAL lock_timeout = '5s';

-- Block every other writer from the dedupe until the unique index exists. The
-- dedupe computes the merged flags and picks the rows to soft-delete in separate
-- statements; without this lock a concurrent grant insert or flag change between
-- them could be soft-deleted without its flags being merged (someone could lose
-- submit access), or could create a duplicate the index build then rejects.
-- SHARE ROW EXCLUSIVE excludes all writes but still allows reads, and is held
-- until COMMIT, after the index and the trigger are in place.
LOCK TABLE public.marketing_access_grants IN SHARE ROW EXCLUSIVE MODE;
```

Two things happen before any data is touched. `SET LOCAL lock_timeout = '5s'` means a production
push that cannot get its lock aborts and can be retried, instead of queueing every grants query
behind it ([Fail fast on production DDL locks](../patterns/fail-fast-ddl-locks.md)).
`LOCK TABLE ... IN SHARE ROW EXCLUSIVE MODE` then excludes every other writer while still
allowing reads, and it is held until `COMMIT`.

That second line was not in the first version. It is review round 1's Blocker B1, and the
comment above it is the explanation: the dedupe works in two statements, and a write between them
can corrupt the result (see [05-testing.md](05-testing.md)).

### Step 1: dedupe without changing anyone's access

Source: supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql:76-84 @ 389a0255
```sql
  UPDATE public.marketing_access_grants g
  SET can_submit = r.any_submit,
      can_view_overview = r.any_overview
  FROM ranked r
  WHERE g.id = r.id
    AND r.n > 1
    AND r.rn = 1
    AND (g.can_submit IS DISTINCT FROM r.any_submit
      OR g.can_view_overview IS DISTINCT FROM r.any_overview);
```

A first statement (a window over `(user_id, platform_id)` ordered newest first) computes
`bool_or` of both flags. The `UPDATE` above gives the newest row the OR. A second statement
soft-deletes the older rows. A `RAISE NOTICE` reports how many rows were merged and how many were
soft-deleted.

Because the RLS policies already grant through `EXISTS` over active rows, the OR is what every
policy was already computing. The RLS test seeds three active rows for one person and platform
with flags `10`, `01` and `00`, the newest being the both-off one, and asserts the survivor ends
up `11` and the other two are soft-deleted. A both-off newest row inheriting both flags looks like
widening; it is not, because the older rows already granted both.

### Step 2: the unique index

Source: supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql:111-113 @ 389a0255
```sql
CREATE UNIQUE INDEX IF NOT EXISTS uq_marketing_access_grants_active_user_platform
  ON public.marketing_access_grants (user_id, platform_id)
  WHERE deleted_at IS NULL AND platform_id IS NOT NULL;
```

The index is partial on purpose. Soft-deleted rows do not count (a revoked grant can be granted
again), and NULL-platform rows are left alone because they grant nothing. A test proves the index
refuses a second active row with `23505` and that two NULL-platform rows are still allowed.

### Step 3: the trigger that makes the lock universal

Source: supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql:130-141 @ 389a0255
```sql
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('marketing_access_grants:' || OLD.user_id::text, 0)
    );
  END IF;

  IF TG_OP = 'INSERT'
    OR (TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('marketing_access_grants:' || NEW.user_id::text, 0)
    );
  END IF;
```

`pg_advisory_xact_lock` is held until the transaction ends and is re-entrant inside one
transaction, so a save that already holds the lock passes through the trigger without waiting for
itself. The key is the same string the RPC uses, hashed with `hashtextextended`. An `UPDATE` that
moves a row to a different user takes both people's locks.

Source: supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql:153-157 @ 389a0255
```sql
DROP TRIGGER IF EXISTS trg_marketing_access_grants_person_lock ON public.marketing_access_grants;
CREATE TRIGGER trg_marketing_access_grants_person_lock
  BEFORE INSERT OR UPDATE OR DELETE ON public.marketing_access_grants
  FOR EACH ROW
  EXECUTE FUNCTION public.marketing_access_grants_person_lock();
```

This is review round 1's Blocker B2. Without the trigger, only the RPC took the lock, so any other
writer (an admin through PostgREST, a maintenance function) could commit between the RPC's
version check and its writes. With it, **every** write to a person's grants queues behind an
in-progress save and vice versa.

The comment on the trigger names its cost: a direct `UPDATE` locks its *row* before the BEFORE
trigger runs, so a direct write and an RPC save on the same row can each wait for the other.
Postgres aborts one (`40P01`) and nothing is half-applied. The route reports that as a conflict.

### Step 4: the function

The function runs in a fixed order, and each step's failure returns before any write.

Source: supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql:180-185 @ 389a0255
```sql
  -- 1. Admins only. RLS would also refuse the writes; this gives a clean 42501.
  IF v_actor IS NULL
    OR NOT public.user_has_any_role(v_actor, ARRAY['admin', 'super_admin']::user_role[]) THEN
    RAISE EXCEPTION 'Only admins can manage marketing access'
      USING ERRCODE = '42501';
  END IF;
```

The admin check comes first. RLS would also refuse the writes, but only after the function had
done its work; checking first gives a clean `42501` and a test that pins the message.

Next, shape validation returns `invalid_request` for anything that is not an array of at most 100
objects with exactly `platform_id`, `can_submit` and `can_view_overview`, no repeated platform.
Each check is its own `IF`, because SQL does not promise the evaluation order of `OR`: a later
check could otherwise run on a value an earlier one should have rejected (round 1, S6).

Source: supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql:238-241 @ 389a0255
```sql
  -- 2. Serialise saves for this person. Released at commit or rollback.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('marketing_access_grants:' || p_user_id::text, 0)
  );
```

Source: supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql:243-256 @ 389a0255
```sql
  -- 3. Version check. Read after the lock, so a save that waited sees the
  --    committed result of the one before it and is refused as stale.
  SELECT md5(COALESCE(string_agg(
      g.id::text || ':' || g.platform_id::text || ':'
        || CASE WHEN g.can_submit THEN '1' ELSE '0' END
        || CASE WHEN g.can_view_overview THEN '1' ELSE '0' END,
      ',' ORDER BY g.id::text COLLATE "C"), ''))
  INTO v_version
  FROM public.marketing_access_grants g
  JOIN public.marketing_platforms p
    ON p.id = g.platform_id
   AND p.deleted_at IS NULL
  WHERE g.user_id = p_user_id
    AND g.deleted_at IS NULL;
```

The lock comes before the version read, and the comment says why: a save that waited for another
sees the committed result of the one before it and is refused as stale. The token is computed over
active grants on active platforms, with the sort pinned to `COLLATE "C"` so SQL and TypeScript
agree on byte order.

After the version check the function validates each requested platform is active
(`unknown_scope`) and refuses a new or changed platform with both flags off
(`empty_permissions`). An unchanged both-off row is sent back as loaded and passes. Eligibility is
checked **only when the set adds a platform**, so removing access from someone whose account has
since changed still works.

The writes come last, in a fixed order: soft-delete removed platforms, soft-delete duplicates
among kept platforms, update changed flags on the newest row, insert added platforms. Then the
audit row:

Source: supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql:431-436 @ 389a0255
```sql
  -- 6. One summary audit row per save that changed something: ids and booleans only.
  IF cardinality(v_added) > 0
    OR cardinality(v_removed) > 0
    OR jsonb_array_length(v_updated) > 0
    OR v_duplicates > 0 THEN
    INSERT INTO public.audit_logs (
```

Added, removed, updated or duplicates removed: one summary row (`action = 'set_marketing_access_grants'`,
`performed_by = auth.uid()`), with metadata of ids and booleans only. A save that changed nothing
writes nothing. The function ends by returning the new version and the person's in-domain grants,
and the grants are locked down:

Source: supabase/migrations/20261215100000_marketing_access_grants_set_rpc.sql:483-485 @ 389a0255
```sql
REVOKE ALL ON FUNCTION public.set_marketing_access_grants(uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_marketing_access_grants(uuid, text, jsonb) FROM anon;
GRANT EXECUTE ON FUNCTION public.set_marketing_access_grants(uuid, text, jsonb) TO authenticated;
```

`REVOKE ... FROM PUBLIC` and `FROM anon` remove the defaults; `GRANT ... TO authenticated` leaves
exactly the role that has a caller ([Least-privilege function grants](../patterns/least-privilege-function-grants.md)).

## 2. The route

The route has two handlers. Both check the admin role before doing anything, then diverge.

`GET` returns the people view. The check is `isMarketingAdmin`, and only then does it read through
the admin client (`loadMarketingAccessPeople` documents that its caller must have checked the
role). That is the [service role behind an explicit check](../patterns/service-role-behind-explicit-authorization.md)
pattern: the privileged read is a *view*, with no write path behind it.

`PUT` validates with a strict Zod schema (`.strict()` on the body and on every grant, UUIDs
lowercased, `expectedVersion` a 32-character hex string, at most 100 grants, no repeated
platform), then calls the RPC through the **RLS-scoped** client, not the admin client. That is the
whole point of `SECURITY INVOKER`: the policies and the audit trigger see the real admin.

The RPC's business results and database errors are mapped in two small tables:

Source: apps/web/src/app/api/marketing/access-grants/route.ts:64-73 @ 389a0255
```ts
const SET_GRANTS_ERRORS: Record<string, { status: number; error: string }> = {
  stale: { status: 409, error: STALE_MESSAGE },
  invalid_request: { status: 400, error: 'Invalid request body' },
  unknown_scope: { status: 400, error: 'One of the platforms is no longer available.' },
  empty_permissions: {
    status: 400,
    error: 'Turn on at least one permission for each platform you add or change.',
  },
  user_not_found: { status: 404, error: 'User not found' },
};
```

Source: apps/web/src/app/api/marketing/access-grants/route.ts:75-80 @ 389a0255
```ts
/**
 * Database errors that mean another writer got there first, so nothing was written:
 * a unique violation (a concurrent insert won the index) or a deadlock with a direct
 * write on the same row (Postgres aborted this transaction).
 */
const CONFLICT_CODES = new Set(['23505', '40P01']);
```

`40P01` is the deadlock from step 3 and `23505` is a concurrent insert that won the unique index;
both mean another writer got there first and nothing was written, so they share the stale-version
409. Any other error code becomes a generic 500 that logs only a fixed event name and the
SQLSTATE. A test sends a code the route has never seen (including the removed `ineligible_user`)
and asserts the response is a generic 500 that does not echo it.

After a committed save the route builds a `receipt` from what the RPC returned, then makes a
best-effort re-read of the person for display. If that re-read fails the response is still 200
with `person: null`. Round 1's S1 was exactly this: a failed profile read after a committed save
used to turn into a 500, which would tell the admin their save failed when it had succeeded.

## 3. One token, computed in two languages

Source: apps/web/src/app/api/marketing/access-grants/_people.ts:55-69 @ 389a0255
```ts
 * `<id>:<platformId>:<submit 0|1><overview 0|1>`, sorted by id in byte order and
 * joined with ','. No rows gives md5('').
 */
export function computeMarketingAccessVersion(
  rows: ReadonlyArray<MarketingAccessVersionRow>
): string {
  const payload = [...rows]
    .sort((a, b) => byteOrder(a.id, b.id))
    .map(
      (row) =>
        `${row.id}:${row.platformId}:${row.canSubmit ? '1' : '0'}${row.canViewOverview ? '1' : '0'}`
    )
    .join(',');
  return createHash('md5').update(payload).digest('hex');
}
```

`computeMarketingAccessVersion` builds the same string the SQL builds and hashes it. The people
view uses it to hand each person's token to the browser, and a route test compares its output with
a value computed on the local database with the migration's own expression, in any input order. The RLS test goes further: it lets the RPC compute a version and asserts the
TypeScript function produces the same one from the stored rows. If either side changes its row
format, a test fails.

The people view reads grants filtered in the database (active rows, active platforms) and pages
through them by `id`. Page size equals PostgREST's default `max-rows` of 1,000, because a person
list is not bounded by that limit. Round 1's S2 added the paging. Round 2 found that the paging
itself was wrong, which is the keyset story below.

### The paging bug, before and after

The round-1 version read pages with an offset (this code was replaced in round 2, so it is no longer in the file):

Illustrative (not from the repo):
```ts
    const { data, error } = await query
      .order('id', { ascending: true })
      .range(from, from + GRANT_PAGE_SIZE - 1);
    if (error) throw error;
```

With an offset, page 2 starts at row 1,000 of *whatever the table looks like when page 2 is
requested*. If an admin revokes a grant that page 1 already returned, every later row moves up by
one, and page 2 skips a row. The person whose row was skipped appears with an incomplete grant
list and a version token that no longer matches the database, so their next save would be refused
as stale rather than written wrongly.

Round 2's fix (`6cd81fb8`) replaces the offset with a keyset cursor: order by `id`, ask for `id >
<last id seen>`, and stop on a short page. A row's `id` does not move when other rows are deleted.

Source: apps/web/src/app/api/marketing/access-grants/_people.ts:142-155 @ 389a0255
```ts
  let lastId: string | null = null;
  for (;;) {
    let query = admin
      .from('marketing_access_grants')
      .select('id, user_id, platform_id, can_submit, can_view_overview')
      .is('deleted_at', null)
      .in('platform_id', [...activeScopeIds]);
    if (onlyUserId) {
      query = query.eq('user_id', onlyUserId);
    }
    if (lastId) {
      query = query.gt('id', lastId);
    }
    const { data, error } = await query.order('id', { ascending: true }).limit(GRANT_PAGE_SIZE);
```

The loop ends when a page comes back short (`page.length < GRANT_PAGE_SIZE`, or empty), and
otherwise remembers the last id it saw. The test that guards it is in
[05-testing.md](05-testing.md).

## 4. The state model: rules before pixels

Every rule that stops the screen from widening or narrowing access is a pure function in
`access-manager-model.ts`, with 32 unit tests. A row's state is a map from scope id to that
scope's flags. Three of the functions carry most of the weight.

**`toggleScope`** decides what ticking a scope means:

Source: apps/web/src/components/access/access-manager-model.ts:86-94 @ 389a0255
```ts
  if (!checked) {
    if (!hasOwn(draft, scopeId)) return draft;
    const { [scopeId]: _removed, ...rest } = draft;
    return rest;
  }
  if (hasOwn(draft, scopeId)) return draft;
  const restored = loaded[scopeId] ?? defaultFlags(flagKeys);
  return { ...draft, [scopeId]: restored };
}
```

Re-ticking a scope that was loaded restores its **loaded** flags, so untick-then-retick never
changes stored permissions. A scope that was never loaded starts with every flag on, today's grant
behaviour. A test pins that an untick followed by a retick is not dirty at all.

**`diffAccess`** compares the loaded state with the draft and reports added, removed and changed
scopes. `isDraftDirty` is just "any of those is non-empty", which is why opening a row and saving
it is not even offered as a save.

**`saveBlockReason`** is the screen-side twin of the server's `empty_permissions`:

Source: apps/web/src/components/access/access-manager-model.ts:208-219 @ 389a0255
```ts
  const { loaded, draft, flagKeys, scopes, noun, isNewPerson } = input;
  if (isNewPerson && Object.keys(draft).length === 0) {
    return `Pick at least one ${noun.singular}`;
  }
  for (const scope of scopes) {
    const after = draft[scope.id];
    if (!after || !allFlagsOff(after, flagKeys)) continue;
    const before = loaded[scope.id];
    if (before && sameFlags(before, after, flagKeys)) continue;
    return `Turn on at least one permission for ${scope.label}, or untick it`;
  }
  return null;
```

Only **new or edited** scopes must carry a permission. A scope that was loaded with both flags
off and is unchanged passes, is shown with an amber "No permissions" note, and saves back
unchanged. That is a [soft versus hard validation](../patterns/soft-vs-hard-validation.md)
split in miniature: an existing odd row is a possible legacy fact the admin did not create, so it
is flagged, not blocked; a *new* both-off row is a certain mistake, so it is blocked with the
platform's name.

`toEffectiveDraft` ORs the flags of duplicate rows and drops inactive scopes, so deleted-platform
grants are never shown, sent or touched. `EMPTY_ACCESS_VERSION` is `md5('')`, the version of a
person with no grants, so a newly added person starts from a token the server will accept.

## 5. The dialog: pin what the admin saw

`AccessManagerDialog` holds an edit per row as a `RowEdit`:

Source: apps/web/src/components/access/AccessManagerDialog.tsx:105-110 @ 389a0255
```ts
/** An edit in progress, pinned to the server state it started from. */
interface RowEdit {
  draft: AccessDraft;
  baseVersion: string;
  baseLoaded: AccessDraft;
}
```

An edit is **pinned** to the version and loaded state it started from. A list refetch triggered by
*another row's* save cannot change what this row sends. If the pin were the live list, a row the
admin has been editing for a minute could suddenly send a token for state they never looked at.

The remove confirmation does the same:

Source: apps/web/src/components/access/AccessManagerDialog.tsx:112-119 @ 389a0255
```ts
/**
 * The remove prompt pins the person and the version shown when it opened, so a
 * refresh while it is open cannot make it remove access the admin has not seen.
 */
type ConfirmState =
  | { kind: 'remove'; person: AccessRowPerson; version: string }
  | { kind: 'discard' }
  | null;
```

Round 1's S3: the prompt pins the person *and the version shown when it opened*. Without that, a
refresh while the prompt is open could change what "Remove" removes.

A refused save is handled in one place:

Source: apps/web/src/components/access/AccessManagerDialog.tsx:275-289 @ 389a0255
```ts
    } catch (error) {
      if (error instanceof AccessConflictError) {
        // Nothing was written. Drop the edit (it was based on an old version) and say so
        // above the list; the row itself may move or disappear once the list reloads.
        setEdits((current) => withoutKey(current, person.userId));
        setNewPeople((current) => current.filter((entry) => entry.userId !== person.userId));
        setStatuses((current) => withoutKey(current, person.userId));
        setConflict({
          userId: person.userId,
          name: person.fullName,
          refreshed: error.refreshed,
          reloading: false,
        });
        return;
      }
```

On `AccessConflictError` nothing was written, so the edit is dropped (it was based on an old
version), and a **dialog-level** notice appears above the list: "Someone else changed Alex
Rivera's access. Review it and save again." Round 1's S4 moved it out of the row, because the row
itself may move or disappear once the list reloads. The notice only asks the admin to review "the
latest" access when the refetch actually succeeded; otherwise it says the latest access could not
be loaded and offers **Reload**.

The row (`AccessPersonRow`) renders `PersonIdentity`, the scope menu, the per-platform flag
checkboxes, Cancel/Save and a "Remove all access" action. After "Add person" it moves focus to the
new row's platform menu through a marker attribute (the round-1 nit). `AccessScopeMenu` is built
on the existing `DropdownMenu` and `DropdownMenuCheckboxItem`, keeps the menu open while ticking,
and shows a summary: names for two or fewer, "3 of 5 platforms" beyond that.

## 6. Server-confirmed mutation and the adapter

`useSetMarketingAccessGrants` (`hooks/useMarketingAccess.ts`) is a React Query mutation that
declares no `meta.affects` because it writes no cache state. Its `onSettled` awaits
`invalidateAndWait` on the people key and the caller's own access key, so the row stays pending
until the list shows the server's state. That is the server-confirmed side of
`docs/apps/web/architecture/optimistic-ui.md`, and the PR adds an "Access managers" row to that
doc's table.

`MarketingAdSpendAccessManagerDialog` is now a thin wrapper around the shared dialog. It maps the
people view into the dialog's `{ scopeId, flags }` shape and the dialog's save input into the
`PUT` body, and exports the same name as before so existing mocks keep working. The old file was
384 lines; the adapter is 114 after round 1 and 92 after round 2. It also stopped taking the
dashboard's `platforms` prop, which is the *current user's visible* platforms, and loads every
active platform from its own `GET` instead.

One subtlety the code handles: `invalidateAndWait` also settles when the refetch fails or is
cancelled, so "the list was refreshed" cannot be inferred from it settling. Round 1 answered by
reading freshness from the query's own `dataUpdatedAt`. Review round 2 found that was still too
loose: a background fetch that started *before* the conflict could finish after it and make
`dataUpdatedAt` look fresh, so the notice could claim "review the latest access" while showing
state older than the other admin's change. The fix (`6cd81fb8`) gives the 409 path its own
refresh:

Source: apps/web/src/hooks/useMarketingAccess.ts:63-77 @ 389a0255
```ts
export async function refreshMarketingAccessPeople(client: QueryClient): Promise<boolean> {
  const queryKey = queryKeys.marketing.adSpend.accessGrants();
  await client.cancelQueries({ queryKey });
  try {
    await client.fetchQuery({
      queryKey,
      queryFn: fetchMarketingAccessPeople,
      staleTime: 0,
      retry: false,
    });
    return true;
  } catch {
    return false;
  }
}
```

`refreshMarketingAccessPeople` cancels anything in flight, runs its own `fetchQuery` with no
retry, and returns `true` only if *that* fetch succeeded. On a 409 the mutation rejects with
`AccessConflictError(refreshed)` from that result, `onSettled` skips the people key (already
fresh), and the dialog's Reload uses the same function. The adapter shrank accordingly: its
per-call timestamp comparison is gone.

## 7. Two small shared changes

- `PersonSearchSelect` gained optional `filters` and `onSelectEntry` props, additive only, so its
  six existing callers are unchanged. The first lets an adapter pass the directory's `status` and
  `department` filters; the second hands back the chosen directory entry so the draft row has a
  name and avatar without a second fetch. After any selection it returns focus to its toggle.
- `DropdownMenuCheckboxItem` accepts `checked="indeterminate"` and shows a minus
  (`aria-checked="mixed"`), so a partly ticked "Select all" reads correctly. Boolean callers are
  untouched, and three unit tests cover it.

## Why the pieces fit

The UI only ever sends a whole set and a token. The route only ever forwards them to one
function. The function serialises every writer on one key, checks the token under that key, and
writes inside one transaction. Each layer is small, and the one that had a hole, the lock, had it
at the *boundary between the RPC and everything else*, which is what [04-patterns.md](04-patterns.md)
is mostly about.
