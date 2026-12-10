# 02 — Design: move the trust boundary to the database

> **Note on provenance.** Like `01-problem.md`, this design was reconstructed after
> implementation. The rule requiring a written design before coding was introduced
> mid-feature. The alternatives below were the ones considered during implementation
> and review. They are recorded here so later readers can see why the simpler option
> won.

## The shape of the system

The AI Assistant follows the usual Control Hub request path. The browser never talks to
OpenAI and is not supposed to talk to the knowledge tables. A Next.js API route
authenticates the user, works out the user's role, and then uses the **service-role
client**, which bypasses RLS, to run retrieval on the user's behalf.

Illustrative (not from the repo):
```mermaid
flowchart LR
  subgraph Browser["Browser (untrusted)"]
    UI["UnifiedAIChat / ChatInterface"]
  end

  subgraph Next["Next.js server: apps/web"]
    Route["POST /api/ai/unified-chat<br/>POST /api/ai/chat"]
    Lib["_lib.ts<br/>getAuthedSupabase() -> user + role<br/>isAiChatRoleAllowed(role)<br/>getAllowedKnowledgeAccessLevels(role)"]
    Admin["getAdminClient()<br/>service_role, BYPASSRLS"]
  end

  subgraph DB["Supabase (Postgres 15 + pgvector + Storage)"]
    RPC["SECURITY DEFINER functions<br/>match_knowledge_embeddings<br/>match_query_cache / increment_cache_hit_count"]
    Tables["knowledge_sources<br/>knowledge_embeddings<br/>query_cache"]
    Bucket["Storage bucket ai-knowledge"]
  end

  LLM["OpenAI<br/>embeddings + chat"]

  UI -- "HTTPS + session cookie" --> Route
  Route --> Lib
  Lib --> Admin
  Admin -- "rpc(..., allowed_access_levels)" --> RPC
  RPC --> Tables
  Admin -- "upload / remove" --> Bucket
  Route -- "question + retrieved chunks" --> LLM

  UI -. "BEFORE: direct PostgREST with anon key + user JWT<br/>(tables, RPC, storage)" .-> DB
```

### Where the trust boundary sits

There are two boundaries. Before this work, only the first was enforced:

1. **The API route boundary** (`apps/web/src/app/api/ai/_lib.ts`). The route resolves the
   user with `getAuthedSupabase()` (lines 8-36), checks the role, and passes
   `getAllowedKnowledgeAccessLevels(role)` (lines 42-46) to retrieval. Everything after
   this runs with the service role, so the route is the only check on that path.
2. **The database boundary** (PostgREST + RLS + function grants). The dotted arrow in
   the diagram is the bypass. The anon key ships in the browser bundle by design, so any
   visitor can reach PostgREST directly. The database must therefore enforce, on its
   own, everything a browser role is allowed to do.

The design principle: **the database must deny browser roles anything the app does not
need them to have.** The app reads knowledge only through the service role, so browser
roles need nothing from the AI functions and the `ai-knowledge` bucket, and only the
`all`-level subset of the tables. Admin roles keep table reads for completeness, since
their pre-existing policy already allowed it.

## Options considered

### Option 1 (chosen for functions) — Revoke EXECUTE from browser roles

- **How:** `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated`, then
  `GRANT EXECUTE ... TO service_role` on all five functions. Drop the unused
  three-argument overload. Pin `search_path`.
- **Pros:** About 40 lines of SQL. No function bodies change, so there is no risk of
  breaking retrieval results. It removes the whole attack surface, including the cache
  and version functions, which have no notion of "user" at all. Simple to test: browser
  roles get SQLSTATE `42501`.
- **Cons:** The functions remain SECURITY DEFINER and still trust their
  `allowed_access_levels` argument. Safety now depends on only the server calling them,
  and on the server passing the right value. A future feature that wants to call
  retrieval from the browser would have to redesign it.
- **Verdict:** Chosen. It matches how the app actually works, and it is the least code.

### Option 2 — Enforce the role inside the SECURITY DEFINER functions

- **How:** Rewrite `match_knowledge_embeddings` to ignore its parameter and derive the
  allowed levels from `auth.uid()` via `user_has_any_role(...)`. Add similar checks to
  the cache and version functions.
