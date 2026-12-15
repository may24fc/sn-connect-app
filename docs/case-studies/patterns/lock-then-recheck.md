# Lock, then re-check under the lock

When a decision depends on rows other transactions can change, lock them first, re-evaluate the condition while holding the lock, then act.

## What it is

A check-then-act sequence is only correct if nothing changes between the check and the act. Inside one database transaction, `SELECT ... FOR UPDATE` takes a row lock that makes other writers to those rows wait until the transaction ends. The pattern is: lock the rows, re-check the condition under the lock (a check made before the lock proves nothing), then act. Two supporting rules make it work in practice:

- **Deterministic lock order** (for example `ORDER BY id`), so two transactions locking overlapping sets cannot deadlock.
- **Dependent writers take a compatible lock.** A trigger on child rows that takes `FOR SHARE` on the parent waits for the parent's `FOR UPDATE` holder, then sees the outcome (for example, that the parent was archived) and can refuse.

## Why it matters

Under Postgres's default Read Committed isolation, each statement sees data committed before it started. A route that reads "this record is untouched", then deletes it in a later statement, can delete a record someone touched in between. Moving the check into the same transaction is not enough either: without a lock, a concurrent insert of a child row can still land after the check. These bugs are rare under normal load, so they ship unless a test forces the interleaving.

## When not to use it

- High-contention hot rows where waiting is worse than an occasional retry.
- Conditions a single atomic statement can express; use [Compare-and-set update](compare-and-set-update.md) instead.

## How we apply it in this codebase

- Put multi-row check-then-act logic in a database function (in a new migration), not in a route that issues several PostgREST calls. A route cannot hold a row lock across HTTP calls.
- Lock with `FOR UPDATE ... ORDER BY id`; re-test the condition after the lock; return per-row outcomes so the caller can report which rows were kept.
- Protect the inverse path with a `BEFORE INSERT` trigger on child tables that takes `FOR SHARE` on the parent and rejects writes to archived or deleted parents.
- If the function should only be called by the server, [revoke EXECUTE from browser roles](least-privilege-function-grants.md).
- Test interleavings with a two-session SQL script under `tests/sql/`, covering both lock orders; example: `tests/sql/uhp-child-row-race.sql`. Unit tests with mocks cannot show a race.

## Seen in

- [UHP outreach contact import, pattern 7](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#7-lock-then-re-check-under-the-lock): undo locks the batch's clients in ID order and keeps any that gained a note, call or screenshot; child-row triggers take `FOR SHARE`. Two review rounds each found a race before this shape held.
- [Unified access manager, pattern 2](../2026-12-15-unified-access-manager/04-patterns.md#2-lock-then-re-check-under-the-lock): a per-person advisory lock is taken before the version is re-read, because the set can insert rows and there is no row to `FOR UPDATE` for a platform the person does not yet have.

## References

- PostgreSQL, explicit locking: https://www.postgresql.org/docs/current/explicit-locking.html
- PostgreSQL, `SELECT` locking clause: https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE
- PostgreSQL, Read Committed isolation: https://www.postgresql.org/docs/current/transaction-iso.html
