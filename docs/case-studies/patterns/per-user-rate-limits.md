# Per-user rate limits on costly routes

Give each expensive or abuse-prone route a per-user budget, return `429` with `Retry-After`, and decide on purpose whether the limiter fails open or closed.

## What it is

A rate limit caps how many requests one user can make in a time window. A **token bucket** is the common shape: the bucket holds N tokens, each request takes one, and tokens refill evenly over the window. Routes that consume the same resource (for example, every route that calls a vision model) share one bucket, so a user cannot multiply their budget by spreading requests across routes.

## Why it matters

Some routes cost real money or capacity per call: model calls, document extraction, outbound messages, bulk writes, exports. Without a cap, one compromised account, a buggy client retry loop or a script can run up a bill or flood other users' data. A `429 Too Many Requests` with a `Retry-After` header tells well-behaved clients exactly when to try again.

Every limiter has to decide what happens when the limiter itself fails. **Fail open** (allow the request) favors availability; **fail closed** (reject) favors cost and abuse control. Neither is wrong, but the choice should be written down.

## When not to use it

Cheap read-only routes, where a limiter adds a database round trip per request for little protection.

## How we apply it in this codebase

- There is no global rate limiting (`CLAUDE.md` "Known Risks"). Costly routes opt in.
- Use `enforceRateLimit` from `apps/web/src/lib/api/rate-limit.ts`, which consumes a token from the `consume_api_rate_limit` bucket and returns the standard `429` response. Add new budgets to `RATE_LIMITS` in the same file rather than writing a new limiter.
- Pick an existing budget when the route consumes the same resource (for example "Document extraction" for any model-backed extraction), and update the table in `docs/apps/web/api/README.md` "Rate Limiting".
- The planner checks for it: `.github/agents/planner.md` lists "Rate limiting for costly routes" among the rules that shape a plan.
- The limiter **fails open** by repo decision: a limiter error is logged and the request is allowed. If a route must fail closed (for example, a paid external call with no other cap), say so in the plan and handle it in the route.
- Check the budget **before** the costly call, not after it.
- Tests: `tests/rls/api-rate-limits.rls.test.ts` covers the bucket function on the local stack.

## Seen in

- [UHP outreach contact import, pattern 11](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#11-per-user-rate-limits-on-costly-routes): screenshot extraction shares the 100/hour extraction budget; parse and commit share the bulk-import budget, so a CSV import uses two tokens.

## References

- OWASP Denial of Service Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Denial_of_Service_Cheat_Sheet.html
