# 04 · Patterns

Each pattern has two parts. **In general** links to the shared
[pattern catalog](../patterns/README.md), which explains each pattern once for every study.
**In this feature** ties it to this feature's code. Patterns 3 and 4 are **new to the catalog with
this study**. The second half of the file, "Lessons from building the manager", holds six lessons
that are specific to this feature and are not catalog patterns; where one builds on a catalog
page, it links it.

---

### 1. Compare-and-set update, as a version token

#### In general

See the catalog: [Compare-and-set update](../patterns/compare-and-set-update.md).

#### In this feature

- **Where:** `set_marketing_access_grants` (version check, migration lines 243-260);
  `computeMarketingAccessVersion` in `_people.ts`; `expectedVersion` in the `PUT` schema;
  `RowEdit.baseVersion` in `AccessManagerDialog.tsx`.
- **Why it fits:** the catalog page's guard is a field in a `WHERE` clause on one row. A person's
  access is several rows, so there is no single field to compare. The guard becomes a *derived*
  token: the md5 of the person's in-domain rows. The admin sends back the token they loaded, the
  function recomputes it under the lock, and a mismatch writes nothing and returns `stale`.
  Folding the grant **ids** into the token means a change that only swaps which row holds a grant,
  or collapses a duplicate, still moves it.
- **What fails without it:** a whole-set save built from a stale screen silently undoes another
  admin's change, and the audit row claims the stale save was the intended state.

---

### 2. Lock, then re-check under the lock

#### In general

See the catalog: [Lock, then re-check under the lock](../patterns/lock-then-recheck.md).

#### In this feature

- **Where:** `pg_advisory_xact_lock(hashtextextended('marketing_access_grants:' || user_id, 0))` in
  the RPC (migration line 239); the version read that follows it (lines 245-256).
- **Why it fits:** the check ("the person still has the state the admin loaded") and the act (the
  writes) must see the same state. The function takes a per-person lock first, then re-reads the
  version. A save that waited for another sees the committed result of the one before it and is
  refused as stale. The page's advice to use `FOR UPDATE` row locks does not fit here: the set can
  *insert* rows, and there is no row to lock for a platform the person does not yet have. An
  advisory lock keyed on the person covers the inserts too.
- **What fails without it:** two parallel saves with the same version both pass the check; the
  second overwrites the first. A test holds the lock from a third session so both calls are
  provably in flight before either reads, then asserts exactly one success and one `stale`.

---

### 3. Serialise every writer with a row-trigger lock *(new)*

#### In general

See the catalog: [Serialise every writer with a row-trigger lock](../patterns/serialise-every-writer-with-a-row-trigger-lock.md).

#### In this feature

- **Where:** `marketing_access_grants_person_lock()` and
  `trg_marketing_access_grants_person_lock` in the migration (lines 123-157); the deleted `POST`
  and `DELETE` in `route.ts`; the mixed-writer test in
  `tests/rls/marketing-access-grants-set.rls.test.ts:360`.
- **Why it fits:** an advisory lock only serialises code that asks for it. The first design asked
  in the RPC alone, so an admin writing the table directly through PostgREST (RLS allows it)
  could commit in the window between the RPC's version check and its writes. A `BEFORE` row
  trigger takes the *same* key, so there is no way to write a person's grants without queueing
  behind an in-progress save.
