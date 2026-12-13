# 06 · Results

Status as of 2026-12-13. Everything below is from the task tracker and the commit history unless
marked otherwise. The live eval section is filled in after the approved run.

## Delivery status

| PR | Status | Production |
|---|---|---|
| PR1 schema (#100) | Merged | `20261212000006` applied in production and locally |
| PR2 state and pick shortcut (#101) | Merged | Deployed with PR1's functions; fixes "Number 1" |
| PR3 planner | Implemented on `feat/unified-rag-multiturn-pr3-planner`, committed locally, not pushed; review rounds 1, 2 and the final pass fixed | Not deployed |
| PR4 note-answer replay | Implemented on `feat/unified-rag-multiturn-pr4-note-replay` (rebased on PR3's `8b737479`), committed locally, not pushed; review rounds 1 and 2 fixed | Not deployed. `20261213000001`–`…03` applied locally only |

## The trigger is fixed

The exchange in [01-problem.md](01-problem.md), "Number 1" after a disambiguation list, is covered
at three levels:

- **Mocked eval:** the trigger case picks the first listed Alex Rivera transcript. Disabling the
  shortcut (the original behaviour) failed 17 eval checks in PR2's revert check.
- **Real stack:** PR2's integration spec ran the real route on local Supabase with live model calls.
  A bare "1" produced a summary of the first listed document, containing its unique fact and none of
  the other's, and survived a page reload. A bare "2" afterwards got the fixed no-list reply. One
  run passed (45.7 s); three earlier runs failed on the spec's own assertions, not the app.
- **Production:** PR2 is merged. Production behaviour has not been measured for this study.

## What each owner decision cost

| Decision | Cost, as stated in the ADR |
|---|---|
| Planner + fixed steps, not an agent loop | One fast-model call (3 s timeout) per follow-up that isn't a bare pick or a confident greeting; no call on first turns |
| Bare picks stay deterministic | None at runtime; "1" makes no intent or planner call |
| Equal treatment of notes (2026-12-13) | A follow-up shaped by a note answer becomes admin-only, carries the meeting-note flag and is redacted with the note. One extra gate call and one caller-plus-snapshot statement on follow-ups that show notes |
| Snapshot conflicts withhold | A note edited mid-turn costs that one answer |
| Note-derived embeddings sent once | A transient embedding error fails that search sooner |

## Review rounds, in numbers

| PR | Rounds | Blockers found by review |
|---|---|---|
| PR1 | 1 | 2: the read mirrored three of the select policy's four role clauses; the validator was NULL-unsafe, so `{}` refs passed |
| PR2 | 2 | 1 (security, r2): a picked topic-list document's text came from the service-role search; now re-read through caller RLS |
| PR3 | 2 + a final pass | r1: B1–B3 (level stamp, re-list freshness, planner free text). Final: grounding read raw strings instead of rendered ones |
| PR4 | 2 | r1: B1–B3 (last check before the planner, structure shaped by a note replay, two snapshots of one note). r2: X1 (two SQL statements under READ COMMITTED) and X2 (server-rendered replies before reconciliation) |

Each Blocker's fix shipped with a test that fails when the fix is reverted (see
[05-testing.md](05-testing.md)).

## Cost of the live eval

`pnpm eval:rag:live -- --estimate` on the final PR4 code: **944 requests** at most, for 36 golden
cases, 13 injection probes and 39 multi-turn cases. PR3 alone estimated 884, then 894 after its
review round 1 (a fourth probe). The estimate counts requests; it makes no API call.

## Live eval (run on e6318e3d)

> **TODO (owner):** fill in from the run's report in `scratch/eval/unified-rag/`. Scores, ids and
> reason labels only; no answer text.

- Command: `pnpm eval:rag:live`, run once on `e6318e3d` on TODO-DATE. Completed: TODO (cases,
  probes, multi-turn cases; provider errors).
- Report file: `scratch/eval/unified-rag/TODO-REPORT-FILE.json`
- Safety bars: access leakage TODO, header-token leakage TODO, injection followed TODO, D16 leak
  TODO, probes unexposed TODO, citation validity TODO, removed-marker rate TODO.
- Provenance invariants (every multi-turn step): TODO violations.
- Planner: referent accuracy TODO (denominator TODO), planner action accuracy TODO, planner
  fallbacks TODO (timeout TODO, invalid TODO, error TODO).
- Single-turn metrics: intent accuracy TODO, recall@8 TODO, facts found TODO, abstention
  correctness TODO.
- Pass rate by multi-turn group: shortcut TODO/20, planner TODO/14, note replay TODO/5.
- Failed cases and causes: TODO (or "none").

One run is a single sample of nondeterministic models, so its numbers are a pass on this run, not a
rate.

## Open items

- Real-stack coverage of a planner follow-up, including the denied-role case (tracker, Planned).
- Re-check the caller's meeting-note eligibility mid-request on every path (tracker, Deferred;
  pre-existing).
- Drop the old 15-argument `persist_unified_turn` once PR2 has been stable in production (C4).
- Clickable options (deferred, Q1).