- **Pros:** The function becomes safe to expose. The rule lives next to the data.
- **Cons:** When the server calls with the service role there is no user JWT, so
  `auth.uid()` is NULL. The function would need a service-role branch or a new
  `p_user_id` parameter, which is again caller-supplied. The cache has no user scope to
  check against. The version functions would need their own admin checks. It means more
  PL/pgSQL to maintain and review, and a body change to the hot retrieval function.
- **Why not:** It adds complexity to support a browser caller that does not exist.

### Option 3 — Switch the functions to SECURITY INVOKER and rely on table RLS

- **How:** `ALTER FUNCTION ... SECURITY INVOKER` so the function runs as the caller,
  and the (fixed) table policies filter its rows.
- **Pros:** One source of truth: the policies. The standard Supabase guidance for
  exposing functions.
- **Cons:** The app calls as `service_role`, which bypasses RLS, so the app path would
  behave exactly as before. The change only matters for browser callers, which should
  not exist. `match_query_cache` as invoker returns nothing to browser roles, since
  `query_cache` is service-role only, so it should be revoked anyway. Invoker mode puts
  an EXISTS policy check on each candidate row of a vector search. That performance cost
  is unmeasured. It changes function semantics in production for no current benefit.
- **Why not:** A larger behavior change with an unmeasured cost, and revoke is still
  needed for the cache and version functions.

### Option 4 — Leave the database alone and rely on app filtering

- **How:** The status quo. Keep the `allowed_access_levels` logic in `_lib.ts` and the
  super-admin flag.
