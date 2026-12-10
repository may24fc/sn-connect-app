# Preview before commit, re-checked at commit

Split a bulk write into a read-only preview the user reviews, and a commit that re-validates everything on the server and reports per-item results.

## What it is

A bulk write (an import, a batch update) runs in two steps. The **preview** parses the input, validates it and finds conflicts such as duplicates, without writing anything. The user reviews and edits the result. The **commit** then sends the reviewed items, and the server re-validates every one, because the data may have changed since the preview. Instead of failing the whole batch on one bad item, the commit returns a result per item; HTTP `207 Multi-Status` is the conventional status for "some succeeded, some did not".

## Why it matters

Machine-produced input (OCR, spreadsheets, model output) needs a human look before it becomes a record. The preview cannot be trusted on its own, though: another user can create the duplicate between preview and commit, and the browser's view of the data is usually partial (paged, filtered, capped). Re-checking at commit is what keeps the database consistent; the preview is what keeps the user in control.

The subtle failure is a re-check that silently changes what the user chose, for example retargeting an "update this existing record" choice to a different record. State the invariant explicitly: a re-check may flag a conflict, but never silently changes an explicit choice.

## When not to use it

- Single-item writes, where the form itself is the preview.
- Machine-to-machine imports with no human to review.

## How we apply it in this codebase

- The preview is a separate read-only route (no writes, no audit rows); the commit is its own route with its own rate limit ([Per-user rate limits](per-user-rate-limits.md)).
- Share the classification logic between the two routes so preview and commit cannot disagree about what counts as a duplicate.
- Classify the commit as server-confirmed (`docs/apps/web/architecture/optimistic-ui.md`, which lists imports among server-confirmed mutations): rows leave the review grid only after the server answers.
- If the user edits a row after the preview, mark the preview stale and re-run it before committing.
- Make the commit safe to retry with an [idempotency key](idempotent-commit-with-client-key.md).
- When briefing a fix for a review finding in this area, name the invariant, not just the one failing case.

## Seen in

- [UHP outreach contact import, pattern 5](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#5-preview-before-commit-re-checked-at-commit): a read-only `check` route, re-classification at commit with a `207` response, and a dialog that re-checks before saving; a review Blocker about silently retargeted updates took four rounds until the invariant was stated.

## References

- RFC 4918 §11.1, HTTP 207 Multi-Status: https://www.rfc-editor.org/rfc/rfc4918#section-11.1
