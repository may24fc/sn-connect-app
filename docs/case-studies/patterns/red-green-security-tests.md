# Red-green security tests

Run a security test against the old code or schema first and watch it fail, then apply the fix and watch it pass.

## What it is

"Red-green" comes from test-driven development: a test is written before the fix, fails (red), and passes once the fix lands (green). For security work the red run is the important half. It proves the test can detect the hole. A test that has never failed may be testing nothing: a typo in a table name, a wrong client, or a query that returns zero rows for an unrelated reason all make a security test pass.

Two details matter for databases:

- **RLS denial is silent.** A denied row is simply missing, with no error. Assert the **exact** set of visible row IDs per role, not "fewer rows" or "no error".
- **Privilege denial is loud.** A missing grant raises an error. Assert the specific code (Postgres `42501`, which PostgREST maps to 401 or 403), not just "it failed".

Always pair each denial with a positive case for the role that should keep access, so a fix that locks everyone out does not pass.

## Why it matters

Migrations that change only grants and policies produce no error at migration time when they are wrong. A misspelled role or a policy on the wrong table applies cleanly and protects nothing. Only a behavioral test catches that, and only a test that has been seen to fail is trustworthy. The red run also measures the hole: it shows which cases were actually exposed before the fix, which is the evidence a security PR needs.

## When not to use it

Trivial, non-security refactors, where a red run adds ceremony without information. `AGENTS.md` "Proportional Validation" applies.

## How we apply it in this codebase

- `AGENTS.md` "Validation layers": every new or changed policy needs an `rls` test that a wrong role is denied, and a change to an API route, auth, a migration or a policy is not done on `ui-mocked` evidence alone.
- `rls` tests live in `tests/rls/*.rls.test.ts`, use the helpers in `tests/rls/local-supabase.ts`, and run against the local stack with `pnpm test:rls` after `pnpm supabase:start` and `pnpm e2e:seed`.
- For the red run, apply the test on a local database that does not yet have the fix migration, record the failure count, then apply the migration and rerun. Put both numbers in the PR and the feature's test notes.
- Cover edge rows explicitly: NULL values, inactive and soft-deleted records, and every read path (table, function, storage) that reaches the same data.
- When review adds cases, run red again for the new cases; a new test is unproven until it has failed against the old code.
- The code reviewer checks that an authorization or RLS change includes the denied-role case (`.github/agents/code-reviewer.md`).

## Seen in

- [AI knowledge access hardening, pattern 5](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#5-red-green-security-tests): both fixes were run red then green; the red run after review showed the old policy also exposed NULL-level sources to employees.
- [Unified access manager, pattern 10](../2026-12-15-unified-access-manager/04-patterns.md#10-red-green-security-tests): a lock-ordered mixed-writer race fails with the person-lock trigger disabled (both writers succeed and the revoked grant returns) and passes with it.

## References

- Supabase, testing overview: https://supabase.com/docs/guides/local-development/testing/overview
- PostgREST, error codes (`42501` maps to 401/403), from the official docs source; the rendered page is docs.postgrest.org "Errors", which blocks automated link checks: https://github.com/PostgREST/postgrest/blob/main/docs/references/errors.rst
- PostgreSQL, error codes (`42501 insufficient_privilege`): https://www.postgresql.org/docs/current/errcodes-appendix.html
