# 04 — Patterns

Each pattern has two parts. **In general** links to the shared
[pattern catalog](../patterns/README.md), which explains each pattern once for every study.
**In this feature** ties it to the code in PRs #62 and #63.

---

## 1. Least-privilege function grants

#### In general

See the catalog: [Least-privilege function grants](../patterns/least-privilege-function-grants.md).

#### In this feature

- **Where:** `supabase/migrations/20261210000001_restrict_ai_rpc_execute.sql:13-33`
  revokes from `PUBLIC, anon, authenticated` and grants to `service_role`.
- **Why it fits:** the only caller is the server
  (`apps/web/src/app/api/ai/chat/route.ts:101,113,184`, all through `getAdminClient()`).
  Browser roles needed nothing.
- **What fails without it:** a signed-out visitor could call
  `match_knowledge_embeddings` with `allowed_access_levels: ['all','admin']`, read cached
  answers through `match_query_cache`, read a source's version history, including editor
  emails (`20260227000011_add_knowledge_audit_log.sql:167`), or restore an old version.
  Fixing the table policies alone (Fix B) would not have stopped any of this, because
  the functions run as `postgres`, which bypasses RLS.

---

## 2. Pin `search_path` on SECURITY DEFINER functions

#### In general

See the catalog: [Pin `search_path` on SECURITY DEFINER functions](../patterns/pin-search-path-on-security-definer-functions.md).

#### In this feature

- **Where:** `supabase/migrations/20261210000001_restrict_ai_rpc_execute.sql:35-44`.
- **Why it fits:** none of the five functions had a pinned path (for example
  `20260319000001_return_source_title_from_embeddings.sql:46` ends with only
  `LANGUAGE plpgsql SECURITY DEFINER STABLE`). Pinning to `public, extensions` avoided
  rewriting function bodies. On the local stack, `anon` and `authenticated` have no
  CREATE on either schema.
- **What fails without it:** today, nothing directly, since browser roles also lost
  EXECUTE and cannot create objects in those schemas. The pin is a second layer in case
  either of those changes. Supabase's linter flags unpinned definer functions as a
  warning.

---

## 3. Defense in depth: enforce the rule in the database *and* the app

#### In general

See the catalog: [Defense in depth: enforce access in the database and the app](../patterns/defense-in-depth-authorization.md).

#### In this feature

- **Where:** the app rule is `apps/web/src/app/api/ai/_lib.ts:42-46` (admin and
  super_admin get `['all','admin']`, everyone else `['all']`). The database rule is now
  `supabase/migrations/20261210000002_knowledge_access_level_rls.sql:22-46` together with
  the unchanged admin policies at
  `20260221000011_create_knowledge_tables.sql:98-105,155-162`.
- **Why it fits:** PostgREST exposes the tables to every browser with the anon key. The
  app's filter protected only the app's own path.
- **What fails without it:** the super-admin-only flag
  (`apps/web/src/lib/ai/chat-access.ts:1-4`) was the only thing standing between
  employees and admin-only documents, and it only gated the Next.js routes, not
  PostgREST.

---

## 4. Fail-closed defaults (allow-list, not deny-list)

#### In general

See the catalog: [Fail-closed defaults](../patterns/fail-closed-defaults.md).

#### In this feature

- **Where:** `access_level = 'all'` in
  `supabase/migrations/20261210000002_knowledge_access_level_rls.sql:30,44`. In the app,
  `getAllowedKnowledgeAccessLevels` returns `['all']` for any unknown role
  (`apps/web/src/app/api/ai/_lib.ts:42-46`). The release flag only opens when set to the
  exact string `'false'` (`apps/web/src/lib/ai/chat-access.ts:3`).
- **Why it fits:** `access_level` is nullable
  (`20260311000001_add_knowledge_sources_columns.sql:23`, default `'all'` but no
  `NOT NULL`). A NULL row is hidden from non-admins, and the `nullLevel` fixture proves
  it (`tests/rls/knowledge-access-level.rls.test.ts:38`).
- **What fails without it:** with `access_level <> 'admin'`, a future level such as
  `'hr'` would become visible to every employee the day it was introduced.

---

## 5. Red-green security tests

#### In general

See the catalog: [Red-green security tests](../patterns/red-green-security-tests.md).

#### In this feature

- **Where:** `tests/rls/ai-rpc-execute.rls.test.ts:67-87` (error code `42501` for
  browser roles, plus a service-role non-regression case) and
  `tests/rls/knowledge-access-level.rls.test.ts:110-145` (exact ID sets per role, and
  storage denial through three read paths).
- **Why it fits:** both migrations change only grants and policies. A wrong role name or
  a typo would produce no error at migration time. Only a behavioral test catches it.
- **Measured red/green:** Fix A was 5 failed on the old grants, then 8/8. Fix B's first
  round was 2 failed, then 4/4. After review, Fix B was 4 failed / 2 passed, then 6/6
  (see `05-testing.md`).
- **What fails without it:** the first Fix B test round did not cover NULL, inactive or
  deleted sources, or admin storage denial. The red run after review showed the old
  policy exposed the NULL-level source to employees too. That case would have gone
  unproven.

---

## 6. Server-only storage bucket

#### In general

See the catalog: [Server-only storage bucket](../patterns/server-only-storage-bucket.md).

#### In this feature

- **Where:** `supabase/migrations/20261210000002_knowledge_access_level_rls.sql:48` drops
  `ai_knowledge_authenticated_select` with no replacement. The only reader and writer is
  `apps/web/src/app/api/ai/sources/upload/route.ts:105-158`, through the service role.
