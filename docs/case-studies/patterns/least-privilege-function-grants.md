# Least-privilege function grants

Grant EXECUTE on a database function only to the roles that call it, and revoke everything else.

## What it is

A database function is callable by any role that holds the EXECUTE privilege on it. Postgres grants EXECUTE on every new function to `PUBLIC` (every role), and Supabase adds default privileges so the API roles `anon` (signed-out visitors) and `authenticated` (signed-in users) can call functions in the `public` schema through PostgREST's `/rpc/` endpoint. Least-privilege grants means revoking those defaults and granting EXECUTE back only to the roles with a real caller.

## Why it matters

Creating a function in an exposed schema publishes it as an API the moment the migration runs. That is most dangerous for `SECURITY DEFINER` functions, which run with the owner's rights (usually `postgres`) and so bypass row-level security (RLS). A table policy cannot protect data that a definer function reads on the caller's behalf: the function is a second door into the same rows.

## When not to use it

When a function is meant to be called by end users, for example a helper used inside RLS policies or an RPC designed for the browser. Do not hide it; make it safe for any caller instead: `SECURITY INVOKER`, or explicit checks on `auth.uid()` inside the body.

## How we apply it in this codebase

- A function called only from server code is granted to `service_role` alone. The revoke covers `PUBLIC, anon, authenticated` explicitly, because revoking from `PUBLIC` does not remove Supabase's direct grants to the API roles.
- Server code reaches such functions through the admin client (`createSupabaseAdminClient` in `apps/web/src/lib/supabase/server.ts`), which is itself gated by [an explicit authorization check](service-role-behind-explicit-authorization.md).
- The revoke and the grant go in a new timestamped migration (`CLAUDE.md`, "Migrations are append-only"), together with a pinned `search_path` ([Pin `search_path` on SECURITY DEFINER functions](pin-search-path-on-security-definer-functions.md)).
- Prove it with an `rls` test that calls the function as `anon` and `authenticated` and expects error `42501`, plus a positive case for the role that keeps access (`AGENTS.md` "Validation layers"; example: `tests/rls/ai-rpc-execute.rls.test.ts`).
- There is no lint for this yet. The security reviewer checks migrations for definer functions (`.github/agents/security-reviewer.md`), so name the intended callers of every new function in the PR description.

Illustrative (not from the repo):

```sql
REVOKE EXECUTE ON FUNCTION public.search_documents(vector, int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_documents(vector, int) TO service_role;
```

## Seen in

- [AI knowledge access hardening, pattern 1](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#1-least-privilege-function-grants): five AI retrieval, cache and version functions were callable by signed-out visitors; the fix made them server-only.
- [Unified access manager, pattern 6](../2026-12-15-unified-access-manager/04-patterns.md#6-least-privilege-function-grants): `set_marketing_access_grants` and its trigger function are revoked from `PUBLIC` and `anon`; the RPC is granted to `authenticated` only, and a test reads `has_function_privilege`.

## References

- PostgreSQL, privileges and default `PUBLIC` grants: https://www.postgresql.org/docs/15/ddl-priv.html
- PostgreSQL, `GRANT`: https://www.postgresql.org/docs/15/sql-grant.html
- PostgreSQL, "Writing SECURITY DEFINER Functions Safely": https://www.postgresql.org/docs/15/sql-createfunction.html
- OWASP Authorization Cheat Sheet ("Enforce Least Privileges"): https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
