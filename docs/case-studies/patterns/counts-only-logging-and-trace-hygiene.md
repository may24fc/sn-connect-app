# Counts-only logging and trace hygiene

Log and trace what happened, not to whom or with what content: actions, IDs where allowed, counts and error codes.

## What it is

Logs, audit rows and observability traces outlive the request and usually have weaker access control and longer retention than the primary database. This pattern decides up front what each one may hold:

- **Audit rows** record the action, the actor, the record ID, counts and the names of changed fields.
- **Application logs** record the event, the route, status, timing and an error class or code. No request bodies, file names, extracted text or third-party error messages, which often echo the input.
- **LLM traces** (tools that record prompts, retrieved documents and completions) are configured explicitly: redact or hash inputs, and capture retrieved context as IDs rather than text where possible.

## Why it matters

A log line is a copy of the data in a place nobody reviews with the same care. A database error such as "duplicate key value (email)=(...)" or a parser message that quotes a cell puts personal data into logs without anyone writing `console.log(email)`. LLM observability is worse by default: it records the user's question, the restricted documents retrieved for it and the answer, all outside the database's RLS.

## When not to use it

Never skip the decision for personal or restricted data. For non-sensitive data, richer logs may be fine, and full trace capture may be acceptable for a given environment, but make that choice explicitly and write it down.

## How we apply it in this codebase

- `CLAUDE.md` "Engineering Rules": audit sensitive operations, and never log PII, payroll, bank, medical or credential data.
- Audit rows go through `apps/web/src/lib/audit.ts`. `logActivity` is fire-and-forget: a failed audit write does not fail the request. When the audit row is part of the contract (a fail-closed gate), await `insertAuditRow`, which returns `false` on failure. Failures are reported by `reportAuditWriteFailure`, which logs only action, table and error code.
- Request logs come from `withRoute` via `logEvent` (`apps/web/src/lib/observability/logger.ts`); `docs/apps/web/api/README.md` "Route Handler Wrapper" says never add PII or record IDs to log fields.
- Unexpected errors return a generic message to the client through `internalErrorResponse` (`apps/web/src/lib/api/responses.ts`).
- In `catch` blocks that may hold user content, log `error.name` or a code, never `error.message`.
- LLM tracing is enabled by environment (see `apps/web/src/instrumentation.ts`). Before enabling it for a route, decide what each span records.
- The code reviewer flags logging of sensitive data, "including in error messages and `console.*`" (`.github/agents/code-reviewer.md`).

## Seen in

- [AI knowledge access hardening, pattern 12](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#12-ai-trace-and-log-hygiene): when tracing is on, the chat route records the question, retrieved chunk text, full prompt and answer; left as an open follow-up.
- [UHP outreach contact import, pattern 15](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#15-counts-only-audit-and-logging): import and undo audit rows hold counts and IDs; the sheet parser logs only `error.name`; the sweep logs counts.
- [Unified access manager, pattern 14](../2026-12-15-unified-access-manager/04-patterns.md#14-counts-only-logging-and-trace-hygiene): the audit row holds ids and booleans only, and the route logs a fixed event name and a SQLSTATE.

## References

- OWASP Logging Cheat Sheet ("Data to exclude"): https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html
