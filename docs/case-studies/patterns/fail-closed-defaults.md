# Fail-closed defaults

When a value is missing, NULL or unknown, deny access; allow-list what grants access instead of deny-listing what does not.

## What it is

A fail-closed rule denies by default and opens only for values it recognizes. In access rules that means writing `level = 'public'` (allow-list) rather than `level <> 'secret'` (deny-list). In SQL, comparing anything with NULL yields NULL, and RLS treats a NULL predicate as false, so an equality allow-list hides NULL rows automatically. The same rule also hides any value added in the future until someone decides who may see it.

## Why it matters

A deny-list grants access to everything it did not anticipate. The day a new value appears (a new access level, a new role, a typo in a flag), a deny-list exposes it to everyone, and nothing errors. An allow-list makes the same mistake visible as "I can't see my data", which someone reports and fixes.

## When not to use it

Availability-critical paths where a false deny is worse than a leak, for example an emergency-access workflow. Even then, prefer an explicit, audited break-glass path over a fail-open default. Some infrastructure controls fail open on purpose for availability (see below); make that a written, reviewed decision, not an accident.

## How we apply it in this codebase

- Role-to-access helpers return the most restrictive set for any role they do not recognize. Example: `getAllowedKnowledgeAccessLevels` in `apps/web/src/app/api/ai/_lib.ts`.
- RLS policies compare with `=` or `= ANY(...)` against the values that grant access. Do not rely on a column's default when the column is nullable; test the NULL row explicitly in `tests/rls/`.
- Feature flags that open a restricted feature open only on one exact string; anything else keeps it closed.
- Documented exception: the API rate limiter fails **open** (if the limiter itself errors, the request is allowed and the failure is logged), because a limiter outage should not take down the portal. See `docs/apps/web/api/README.md` "Rate Limiting" and [Per-user rate limits](per-user-rate-limits.md).

Illustrative (not from the repo):

```sql
-- Fails closed for NULL and for any level added later.
USING (access_level = 'all' OR public.is_admin())
-- Fails open: a new level 'hr' would be visible to everyone.
USING (access_level <> 'admin' OR public.is_admin())
```

## Seen in

- [AI knowledge access hardening, pattern 4](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#4-fail-closed-defaults-allow-list-not-deny-list): the new knowledge policies allow-list `'all'`, which also hides sources whose nullable `access_level` is NULL.

## References

- OWASP Authorization Cheat Sheet ("Deny by Default"): https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
- PostgreSQL, row security policies: https://www.postgresql.org/docs/15/ddl-rowsecurity.html
