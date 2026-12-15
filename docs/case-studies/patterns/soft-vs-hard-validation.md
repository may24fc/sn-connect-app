# Soft validation versus hard validation

Split validation results into problems that block the action and warnings the user can approve, so a rule's false positives never block a whole batch.

## What it is

Some checks are certain: a required field is empty, or a value exceeds a length the database enforces. Others are guesses: an email regex rejects a real but unusual address, or OCR text looks wrong but is not. This pattern treats them differently:

- **Problems (hard).** The action cannot succeed. Disable it and say why.
- **Warnings (soft).** The rule may be wrong about this value. Flag it, let the user approve it inline, keep the action enabled, and confirm once with a summary before saving.

On save, unapproved warned values are dropped or defaulted. Approved values are sent with an explicit flag, and the server applies a relaxed but still bounded check to them.

## Why it matters

Treating a guess as a hard rule means one false positive disables the whole action. In a 50-row import, one odd email blocks the other 49 rows, and the user's only way forward is to delete good data. Treating every rule as soft has the opposite failure: bad data saved without anyone looking. Keeping the two as separate functions makes each easy to unit test and stops a warning from quietly becoming a blocker.

## When not to use it

- Rules with no false positives (required fields, database-enforced limits).
- Values where a wrong one causes harm a confirmation dialog will not prevent (payments, permissions).

## How we apply it in this codebase

- The repo standard is `.github/skills/reuse-existing-ui/SKILL.md` "Soft validation". In short:
  - flag, don't block;
  - approve inline with an `outline` / `sm` `Button` that has `aria-pressed`;
  - editing the value resets the approval;
  - unapproved values are not sent;
  - the primary action stays enabled and opens a non-destructive confirmation with counts;
  - hard problems still disable the action, and the footer always says why, with a `Show` link to the first affected row.
- The reference implementation is the UHP contact import dialog and its pure rules in `apps/web/src/lib/uhp-import-client.ts`.
- The client never sends a value the server would reject: the server's relaxed rule for approved values lives in the shared schema ([Schema-first validation](schema-first-validation.md)).
- If approving or dropping a value changes data used by a server check (such as duplicate detection), treat it as an edit: mark the check stale and re-run it before saving ([Preview before commit](preview-then-commit.md)).

## Seen in

- [UHP outreach contact import, pattern 10](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#10-soft-validation-versus-hard-validation): before #61 one strict email failure disabled Import for the whole batch; emails are now warnings with a "Keep this email" toggle.
- [Unified access manager, pattern 13](../2026-12-15-unified-access-manager/04-patterns.md#13-soft-versus-hard-validation): an untouched legacy both-off scope is flagged and saved unchanged; a new or edited one is blocked, in the UI and in the RPC.

## References

- WAI-ARIA Authoring Practices, button pattern (toggle buttons with `aria-pressed`): https://www.w3.org/WAI/ARIA/apg/patterns/button/
