# Fail fast on production DDL locks

Set `lock_timeout` in migrations that touch live tables, so a blocked migration aborts quickly instead of stalling every query behind it.

## What it is

Schema changes (DDL) such as `ALTER TABLE`, `DROP POLICY`, `CREATE POLICY`, `ALTER FUNCTION` and `REVOKE` take locks, some of them exclusive. A migration that cannot get its lock waits. While it waits, Postgres queues every later query that needs a conflicting lock behind it, including ordinary reads. `lock_timeout` caps that wait: if the lock is not granted in time, the statement fails, the migration's transaction rolls back, and it can be retried at a quieter moment.

## Why it matters

The dangerous case is not a slow migration but a waiting one. One long-running query holding a lock on a table, plus a migration waiting on that table, can block every request that touches it, which looks like an outage. With a short `lock_timeout`, the worst case becomes a failed migration that is safe to retry, and the live app keeps serving.

## When not to use it

On a local or offline database where nothing else is running. The setting is harmless there, but not needed. Do not raise the timeout to "make the migration pass"; find a quieter window or a smaller change instead.

## How we apply it in this codebase

- Start migrations that alter live tables, policies, grants or functions with `SET LOCAL lock_timeout = '5s';`. `SET LOCAL` limits it to the migration's transaction. Several recent migrations under `supabase/migrations/` use this line.
- The convention came from a security review of the audit-log insert policy (`docs/features/audit-logs-insert-policy/plan.md`).
- Migrations are append-only and pushed to production before the code that depends on them (`CLAUDE.md`, `.github/agents/README.md` "Pipeline"), so a failed push is retried as-is; nothing else depends on it yet.
- Check `supabase db push --linked --dry-run` lists only your feature's migrations before the push (`CLAUDE.md` "Environment Safety").

## Seen in

- [AI knowledge access hardening, pattern 13](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#13-fail-fast-on-production-ddl-locks): both migrations set a 5-second lock timeout because they touch functions and tables on the live chat path.
- [Unified access manager, pattern 5](../2026-12-15-unified-access-manager/04-patterns.md#5-fail-fast-on-production-ddl-locks): the migration sets a 5-second `lock_timeout` and then deliberately takes a `SHARE ROW EXCLUSIVE` table lock for its dedupe, so a busy table aborts the push instead of stalling the app.

## References

- PostgreSQL, `lock_timeout`: https://www.postgresql.org/docs/15/runtime-config-client.html
- PostgreSQL, explicit locking: https://www.postgresql.org/docs/current/explicit-locking.html
