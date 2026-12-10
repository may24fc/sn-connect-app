# Pin `search_path` on SECURITY DEFINER functions

Fix the schema lookup path of every privileged function so a caller cannot redirect its names.

## What it is

Postgres resolves an unqualified name such as `users` or `now()` by walking the `search_path`, a list of schemas. By default that list comes from the calling session. A `SECURITY DEFINER` function runs with its owner's privileges, so if the caller controls the path and can create objects in a schema on it, the caller can shadow a table, function or operator and have their object run with the owner's rights. Pinning means setting the path on the function itself, either to schemas untrusted roles cannot write to or to `''` with every name fully qualified.

## Why it matters

Without a pinned path, the function's behavior depends on who calls it and what they created first. The attack needs two things: EXECUTE on the function and CREATE on a schema in the path. Today's grants may block both, but a pinned path keeps the function safe if either changes later. Supabase's database linter reports unpinned definer functions as a warning.

## When not to use it

A `SECURITY INVOKER` function that deliberately resolves names in the caller's context. That is rare, and usually clearer when the names are qualified explicitly.

## How we apply it in this codebase

- Every new `SECURITY DEFINER` function sets its path in the definition. Around 70 migrations under `supabase/migrations/` already do this with `SET search_path`.
- The security reviewer checks it on every migration: "do `security definer` functions set `search_path`" (`.github/agents/security-reviewer.md`, step 3).
- For an existing function, use `ALTER FUNCTION ... SET search_path = ...` in a new migration rather than rewriting the body. Pinning to `public, extensions` keeps unqualified names in old bodies working, including extension types and operators such as pgvector's.
- Pair it with [least-privilege function grants](least-privilege-function-grants.md). The pin is the second layer; the grant is the first.

Illustrative (not from the repo):

```sql
ALTER FUNCTION public.search_documents(vector, int)
  SET search_path = public, extensions;
```

## Seen in

- [AI knowledge access hardening, pattern 2](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#2-pin-search_path-on-security-definer-functions): five older definer functions had no pinned path; the fix pinned them in the same migration that revoked browser EXECUTE.

## References

- PostgreSQL, `CREATE FUNCTION` (SECURITY DEFINER section): https://www.postgresql.org/docs/15/sql-createfunction.html
- Supabase, database functions ("Security definer vs invoker"): https://supabase.com/docs/guides/database/functions
- Supabase linter, `0011_function_search_path_mutable`: https://supabase.com/docs/guides/database/database-linter?lint=0011_function_search_path_mutable