- **What fails without it:** the failure was found in review round 1 and then reproduced: a revoke
  and a save race, both report success, and the revoked grant is active again.
  See [lesson 1](#1-a-lock-the-function-takes-protects-the-function-not-the-table).

---

### 4. Keyset paging for stable reads *(new)*

#### In general

See the catalog: [Keyset paging for stable reads](../patterns/keyset-paging-for-stable-reads.md).

#### In this feature

- **Where:** `loadActiveGrantRows` in `apps/web/src/app/api/marketing/access-grants/_people.ts`;
  the "skips no grant when a row on an earlier page is revoked between requests" case in
  `tests/api/marketing-access-people.test.ts`.
- **Why it fits:** the people view reads every active grant in pages of 1,000, because PostgREST
  stops there. Offset paging was the round-1 shape and review round 2 found its flaw: revoking a
  row that an earlier page already returned shifts every later row up by one and page 2 skips a
  row. The version token for that person then disagrees with the database. Ordering by `id` and
  asking for `id > <last id seen>` does not move when other rows disappear.
- **What fails without it:** an admin who loads the dialog while another admin is revoking sees a
  person with a grant missing, and their next save is refused as stale for a reason they cannot
  see.

---

### 5. Fail fast on production DDL locks

#### In general

See the catalog: [Fail fast on production DDL locks](../patterns/fail-fast-ddl-locks.md).

#### In this feature

- **Where:** `SET LOCAL lock_timeout = '5s'` and `LOCK TABLE ... SHARE ROW EXCLUSIVE MODE` at the
  top of the migration (lines 42-52).
- **Why it fits:** the migration deliberately takes a strong lock for its dedupe (see lesson 2),
  so it must not wait forever for it. If a long write holds the table, the push aborts after five
  seconds and can be retried at a quieter moment. `SHARE ROW EXCLUSIVE` still allows reads, so the
  Ad Spend page keeps loading while the dedupe runs.
- **What fails without it:** a migration waiting on a lock queues every grants query behind it.

---

### 6. Least-privilege function grants

#### In general

See the catalog: [Least-privilege function grants](../patterns/least-privilege-function-grants.md).

#### In this feature

- **Where:** `REVOKE ALL ... FROM PUBLIC`, `FROM anon` and `GRANT EXECUTE ... TO authenticated` on
  both new functions (migration lines 150-151 and 483-485); `search_path = public, pg_temp` on
  both.
- **Why it fits:** creating a function in `public` publishes it at `/rpc/` the moment the
  migration runs. This function is `SECURITY INVOKER`, so RLS would still refuse a non-admin, but
  the pattern is cheap and its test is exact: `has_function_privilege('anon', ..., 'EXECUTE')` is
  false and `authenticated` is true.
- **What fails without it:** the function stays executable by every role that inherits `PUBLIC`,
  which for a function in `public` means an API endpoint nobody decided to publish.

---

### 7. Defense in depth: enforce access in the database and the app

#### In general

See the catalog: [Defense in depth: enforce access in the database and the app](../patterns/defense-in-depth-authorization.md).

#### In this feature

- **Where:** the route's `isMarketingAdmin` check; the RPC's `user_has_any_role` check; the RLS
  policies on `marketing_access_grants`; the grant to `authenticated` only.
- **Why it fits:** three layers say the same thing. The route returns 403 before touching data.
  The function raises `42501` for a non-admin. RLS refuses the underlying writes anyway. A test at
  each level proves its layer: route tests for 401/403, RLS tests for employee and associate
  `42501` with nothing written, and the real-stack spec for the employee's `PUT` returning 403.
- **What fails without it:** a change to any single layer (a route refactor, a policy edit) would
  be the whole boundary.

---

### 8. Service role only behind explicit authorization

#### In general

See the catalog: [Service role only behind explicit authorization](../patterns/service-role-behind-explicit-authorization.md).

#### In this feature

- **Where:** `GET` in `route.ts` (admin check, then `loadMarketingAccessPeople(auth.supabaseAdmin)`);
  `PUT` (RLS-scoped `auth.supabase` for the RPC).
- **Why it fits:** the old route did **all** its writes through the admin client after a role
  check. The new one keeps the admin client for reading the people view (profiles from `users` and
  `employee_directory`), and only after the role check. Every write goes through the RLS-scoped
  client, so the policies and the audit trigger see the real admin.
- **What fails without it:** the actor in the audit trail was NULL under the old path. That is
  exactly the evidence you want in an access change and exactly what service-role writes lose.

---

### 9. Schema-first validation at every boundary

#### In general

See the catalog: [Schema-first validation at every boundary](../patterns/schema-first-validation.md).

#### In this feature

- **Where:** `setGrantsSchema` in `route.ts` (`.strict()` on the body and every grant, UUIDs
  lowercased, `expectedVersion` a 32-character hex token, at most 100 unique grants);
  `setGrantsResultSchema` for the RPC's reply; the shape checks inside the RPC (migration lines
  187-236).
- **Why it fits:** the same rules are written twice on purpose, once for the HTTP boundary and once
  for the database function, because the function is also reachable directly through `/rpc/`. The
  RPC's reply is parsed too: a result that is not a known shape becomes a generic 500 rather than
  being trusted. Round 1 tightened both sides: UUIDs lowercase before the duplicate check (so
  `A…` and `a…` are one platform), and the function rejects unknown keys and checks the array type
  before its length.
- **What fails without it:** the same platform sent in two cases bypasses the duplicate check and
  hits the unique index instead; a non-array body makes `jsonb_array_length` raise a raw error.

---

### 10. Red-green security tests

#### In general

See the catalog: [Red-green security tests](../patterns/red-green-security-tests.md).

#### In this feature

- **Where:** the mixed-writer race in `tests/rls/marketing-access-grants-set.rls.test.ts:360`;
  the `SET_GRANTS_RPC` override at the top of that file.
- **Why it fits:** the race test was written against the fix's absence. With the person-lock
  trigger disabled, both writers succeed and the revoked grant comes back (red). With the trigger
  installed, the test passes (green): either the revoke lands after the save, or one side is
  aborted loudly. The file also lets a test target a mutant copy of the function through an
  environment variable, so a check can be shown to fail against deliberately wrong code.
