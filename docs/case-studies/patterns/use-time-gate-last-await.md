# Use-time gate as the last await before use

When access can change while a request is in flight, run the final permission check after the last suspension point and start the use in the same synchronous step.

## What it is

A time-of-check to time-of-use (TOCTOU) gap is any window between deciding "this may be used" and using it. In async server code, every `await`, and every `yield` in an async generator, is such a window: other work runs, and other transactions commit. The pattern has three rules:

- **Check last.** The final gate runs after every other read and suspension point that leads to the use, including status frames or progress events sent to a client.
- **Check exactly what will be used.** The gate takes the precise items (ids and versions) about to be sent, not a broader set checked earlier.
- **Use the survivors at once.** The request is built from the gate's output and started with no await in between, so nothing can change between the verdict and the use.

Inside the database the same rule applies at statement level. Under Postgres's default READ COMMITTED isolation each statement sees its own snapshot, so a check split across two statements has a gap between them. Judge every condition in one statement.

## Why it matters

Earlier gates aren't wrong; they're early. Parallel reads finish at different times, so a check that ran alongside them can be older than the slowest one. A revoke or demotion committed in that window is missed, and the data reaches a third party (a model provider, an email, an export) where it can't be recalled. These races are rare under normal load, so tests have to force the interleaving.

## When not to use it

- When the use itself is inside the same database transaction as the check. Use [Lock, then re-check under the lock](lock-then-recheck.md) or a single conditional statement ([Compare-and-set update](compare-and-set-update.md)) instead.
- When a stale verdict costs nothing that can't be undone, such as showing a cached list the server re-checks on click.

## How we apply it in this codebase

- Wrap the use in a function that awaits the gate and starts the use synchronously; example: `guardedModelCall` in `apps/web/src/lib/ai/rag/model-gate.ts`.
- When several reads build one payload, run the final check after all of them and after any status `yield`, then build the payload from the check's survivors; example: `finalPlannerCheck` in `apps/web/src/lib/ai/rag/turn.ts`.
- When an external read (Google Drive) and a database rule both apply, read the external source first and make the database statement the last step, so the verdict that covers revokes and role changes is the freshest one.
- Make the database check one statement over the caller and every item. Don't call a volatile helper from it: a volatile function reads with a later snapshot of its own. Example: `bsb_caller_snapshots_eligible` in `supabase/migrations/20261213000003_bsb_caller_snapshots_single_statement.sql`.
- Prove the SQL case with a lock-ordered race test: hold a lock the check must wait on, commit the change from a second session, release, and assert the check saw it. Example: the X1 test in `tests/rls/unified-rag-turn-provenance.rls.test.ts`.

## Seen in

- [Unified RAG multi-turn, pattern 6](../2026-12-12-unified-rag-multiturn/04-patterns.md#6-use-time-gate-as-the-last-await-new): the last check before the planner call runs after every read and the status frame, over the exact note snapshots and the caller; review round 2 merged a two-statement SQL check into one.
- Unified RAG assistant (2026-12-11): `guardedModelCall` re-checks every meeting note right before each model request starts; see its [code walkthrough](../2026-12-11-unified-rag-assistant/03-code-walkthrough.md).

## References

- CWE-367, Time-of-check Time-of-use (TOCTOU) Race Condition: https://cwe.mitre.org/data/definitions/367.html
- PostgreSQL, transaction isolation (Read Committed): https://www.postgresql.org/docs/current/transaction-iso.html
- PostgreSQL, function volatility categories: https://www.postgresql.org/docs/current/xfunc-volatility.html
