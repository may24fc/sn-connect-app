# One bounded parser that both validates and extracts

For untrusted file formats, use one parser whose reading is the validation, and bound its memory use by construction.

## What it is

A common design puts a cheap "preflight" check in front of a full parsing library: the preflight decides whether the file is safe, then the library reads it. The two are different programs reading the same bytes, and they will disagree on some input. That disagreement is a **parser differential**: the preflight sees a harmless file, the library sees something else. The attacker controls the input, so they pick exactly the bytes where the two disagree.

The pattern is to use a single parser. Its reading is the validation. It stops early and caps field sizes, row counts and total allocation while it reads, rather than checking limits after the whole file is in memory.

## Why it matters

Untrusted files reach server functions with limited memory and time. Container formats (XLSX is a zip of XML files) add decompression bombs, entity expansion and archive tricks on top of the format itself. A preflight never covers everything the real parser reads, so each review finds another gap. Choosing the simplest format that meets the need (CSV over XLSX, for example) often removes the hardest class of risk entirely.

## When not to use it

Formats with a mature, maintained parser that already exposes hard limits you can set. Configure that parser's limits instead of writing your own.

## How we apply it in this codebase

- `.github/agents/planner.md` (step 3) makes this a planning rule for uploaded binary or container formats (zip, XLSX, PDF, images): "one parser both validates and extracts, never a preflight in front of a different parser".
- Before choosing a library, ask the `researcher` what it actually reads and what real producers emit. If the format adds a new class of risk, offer the user a simpler format as an option before the contract is fixed.
- A new parser for an untrusted format is its own risk class; ship it in its own PR ([Split PRs by risk class](split-prs-by-risk-class.md)).
- Decode text strictly (`TextDecoder` with `fatal: true`) so invalid bytes fail instead of becoming replacement characters.
- When parsed cells are later exported to a spreadsheet, guard against formula injection (cells starting with `=`, `+`, `-`, `@`).
- Log only an error class or code from the parser, never its message; messages can quote cell text ([Counts-only logging and trace hygiene](counts-only-logging-and-trace-hygiene.md)).

## Seen in

- [UHP outreach contact import, pattern 12](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#12-one-bounded-parser-that-both-validates-and-extracts): an XLSX preflight in front of `exceljs` produced seven parser-differential Blockers over two review rounds; the feature shipped a bounded CSV parser instead.

## References

- RFC 4180 (CSV): https://www.rfc-editor.org/rfc/rfc4180
- OWASP XXE Prevention Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/XML_External_Entity_Prevention_Cheat_Sheet.html
- MDN, `TextDecoder` (`fatal`): https://developer.mozilla.org/en-US/docs/Web/API/TextDecoder/TextDecoder
- OWASP, CSV Injection: https://community.owasp.org/attacks/CSV_Injection