- **What fails without it:** a race test that has never failed may be racing nothing, for
  instance because the two writers never overlap.

---

### 11. Security review as a separate agent lane

#### In general

See the catalog: [Security review as a separate agent lane](../patterns/independent-security-review.md).

#### In this feature

- **Where:** review round 1 on the PR (see [05-testing.md](05-testing.md)).
- **What it caught:** both Blockers, and the same two came from *both* Codex reviewers (the code
  reviewer and the security reviewer) working independently: a data race in the migration's own
  dedupe, and writers that bypassed the lock. The implementer's tests covered the RPC; neither
  hole was in the RPC. Two independent finds of the same defects is itself evidence they were real.

---

### 12. Split PRs by risk class

#### In general

See the catalog: [Split PRs by risk class](../patterns/split-prs-by-risk-class.md).

#### In this feature

- **Where:** the plan's PR split: PR1 (shared component, Ad Spend, migration), PR2 (single-scope
  features, UI only), PR3 (UHP and CRM, a second migration), PR4 (PA Tasks).
- **Why it fits:** PR1 is the only one that combines a migration, an RPC, concurrency and a new
  mutation design, so it takes the heavier review. PR2 is adapters over existing APIs and needs
  only a code review. Building the shared component on the hardest shape (multi-scope with flags)
  means the later PRs fit it without reworking it.

---

### 13. Soft versus hard validation

#### In general

See the catalog: [Soft versus hard validation](../patterns/soft-vs-hard-validation.md).

#### In this feature

- **Where:** `legacyEmptyScopes` and `saveBlockReason` in `access-manager-model.ts`;
  `empty_permissions` in the RPC.
- **Why it fits:** a scope with both flags off is two different things. A *new or edited* one is a
  certain mistake (it grants nothing), so it is a hard block with the platform's name in the
  message, enforced in the UI and again in the RPC. An *untouched legacy* one is a possible fact
  the admin did not create, so it is flagged amber ("No permissions") and saves back unchanged.
- **What fails without it:** blocking the legacy row would make an unrelated edit impossible on
  that person; silently "fixing" it would change stored data the admin never saw.

---

### 14. Counts-only logging and trace hygiene

#### In general

See the catalog: [Counts-only logging and trace hygiene](../patterns/counts-only-logging-and-trace-hygiene.md).

#### In this feature

- **Where:** `internalErrorResponse(event, { code })` calls in `route.ts`; the audit `metadata` in
  the RPC; the "nothing personal reaches console.error" test group.
- **Why it fits:** the audit row records scope ids and booleans, never names or emails, and a test
  walks every leaf of the metadata and asserts each is a UUID, a boolean or an integer. The route
  logs a fixed event name and a SQLSTATE and nothing else; five tests cover the RPC failure, an
  unexpected result, an unknown error string, a thrown handler and the GET path.
- **What fails without it:** an access change is the kind of event whose log line tempts someone to
  include the person's name.

---

## Lessons from building the manager

Six lessons from the review rounds and the browser specs. The fixtures and examples are fictional.

### 1. A lock the function takes protects the function, not the table

- **What happened:** the first design serialised saves by taking an advisory lock inside
  `set_marketing_access_grants`. Every test the implementer wrote went through the function, and
  they passed. Both Codex reviewers independently pointed out that the table is also writable by
  other routes: an admin can `UPDATE` it through PostgREST, and maintenance code can write it.
  Sequence: the RPC takes the lock and passes its version check; a direct revoke of Alex Rivera's
  TikTok grant then commits; the RPC's remaining statements run. Its "added platforms" step
  asks "does the person have an active row for each requested platform?", finds none for TikTok,
  and inserts one. Both writers report success and the revoked access is back.
- **What fixed it:** the rule moved from the function to the **table**. A `BEFORE INSERT OR UPDATE
  OR DELETE ... FOR EACH ROW` trigger takes the same advisory lock, so any writer queues behind a
  save in progress. The unused per-platform `POST`/`DELETE` were removed so no remaining route
  writes around the function. A race test was written first and shown to fail with the trigger
  disabled.
- **Takeaway:** ask who else can write the rows, not only who calls the function. A guard that
  lives where the caller is can be walked around; put it where the data is. This is the shape the
  new catalog page describes.

### 2. A multi-statement data fix needs the lock before it reads

- **What happened:** the migration's dedupe computes merged flags in one statement and
  soft-deletes duplicate rows in another. Between them, a concurrent grant insert or flag change
  could land. A duplicate soft-deleted without its flags being merged would take someone's submit
  access with it; a new duplicate would make the index build fail. Both Codex reviewers raised it.
