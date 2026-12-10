# 04 — Patterns

Each pattern has two parts. **In general** is self-contained and could move to a shared
catalog. **In this feature** ties it to the code in PRs #62 and #63.

---

## 1. Least-privilege function grants

#### In general

Grant EXECUTE on a database function only to the roles that need to call it, and revoke
the defaults. Postgres grants EXECUTE on every new function to `PUBLIC`, and platforms
such as Supabase add direct grants to their API roles. An exposed function therefore
becomes part of your public API the moment you create it. This matters most for
SECURITY DEFINER functions, which run with the owner's rights and can bypass row-level
security.

**When not to use:** when a function really is meant to be called by end users, for
example a helper used inside RLS policies, or an RPC designed for browser clients. Then
make the function safe for any caller (SECURITY INVOKER, or internal checks on
`auth.uid()`) instead of hiding it.

**References:**
- PostgreSQL, privileges and default `PUBLIC` grants: https://www.postgresql.org/docs/15/ddl-priv.html
- PostgreSQL, `GRANT`: https://www.postgresql.org/docs/15/sql-grant.html
- PostgreSQL, "Writing SECURITY DEFINER Functions Safely": https://www.postgresql.org/docs/15/sql-createfunction.html
- OWASP Authorization Cheat Sheet ("Enforce Least Privileges"): https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html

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

A SECURITY DEFINER function resolves unqualified names through `search_path`. If that
path comes from the caller and includes a schema the caller can write to, the caller can
shadow a table, function or operator and have it run with the owner's privileges. Pin
the path with `ALTER FUNCTION ... SET search_path = ...` to schemas untrusted roles cannot
write to, or to `''` with fully qualified names everywhere.

**When not to use:** a SECURITY INVOKER function that deliberately resolves names in the
caller's context. That is rare and usually better done explicitly.

**References:**
- PostgreSQL, `CREATE FUNCTION` (SECURITY DEFINER section): https://www.postgresql.org/docs/15/sql-createfunction.html
- Supabase, database functions ("Security definer vs invoker"): https://supabase.com/docs/guides/database/functions
- Supabase linter, `0011_function_search_path_mutable`: https://supabase.com/docs/guides/database/database-linter?lint=0011_function_search_path_mutable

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

Enforce an authorization rule in more than one layer, so a mistake in one layer does
not expose data. In a typical web stack the app layer gives good errors and context, and
the database layer (row-level security) is the backstop that also covers clients that
bypass the app. Both layers must encode the **same** rule, which is the main
maintenance cost.

**When not to use:** when one layer is unreachable by untrusted callers, for example an
internal table touched only by a batch job with no API exposure. Then one well-tested
layer may be enough. Watch out for duplicated rules drifting apart.

**References:**
- OWASP Top 10 A01:2021 Broken Access Control: https://top10.owasp.org/2021/A01_2021-Broken_Access_Control/index.html
- Supabase, row-level security: https://supabase.com/docs/guides/database/postgres/row-level-security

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

When a value is missing, NULL or unknown, deny. In access rules this means allow-listing
the values that grant access (`level = 'public'`) rather than deny-listing the ones that
don't (`level <> 'secret'`). In SQL, a comparison with NULL yields NULL, and row-level
security treats a NULL predicate as false, so an equality allow-list fails closed for
NULL. It also fails closed for any new value added later.

**When not to use:** availability-critical paths where a false deny causes more harm
than a leak, for example an emergency-access workflow. Even then, prefer an explicit,
audited break-glass path to a fail-open default.

**References:**
- OWASP Authorization Cheat Sheet ("Deny by Default"): https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
- PostgreSQL, row security policies: https://www.postgresql.org/docs/15/ddl-rowsecurity.html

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

For a security fix, write the test that demonstrates the hole first and run it against
the **old** schema or code. It must fail (red). Then apply the fix and watch it pass
(green). A security test that has never failed may be testing nothing: a typo in a
table name, a silently empty result, or a wrong client would all make it pass. For
row-level security, assert the **exact** set of visible rows, because denial is silent
(fewer rows, no error). For privileges, assert the specific error code. Always pair a
denial with a positive case for the role that should still have access.

**When not to use:** for trivial, non-security refactors, where a red run adds ceremony
without information. The repo's proportional-validation rule applies.

**References:**
- Supabase, testing overview: https://supabase.com/docs/guides/local-development/testing/overview
- PostgREST, error codes (42501 maps to 401/403): https://docs.postgrest.org/en/stable/references/errors.html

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

