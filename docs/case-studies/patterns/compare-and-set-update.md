# Compare-and-set update (guarded write)

Update a field only if it still holds the value you read, so a concurrent change is never overwritten.

## What it is

A compare-and-set (CAS) update puts the expected current value in the `WHERE` clause: `UPDATE ... WHERE id = $1 AND phone IS NULL`, or `AND version = $old`. If another writer changed the field in between, zero rows match and nothing is written. The caller checks how many rows were updated and treats zero as "someone got there first". It gives a no-lost-update guarantee for one row without explicit locks or a multi-statement transaction.

## Why it matters

The naive sequence is read, decide, write. Between the read and the write, another user can change the row, and the unconditional write silently discards their change. Worse, an audit row then claims your write filled the field. A guarded write turns that race into a visible, handled outcome.

## When not to use it

Multi-row invariants that must hold together (for example, "delete the parent only if no child was added"). A single-row guard cannot see other rows; use [Lock, then re-check under the lock](lock-then-recheck.md) inside a transaction instead.

## How we apply it in this codebase

- With PostgREST, add the guard as a filter on the update and ask for the updated rows back, so you can count them. An empty result means the guard failed.
- Guard per field when fields are filled independently ("fill blanks only"): one update per field, each with its own `IS NULL` guard, so a concurrent fill of one field does not block the others.
- Write audit metadata from what the update actually returned, not from what you intended to write.
- For optimistic UI, a failed guard is a conflict to reconcile, not a silent success; see `docs/apps/web/architecture/optimistic-ui.md`.

Illustrative (not from the repo):

```ts
const { data, error } = await supabase
  .from('contacts')
  .update({ phone: input.phone })
  .eq('id', contactId)
  .is('phone', null)
  .select('id');
const filled = !error && data.length === 1;
```

## Seen in

- [UHP outreach contact import, pattern 6](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#6-compare-and-set-update-guarded-write): "Update existing" fills only blank fields, each guarded by `IS NULL`, so a teammate's edit made a second earlier is kept.
- [Unified access manager, pattern 1](../2026-12-15-unified-access-manager/04-patterns.md#1-compare-and-set-update-as-a-version-token): the guard is a derived token (md5 of the person's rows) rather than one field, so a whole-set save across several rows still detects a concurrent change and writes nothing.

## References

- PostgreSQL, `UPDATE`: https://www.postgresql.org/docs/current/sql-update.html
