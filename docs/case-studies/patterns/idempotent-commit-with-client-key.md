# Idempotent commit with a client-generated key

The client sends the same unique key on every retry; the database enforces uniqueness, so a retry returns the earlier result instead of repeating the work.

## What it is

An operation is **idempotent** when doing it twice has the same effect as doing it once. A create request is not idempotent by nature: send it twice and you get two records. The fix is an **idempotency key**. The client generates a unique ID for the operation (and, for a batch, one for each item), keeps it across retries, and sends it with every attempt. The server stores the key with the result, and a unique index in the database guarantees that a second attempt with the same key cannot write again. When a retry arrives, the server finds the earlier result and returns it.

## Why it matters

Networks lose responses, not just requests. A commit can time out in the browser after the database already wrote the rows. Without a key, the user's natural reaction ("try again") duplicates data, and any side effects (activity rows, notifications, metrics) duplicate with it. With a key, "Confirm again" is always safe.

The uniqueness check must live in the database, not only in a "did we see this key?" query in the route. Two concurrent retries can both pass the query; only a unique index stops the second insert. Handle its unique-violation error (`23505`) by reading and returning the existing result.

## When not to use it

Naturally idempotent operations, such as a `PUT` of a full resource or a delete by ID, where an extra key adds storage and complexity for no benefit.

## How we apply it in this codebase

- Generate the key on the client once per logical operation (for example, per dialog session) and keep it in component state across retries; do not generate a new key per attempt.
- Store it in a column with a unique index. Use a partial index when only some rows carry a key. Decide deliberately whether soft-deleted or undone rows stay in the index; keeping them stops an old replay from resurrecting undone work.
- For single-row writes, PostgREST's upsert with `onConflict: 'idempotency_key'` is enough; see `apps/web/src/app/api/uhp/reminders/runs/route.ts` and `apps/web/src/app/api/uhp/clients/digest/route.ts`.
- Classify the mutation as server-confirmed in `docs/apps/web/architecture/optimistic-ui.md`: the client should not show the result until the server answers.
- Test the replay path and the race path (two requests with the same key) in the route's API tests.

## Seen in

- [UHP outreach contact import, pattern 4](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#4-idempotent-commit-with-a-client-generated-key): one `batchId` per dialog session and one `clientKey` per row, a partial unique index that includes undone rows, and a `23505` fallback for concurrent retries.

## References

- Stripe, idempotent requests: https://docs.stripe.com/api/idempotent_requests
- PostgreSQL, partial indexes: https://www.postgresql.org/docs/current/indexes-partial.html
- PostgreSQL, error codes (`23505`): https://www.postgresql.org/docs/current/errcodes-appendix.html