If no client ever needs direct access to a storage bucket, give client roles no policies
on it at all. Route uploads and downloads through server endpoints that check
authorization and use a privileged key. This removes a whole class of bugs: path
guessing, over-broad prefix policies, and signed-URL leakage. The cost is that every
read goes through your server, which adds latency and bandwidth there.

**When not to use:** large public or per-user media, where direct client access (with
narrowly scoped policies or signed URLs) is needed for performance.

**References:**
- Supabase Storage, access control: https://supabase.com/docs/guides/storage/security/access-control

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

A service-role (or "secret") key bypasses all row-level security. Use it only in
server code, and only after the code has authenticated the user and checked their role
or grant. The service-role code must then re-apply the rule that RLS would have
enforced. Treat each call site as a security boundary that needs a test.

**When not to use:** whenever the user's own RLS-scoped client can do the job. That
should be the default.

**References:**
- Supabase, API keys (secret / service role): https://supabase.com/docs/guides/api/api-keys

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

When a security hardening touches independent mechanisms (for example function grants
versus table policies), ship each as its own PR. Each review then looks at one
mechanism, and the more urgent fix is not held back by the other. The cost is
coordination. Each PR's tests run in CI against the main branch's schema, so a PR must
not include tests that depend on its sibling's migration.

**When not to use:** when the parts cannot ship apart (one depends on the other), or
when the change is so small that a second PR only adds CI and release overhead.

**References:**
- Internal: `.github/agents/README.md` "Split PRs by risk class"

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

Have a reviewer that did not write the code, and is not anchored on the author's
reasoning, review the security of the diff. Give it the code and the threat model, not
the author's conclusions. Then classify its findings as blocker, should-fix or nit, and
check each one against the current main branch before acting, because a reviewer's
baseline can be stale.

**When not to use:** documentation-only or trivially non-security changes.

**References:**
- Internal: `.github/agents/README.md` (agent roles and pipeline)
- OWASP Code Review Guide: https://owasp.org/www-project-code-review-guide/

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

In retrieval-augmented generation, the model can leak anything placed in its context.
Apply access control **at retrieval time**, so the retriever only returns chunks the
asking user may read. Do not rely on the prompt to tell the model what to withhold.
Ground answers in the retrieved chunks and cite them, so a user (and an auditor) can
see which documents an answer came from. Where possible, enforce the scope in the
vector store itself (row-level security or per-tenant indexes), not just in the caller.

**When not to use:** a single-audience corpus where every user may read every document.

**References:**
- OWASP LLM08:2025 Vector and Embedding Weaknesses: https://genai.owasp.org/llmrisk/llm082025-vector-and-embedding-weaknesses/
- Supabase, RAG with permissions: https://supabase.com/docs/guides/ai/rag-with-permissions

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

A semantic answer cache returns a stored answer when a new question is similar enough
to an old one. The cached answer inherits the access scope **and** the conversational
context of whoever first asked. If the cache key omits the user, role or tenant, the
cache becomes a cross-user channel. Key the cache by scope (at least the access-level
set, and the user if answers can be personalized), or skip caching for answers built
from user-specific context.

**When not to use:** caching answers to fully public, non-personalized questions.

**References:**
- OWASP LLM02:2025 Sensitive Information Disclosure: https://genai.owasp.org/llmrisk/llm022025-sensitive-information-disclosure/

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

LLM observability tools record prompts, retrieved documents and completions by default.
Those records can hold personal data and restricted documents, and they usually have
different access controls and retention than the primary database. Decide explicitly
what each span records. Redact or hash inputs, and limit retrieved-context capture to
IDs where you can.

**When not to use:** never skip the decision. You may decide full capture is acceptable
for a given environment, but make that choice explicitly.

**References:**
- OWASP Logging Cheat Sheet ("Data to exclude"): https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html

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

Schema changes such as `DROP POLICY`, `ALTER FUNCTION` and `REVOKE` take locks. On a busy
database, a migration that waits for a lock also blocks every query queued behind it.
Set `lock_timeout` inside the migration's transaction so it aborts quickly and can be
retried, instead of causing an outage.

**When not to use:** on a local or offline database where nothing else is running. The
setting is harmless there, but not needed.

**References:**
- PostgreSQL, `lock_timeout`: https://www.postgresql.org/docs/15/runtime-config-client.html

#### In this feature

- **Where:** `SET LOCAL lock_timeout = '5s';` at
  `supabase/migrations/20261210000001_restrict_ai_rpc_execute.sql:6` and
  `supabase/migrations/20261210000002_knowledge_access_level_rls.sql:20`.
- **Why it fits:** both migrations target tables and functions on the live chat path.
  The repo adopted this line after an earlier security review
  (`docs/features/audit-logs-insert-policy/plan.md:30`).
