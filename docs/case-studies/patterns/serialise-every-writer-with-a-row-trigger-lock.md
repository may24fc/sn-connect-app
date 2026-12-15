# Serialise every writer with a row-trigger lock

When a function protects a person's rows with a lock, put the same lock in a `BEFORE` row trigger, so every writer to those rows takes it, not only the function.

## What it is

An advisory lock (`pg_advisory_xact_lock(key)`) is a lock on a number you choose. It excludes only code that asks for the same number. A function that takes it first, checks a version, then writes is serialised against *other callers of that function*. A direct `UPDATE` through the API, or a maintenance function, never asks, so it can commit in the middle of the function's check-then-write window.

The pattern moves the lock from the function to the table:

- A `BEFORE INSERT OR UPDATE OR DELETE ... FOR EACH ROW` trigger takes the same key, derived from the row (here the owner's user id), so any writer queues behind a function call in progress, and a function call queues behind any writer.
- The lock is held to the end of the transaction and is **re-entrant** within one transaction, so the function, which already holds it, passes through the trigger without waiting for itself.
- An `UPDATE` that moves a row between owners takes both owners' locks.

## Why it matters

The function's own tests all go through the function, so they pass. The hole is only visible to a reviewer who asks "who else can write these rows?", and in a Supabase project the answer is usually "any role the row-level security policies allow, through PostgREST". In the access-manager case, a direct revoke committed between the function's version check and its writes; the function's "insert whichever requested rows have no active row" step then re-created the grant that had just been revoked. Both writers reported success and the revoked access was back.

## When not to use it

- When the function is the only writer, enforced by privileges: no `INSERT`, `UPDATE` or `DELETE` granted to API roles and no policy allowing them. Then a lock in the function is enough, and the trigger is overhead.
- On hot tables where every write would wait on a per-owner lock for long. The lock lasts only as long as the transaction, but a long transaction holds it that long.
- When one row is the whole unit: use [Compare-and-set update](compare-and-set-update.md) instead.

## How we apply it in this codebase

- Use the **same key expression** in the function and the trigger (here `hashtextextended('<table>:' || user_id::text, 0)`), written next to each other in one migration, so they cannot drift.
- Make the trigger `BEFORE ... FOR EACH ROW`, `SECURITY INVOKER`, with `search_path` pinned, and `REVOKE ALL` on the trigger function from `PUBLIC` and `anon` ([Least-privilege function grants](least-privilege-function-grants.md)).
- Delete the old direct writers (routes) once nothing needs them, so a later change cannot reintroduce a path that writes around the function. Assert it in a test (the route exports no `POST` or `DELETE`).
- Accept the one cost and write it down. A direct `UPDATE` locks its **row** before a `BEFORE` row trigger runs, so a direct write and a function call on the same row can each wait for the other. Postgres aborts one with SQLSTATE `40P01` and nothing is half-applied. Map `40P01` to a retryable conflict (HTTP 409) in the route, and say so in the migration's comment.
- Prove it with a **lock-ordered mixed-writer race** in the RLS tests ([Red-green security tests](red-green-security-tests.md)): hold a row lock from a separate SQL session, start the direct write and wait until it is visibly blocked, start the function and wait until it is too, release, then assert the safety property (never two successes and a resurrected row) rather than one particular winner. Run it once with the trigger disabled to see it fail. Example: `tests/rls/marketing-access-grants-set.rls.test.ts`.
- Pair it with a version check done after taking the lock ([Lock, then re-check under the lock](lock-then-recheck.md)): the lock makes the check meaningful, the trigger makes the lock universal.

## Seen in

- [Unified access manager, pattern 3](../2026-12-15-unified-access-manager/04-patterns.md#3-serialise-every-writer-with-a-row-trigger-lock-new): `trg_marketing_access_grants_person_lock` makes every write to a person's grants wait for an in-progress `set_marketing_access_grants`; review round 1 found the hole in both independent reviews.

## References

- PostgreSQL, advisory locks: https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS
- PostgreSQL, trigger functions: https://www.postgresql.org/docs/current/plpgsql-trigger.html
- PostgreSQL, deadlocks and `40P01`: https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-DEADLOCKS