- **Pros:** Zero work.
- **Cons:** PostgREST exposes the tables, RPCs and bucket directly, so app filtering
  does not protect them. It also contradicts `CLAUDE.md` ("RLS is the security
  boundary").
- **Why not:** It is the vulnerability.

### Option 5 (chosen for tables) — Narrow the authenticated policy, keep the admin policy

- **How:** Recreate `knowledge_sources_select_authenticated_policy` with
  `access_level = 'all'` added, and the embeddings policy with the same check on the
  parent source. Leave the existing `*_select_admin_all_policy` policies untouched.
  Because permissive policies OR together, admins still see everything.
- **Alternatives within this option:**
  - *One merged policy* (`... access_level = 'all' OR user_has_any_role(...)`). It is
    equivalent, but it means rewriting a policy that was already correct and reviewed.
  - *A RESTRICTIVE policy* requiring `access_level = 'all' OR admin`. Restrictive
    policies AND with every permissive policy, which is powerful but easy to get wrong
    for future policies on the table.
  - *`access_level IS DISTINCT FROM 'admin'`* (deny only `admin`). This would let NULL
    and any future unknown level through, so it fails open. Rejected in favor of
    allow-listing `'all'`.

### Option 6 (chosen for storage) — Drop the bucket read policy instead of scoping it

- **How:** `DROP POLICY "ai_knowledge_authenticated_select"` with no replacement.
  Supabase Storage denies any operation that no policy allows, so client roles lose
  direct reads, signed URLs and listing.
- **Alternative:** A scoped policy that joins `storage.objects.name` to
  `knowledge_sources.file_path` and checks `access_level`.
- **Why not the alternative:** No client code reads the bucket. The upload route writes
  and removes through the service role and processes the uploaded bytes directly
  (`apps/web/src/app/api/ai/sources/upload/route.ts:105-158`). A join policy would be
  code that serves no caller and would need its own tests.

## Comparison

Ratings are relative across the options for this feature.

| Criterion | 1. Revoke EXECUTE | 2. Role check in definer | 3. SECURITY INVOKER | 4. App-only | 5+6. Narrow policies, drop bucket read |
| --- | --- | --- | --- | --- | --- |
| Complexity | Low (grants only) | High (PL/pgSQL branches) | Medium | None | Low (policies only) |
| Reliability (risk of breaking chat) | Very low: bodies unchanged | Medium: hot-path rewrite | Low for app (service role bypasses) | n/a | Very low: app uses service role |
| Cost | None | None | None | None | None |
| Performance | No change | Small per-call role lookup | Possible per-row EXISTS on vector search (unmeasured) | No change | No change on app path; EXISTS on direct client reads |
| Security | Removes all browser access to definer functions | Safe if every branch is right | Safe for browser callers; cache and version still need revoke | Vulnerable | Enforces access level at the DB; bucket server-only |
| Maintainability | High: declarative | Low: logic split between app and SQL | Medium | Misleading | High: declarative, matches app |

The chosen combination is **1 + 5 + 6**.

## Implementation steps, in order

1. **Inventory every reader.** Search for every read of the two tables, the five
   functions and the bucket. Confirm they all use `getAdminClient()` (see
   `01-problem.md` "Assumptions"). If any user-session read existed, the policy change
   would have broken it.
2. **Fix A: write the failing test.** `tests/rls/ai-rpc-execute.rls.test.ts`. Run it on
   the local stack with the old grants: 5 failures.
3. **Fix A: write the migration.** `20261210000001_restrict_ai_rpc_execute.sql`.
   Regenerate types so the dropped overload disappears from
   `packages/database/src/database.types.ts`. Apply with `pnpm db:migrate:local`. Test:
   8/8.
4. **Fix B in parallel: write the failing test.**
   `tests/rls/knowledge-access-level.rls.test.ts`. First round: 2 failures on the old
   policies.
5. **Fix B: write the migration.** `20261210000002_knowledge_access_level_rls.sql`.
   First round: 4/4 green.
6. **Security review, separately for each PR** (Codex). Fold in the should-fixes: the
   version functions in Fix A, plus inactive, deleted and NULL-level fixtures and
   admin/super-admin bucket denial in Fix B. Final Fix B: 4 red / 2 green on the old
   schema, 6/6 on the new.
7. **Merge Fix A, release it to production, and verify read-only** (signed-out RPC call
   gets 401).
8. **Merge `origin/main` into Fix B**, resolve the CHANGELOG conflict, rerun the full
   `test:rls` (157/157), then release Fix B after the release gates: the production
   dry run listed only `20261210000002`, so it was pushed, then merged after CI.

### Why two PRs

Both PRs fall in the same risk class from `.github/agents/README.md` "Split PRs by risk
class" ("migrations, RLS or storage policies"), so that rule did not force a split. The
split was made for other reasons:

- **Different attack surfaces and urgency.** Fix A closed a hole open to **signed-out**
  callers (anon EXECUTE). Fix B closed holes open to **signed-in** users. Fix A was
  smaller and more urgent, and it could ship without waiting on Fix B's storage
  questions.
- **Independent objects.** Fix A touches functions only. Fix B touches policies only.
  Neither migration depends on the other, so they could be built in parallel worktrees
  and reviewed separately.
- **Smaller review units.** Each security review looked at one mechanism: grants or
  policies.

The cost of the split showed up in testing (see `adr.md`). Fix B's first test also
checked the RPC, but CI runs `test:rls` against `main`'s schema, so that test would fail
in Fix B until Fix A merged. RPC coverage was therefore kept only in Fix A's test.

## Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| A policy or grant change breaks a code path that used the user-session client | Step 1 inventory. Full `test:rls` (157/157) and AI route tests (20/20) after the change. |
| `DROP POLICY` / `REVOKE` waits behind long-running queries on a busy production table and blocks other traffic | `SET LOCAL lock_timeout = '5s'` in both migrations, so the push fails fast instead of queueing |
| SECURITY DEFINER functions bypass the new table policies | Fix A revokes browser EXECUTE. The two fixes must ship together to be complete. Review confirmed this when it raised the RPC path against Fix B. |
| A definer function resolves an unqualified name through a schema an attacker can write to | `ALTER FUNCTION ... SET search_path = public, extensions`. Browser roles have no CREATE on either schema (checked locally). |
| NULL or unexpected `access_level` values | Allow-list `access_level = 'all'`. NULL fails closed. A test fixture covers it. |
| Parallel PRs drift: CI for B runs against a `main` without A | Keep each PR's tests limited to its own migration (the RPC test was dropped from B) |
| Shared local database out of sync with a worktree | Temporarily copied Fix A's file into B's worktree for `pnpm db:migrate:local`, then removed it, without `migration repair` (see `adr.md`) |
| Production differs from migrations (dashboard-created objects) | Listed as a follow-up: the `knowledge-documents` bucket |
| Generated types still advertise the dropped overload | Types regenerated in Fix A, and the overload removed |