- **Why it fits:** no client code read the bucket, so a scoped policy would have been
  code with no caller. The repo had already applied the same pattern to another bucket
  (CHANGELOG, "Project documentation storage is server-only", `20261209000006`).
- **What fails without it:** any signed-in user could download admin-only source files,
  and could mint a signed URL that keeps working outside the app.

---

## 7. Service role only behind an explicit server-side check

#### In general

See the catalog: [Service role only behind explicit authorization](../patterns/service-role-behind-explicit-authorization.md).

#### In this feature

- **Where:** every AI route resolves the user via `getAuthedSupabase()`
  (`apps/web/src/app/api/ai/_lib.ts:8-36`) before `getAdminClient()`. For example,
  `apps/web/src/app/api/ai/sources/route.ts:30-38` returns 403 for non-admins before
  creating the admin client at line 59. The chat route checks the release flag and
  derives the access levels (`chat/route.ts:276-289`) before line 340.
- **Why it fits:** vector retrieval through a SECURITY DEFINER function is faster to
  call as one RPC, and the cache table is service-role only by design
  (`20260311000003_create_query_cache.sql:43-51`).
- **What fails without it:** see the legacy chat endpoint in `06-results.md`. It writes
  to `ai_messages` with the service role for any `conversationId` it receives
  (`chat/route.ts:450-471`), without checking ownership, which the RLS insert policy
  (`20260312000003_create_ai_conversations.sql:81-90`) would have enforced.

---

## 8. Split parallel PRs by attack surface

#### In general

See the catalog: [Split PRs by risk class](../patterns/split-prs-by-risk-class.md).

#### In this feature

- **Where:** PR #62 (functions, `20261210000001`) and PR #63 (policies,
  `20261210000002`) were built in separate worktrees.
- **Why it fits:** #62 closed a signed-out hole and was ready first. #63 needed storage
  decisions. Both are in the same README risk class, so the split was by urgency and
  surface, not mandated by that rule.
- **What it cost:** #63's first RPC test had to be dropped (CI would have failed until
  #62 merged). The shared local database also needed a temporary copy of #62's
  migration (see `adr.md`).

---

## 9. Security review as a separate agent lane

#### In general

See the catalog: [Security review as a separate agent lane](../patterns/independent-security-review.md).

#### In this feature

- **Where:** Codex reviewed both PRs. On #62 it found no blockers. Its should-fixes
  added the two version functions and the migration-level `search_path` (commit
  `c1c8aa9f`). On #63 it reported a blocker: the retrieval RPC still let an employee get
  admin chunks. That was already fixed by #62, because the review compared against a
  `main` from before #62 merged. Its should-fixes added the NULL, inactive and deleted
  fixtures and admin storage denial (commit `e4e7e78d`).
- **Why it fits:** the author of #63 was focused on table policies. The reviewer looked
  at the whole read surface and correctly pointed out that SECURITY DEFINER functions
  bypass table RLS. That was the key insight of the feature, even though the finding
  was stale.

---

## 10. AI: access-scoped retrieval and grounded citations in RAG

#### In general

See the catalog: [Access-scoped retrieval and grounded citations in RAG](../patterns/access-scoped-rag-retrieval.md).

#### In this feature

- **Where:** retrieval filters by `ks.access_level = ANY(allowed_access_levels)`
  (`20260319000001_return_source_title_from_embeddings.sql:41`), with levels from
  `_lib.ts:42-46`. The system prompt requires answers only from context, with numbered
  citations (`chat/route.ts:24,30`). Citations are built from the retrieved chunks
  (`chat/route.ts:241-250`).
- **Why it fits / limit:** the filter is a caller-supplied parameter, so it holds only
  because Fix A made the function server-only. Moving the scope into the database
  (Option 2 or 3 in `02-design.md`) remains possible later.

---

## 11. AI: scope the semantic cache like the data it caches (anti-pattern found)

#### In general

See the catalog: [Scope the semantic cache like the data it caches](../patterns/scope-semantic-cache-by-access.md).

#### In this feature

- **Where:** `query_cache` has no user or role column
  (`20260311000003_create_query_cache.sql:9-19`). `match_query_cache` matches on
  embedding similarity alone (lines 65-91). The app's gate checks only cited sources
  (`chat/route.ts:121-151`). The cached response is written with the first asker's
  history in the prompt (`chat/route.ts:440-448,545-549`).
- **Status:** not fixed by #62 or #63. Listed as a follow-up in `06-results.md`.

---

## 12. AI: trace and log hygiene

#### In general

See the catalog: [Counts-only logging and trace hygiene](../patterns/counts-only-logging-and-trace-hygiene.md).

#### In this feature

- **Where:** when `LANGWATCH_API_KEY` is set (`apps/web/src/instrumentation.ts:4`), the
  chat route records the question (`chat/route.ts:318`), retrieved chunk text
  (`chat/route.ts:225-230,407-410`), the full prompt, including context and history
  (`chat/route.ts:489`), and the answer (`chat/route.ts:528,587`).
- **Status:** not changed by #62 or #63. Whether production sets the key is an open
  question (`01-problem.md`).

---

## 13. Fail fast on production DDL locks

#### In general

See the catalog: [Fail fast on production DDL locks](../patterns/fail-fast-ddl-locks.md).

#### In this feature

- **Where:** `SET LOCAL lock_timeout = '5s';` at
  `supabase/migrations/20261210000001_restrict_ai_rpc_execute.sql:6` and
  `supabase/migrations/20261210000002_knowledge_access_level_rls.sql:20`.
- **Why it fits:** both migrations target tables and functions on the live chat path.
  The repo adopted this line after an earlier security review
  (`docs/features/audit-logs-insert-policy/plan.md:30`).
