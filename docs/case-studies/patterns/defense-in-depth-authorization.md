# Defense in depth: enforce access in the database and the app

Encode the same authorization rule in more than one layer, so one mistake does not expose data.

## What it is

Defense in depth means no single control stands between a user and data they should not see. In our stack the app layer (route handlers) checks the user's role and gives clear errors, and the database layer, row-level security (RLS), filters rows for every query made with a user's token. RLS is the backstop: it also covers clients that never go through the app, such as a script calling PostgREST directly with the public anon key and a user's session.

## Why it matters

The Supabase anon key ships to every browser, so PostgREST is a public API over every table and function the API roles can reach. An app-only rule protects only the app's own code path. A database-only rule works, but gives poor errors and is hard to reason about from the route. With both, a bug in one layer is caught by the other.

The cost is maintenance: both layers must encode the **same** rule, and they drift apart when one changes and the other does not.

## When not to use it

When one layer is unreachable by untrusted callers, for example an internal table touched only by a batch job and never exposed through an API role. One well-tested layer may then be enough. Even then, revoke the API roles' access so "unreachable" is enforced, not assumed.

## How we apply it in this codebase

- `CLAUDE.md`: "RLS is the security boundary." Routes use the RLS-scoped client by default and resolve the user through the domain `_lib.ts` helper.
- Where a route must use the service role, the app check is the primary control and RLS still guards the direct path; see [Service role only behind explicit authorization](service-role-behind-explicit-authorization.md).
- Columns that drive authorization (owner, provenance, access level) are protected in the database too, with policies or triggers, so a user cannot rewrite them through PostgREST.
- Keep the two encodings close in shape and cite each other: the app helper's allow-list should be the same set the policy checks.
- Every new or changed policy needs an `rls` test proving the wrong role is denied (`AGENTS.md` "Validation layers"). Tests live in `tests/rls/` and run with `pnpm test:rls`.
- Remember that `SECURITY DEFINER` functions bypass table RLS; they need [their own grants](least-privilege-function-grants.md).

## Seen in

- [AI knowledge access hardening, pattern 3](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#3-defense-in-depth-enforce-the-rule-in-the-database-and-the-app): the admin-only knowledge rule lived only in the app; the fix added the same rule as RLS on the knowledge tables.
- [UHP outreach contact import, pattern 3](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#3-explicit-authorization-before-the-service-role-rls-and-triggers-for-the-direct-path): writes go through the service role after an app check; RLS and a provenance trigger protect the direct PostgREST path.
- [Unified access manager, pattern 7](../2026-12-15-unified-access-manager/04-patterns.md#7-defense-in-depth-enforce-access-in-the-database-and-the-app): the route's admin check, the RPC's `42501`, and RLS each say the same thing, with a test at every level.

## References

- OWASP Top 10 A01:2021 Broken Access Control: https://top10.owasp.org/2021/A01_2021-Broken_Access_Control/index.html
- Supabase, row-level security: https://supabase.com/docs/guides/database/postgres/row-level-security
