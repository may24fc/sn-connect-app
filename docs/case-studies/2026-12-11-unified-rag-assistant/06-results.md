# 06 · Results

This file is completed before PR6. Until then each PR records its production results here.

## PR2 · Sync and backfill

### Follow-up: one note failed to publish

The first production backfill indexed 579 of 580 eligible notes (7,815 chunks, 6.33 million
embedding tokens), and one note failed with `write_failed`. The follow-up (#89, `01ca2a67`)
staged each note's chunks in bounded requests bound to one attempt, checked every staged chunk
against the note's own text, made the server alone decide whether a ready set is valid, and
classified write failures. Its three migrations (`20261211000008`, `20261211000009`,
`20261211000010`) are in production; the dry run before the push listed exactly those three.

Production results, as counts only (no note ids, titles or text):

| Step | Result |
|---|---|
| Backfill retry (`:apply`) | 1 note selected (63,572 characters, 22 chunks), indexed |
| `--verify` dry run | 580 checked, 580 valid, 0 invalid |

Every eligible note now has a ready index that the server's own check calls valid. The retried
note was about a third of the size cap, so the single large request was not what failed; the
original failure was one of the transient classes the follow-up now reports by name.