- **What fixed it:** `LOCK TABLE ... IN SHARE ROW EXCLUSIVE MODE` as the first statement after
  `lock_timeout`, held until `COMMIT`, after the index and the trigger exist. It blocks writers
  and allows reads, so the page keeps working during the (short) dedupe.
- **Takeaway:** "it runs in one transaction" is not "nothing else can run". Read Committed lets
  other transactions commit between your statements. If a data fix reads, decides and then writes,
  take the lock before the first read, and set a `lock_timeout` so waiting for it can't stall the
  app.

### 3. A committed write must never be reported as a failure

- **What happened:** after a successful RPC call the route re-read the person's profile for the
  response. A failure in that read threw, the handler returned 500, and the admin saw "save
  failed" for a save that had committed. Retrying would then hit `stale`.
- **What fixed it:** the RPC's own result is the receipt (`version`, `grants`). The profile read is
  best effort: if it fails the response is still 200 with `person: null`, and the failure is
  logged by code only. Tests assert the receipt is built from what the RPC committed, and that a
  failed re-read keeps the 200.
- **Takeaway:** after the commit, nothing may turn the outcome into a failure. Split "what
  happened" from "what to display".

### 4. Pin what the admin saw

- **What happened:** the build already pinned each *row edit* to the version and loaded state it
  started from (the tracker records why: a list refetch caused by another row's save must not
  change what this row sends). The gap review round 1 found (S3) was the **remove confirmation**:
  it read the live version when the admin confirmed, so a refresh while the prompt was open could
  make "Remove" remove access the admin had not seen.
- **What fixed it:** `ConfirmState` now holds the person and the version shown when the prompt
  opened, and confirming sends that version. A test opens the prompt, refreshes the list
  underneath it and asserts the `PUT` carries the version from when the prompt opened. The row
  edits keep their own pin (`RowEdit.baseVersion`, `baseLoaded`).
- **Takeaway:** when a destructive request depends on what the user saw, capture it when they saw
  it. An optimistic-concurrency token only protects a user if it is the one *they* were looking at.

### 5. Wait for a signal, not a retry loop (the hydration lesson)

- **What happened:** the first e2e run failed on the very first click. The page is server-rendered,
  so the "Grant Access" button is visible before React hydrates, and a click before hydration is
  dropped. The dialog never opened; the spec's own measurement is that it stayed closed for 120
  seconds. The quick answer was a loop that retried the click until the dialog appeared. That would
  have passed, and it would have hidden what was wrong: a retry loop cannot tell a product bug
  from a timing one, because it treats both as "try again".
- **What fixed it:** a retry loop was replaced by waiting on a concrete post-hydration event. The
  dashboard's own data fetch only runs after hydration, so the spec waits for that response and
  then clicks once:

Source: e2e/integration/access-manager-ad-spend.spec.ts:201-210 @ 389a0255
```ts
    // The page is server-rendered, so "Grant Access" is visible before React hydrates, and a
    // click before hydration is dropped (measured: the dialog stays closed for 120 s). The
    // dashboard's own data fetch only runs after hydration, so wait for it, then click once.
    const hydrated = page.waitForResponse(
      (res) => res.url().includes('/api/marketing/ad-spend?period=') && res.status() === 200,
      { timeout: 120_000 }
    );
    await page.goto('/admin/marketing/ad-spend', { waitUntil: 'domcontentloaded' });
    await hydrated;
    await page.getByRole('button', { name: 'Grant Access' }).click();
```

  The ui-mocked spec does the same in an `openManager` helper that every test calls. (The retry
  loop was a draft; it did not reach a commit, so this account is the verifier lane's, and the
  commit messages record only the fix: "Waits for the page's post-hydration fetch before
  clicking".)
- **Takeaway:** when a UI step fails once and works on retry, find the signal that says the page
  is ready and wait for it. A retry loop turns a race into a flake and removes the failure that
  was trying to tell you something. Pick a signal that is a *consequence* of readiness (a fetch
  that only runs after hydration), not a delay.

### 6. Check each guard in its own statement

- **What happened:** review round 1 (S6) asked the RPC to reject unknown keys and non-object
  elements, and to check the array's type before its length. The reason is in the migration's own
  comment: SQL does not promise `OR` evaluates left to right, so a check that is only safe after
  another held (`jsonb_array_length` needs an array) can run first and raise a raw error instead of
  returning `invalid_request`.
- **What fixed it:** each check is its own statement, in dependency order: the array's type, then
  its length, then element type, then keys, then values. An early `RETURN` means a later check
  never sees a value an earlier one rejected. This is the lesson the multi-turn feature's NULL-safe
  validator taught ([ADR](../2026-12-12-unified-rag-multiturn/adr.md)), applied to a new function.
- **Takeaway:** in SQL, write validation as a sequence of early returns, not a single boolean
  expression, whenever one clause is only safe if another already held.
