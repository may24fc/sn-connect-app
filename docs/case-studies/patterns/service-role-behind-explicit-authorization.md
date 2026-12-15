# Service role only behind explicit authorization

Use the RLS-bypassing service role only in server code, after an explicit, tested role or grant check.

## What it is

Supabase's service-role (or "secret") key connects as a role that bypasses all row-level security. Code that uses it is trusted with every row in the database. The pattern: authenticate the user, check their role or access grant in server code, and only then create the service-role client. That code must re-apply any rule RLS would otherwise have enforced, such as "only the owner may write to this conversation". Meanwhile RLS policies and triggers still protect the other path: users calling the database directly with their own token.

## Why it matters

Once the service role is in play, RLS no longer protects the request. A missing check is not caught by any lower layer, and the failure is silent: the query simply succeeds. Typical bugs are an ownership check that was never written (writing to someone else's record by ID), and a user-writable column that a later privileged step trusts (an owner or provenance field the user changed through PostgREST).

## When not to use it

Whenever the user's own RLS-scoped client can do the job. That is the default, because it removes the whole class of "forgot the check" bugs. Reach for the service role only when RLS cannot express the rule, the caller is a system job, or a server-only function or table is involved.

## How we apply it in this codebase

- `CLAUDE.md` "Engineering Rules": use `createSupabaseAdminClient` (`apps/web/src/lib/supabase/server.ts`) only with an explicit server-side role or access-grant check.
- Resolve the user through the domain `_lib.ts` helper first (for example `apps/web/src/app/api/ai/_lib.ts`, `apps/web/src/app/api/uhp/_lib.ts`), return 401 or 403, then create the admin client. `withRoute` (`apps/web/src/lib/api/route.ts`) runs the auth helper before the handler.
- Both reviewers check this: the code reviewer's table in `.github/agents/code-reviewer.md` and the security reviewer's step 2 in `.github/agents/security-reviewer.md`.
- Columns that later authorize a privileged action (owner, `created_by`, import batch) are protected from user writes by policies or a `BEFORE` trigger, which leaves the service role unaffected.
- Treat each call site as a security boundary with a test: a `real-stack` spec or `rls` test that includes the denied role (`AGENTS.md` "Validation layers").
- State that steers a privileged job (a cursor, a flag) is stored only where the service role alone can write it (`.github/agents/planner.md`, step 3).

## Seen in

- [AI knowledge access hardening, pattern 7](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#7-service-role-only-behind-an-explicit-server-side-check): every AI route checks the user before `getAdminClient()`; a legacy chat endpoint that writes without an ownership check is the counter-example.
- [UHP outreach contact import, pattern 3](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#3-explicit-authorization-before-the-service-role-rls-and-triggers-for-the-direct-path): `requireUhpModule` and `canWriteUhp` gate the admin client; a provenance trigger closed a direct-write hole found in review.
- [Unified access manager, pattern 8](../2026-12-15-unified-access-manager/04-patterns.md#8-service-role-only-behind-explicit-authorization): the admin client is kept only for reading the people view after the role check; every write goes through the RLS-scoped client, so the audit trail records the real admin.

## References

- Supabase, API keys (secret / service role): https://supabase.com/docs/guides/api/api-keys
- Supabase, row-level security: https://supabase.com/docs/guides/database/postgres/row-level-security
- PostgreSQL, `CREATE TRIGGER`: https://www.postgresql.org/docs/current/sql-createtrigger.html
