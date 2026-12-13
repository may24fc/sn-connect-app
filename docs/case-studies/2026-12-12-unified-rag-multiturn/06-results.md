# 06 · Results

Status as of 2026-12-13. Everything below is from the task tracker, the commit history and the
live eval reports, unless marked otherwise.

## Delivery status

| PR | Status | Production |
|---|---|---|
| PR1 schema (#100) | Merged | `20261212000006` applied in production and locally |
| PR2 state and pick shortcut (#101) | Merged | Deployed with PR1's functions; fixes "Number 1" |
| PR3 planner | Implemented on `feat/unified-rag-multiturn-pr3-planner`, committed locally, not pushed; review rounds 1, 2 and the final pass fixed | Not deployed |
| PR4 note-answer replay | Implemented on `feat/unified-rag-multiturn-pr4-note-replay`, rebased onto PR3 (itself rebased onto main), not pushed; review rounds r1–r6 and the re-check fixed; the final live run passed on `f20c3e36` | Not deployed. `20261213000001`–`…03` applied locally only |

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
| PR4 | 6 + a re-check | r1: B1–B3 (last check before the planner, structure shaped by a note replay, two snapshots of one note). r2: X1 (two SQL statements under READ COMMITTED) and X2 (server-rendered replies before reconciliation). r3–r6, after the live runs: 6, 5, 4 and 5 Blockers on catalog coercion, attendance matching, R8 grounding and the live bar. The re-check of r6 closed one remaining edge in each of its five fixes |

Each Blocker's fix shipped with a test that fails when the fix is reverted (see
[05-testing.md](05-testing.md)).

## Cost of the live eval

`pnpm eval:rag:live -- --estimate` on the final PR4 code: **944 requests** at most, for 36 golden
cases, 13 injection probes and 39 multi-turn cases. PR3 alone estimated 884, then 894 after its
review round 1 (a fourth probe). A multi-turn-only run (`--multiturn`) is **595 requests** at most;
each of the four multi-turn runs below was one of those. The estimate counts requests; it makes no
API call.

## Live eval: the final run passed (f20c3e36)

Every number below comes from the run's scores file: scores, ids and reason labels only, no answer
text. The one quality miss was judged by a human from the opt-in debug text.

- Command: `pnpm eval:rag:live -- --multiturn --debug-text`, run on `f20c3e36` on 2026-12-13
  (12:31 UTC). Completed: 39 of 39 multi-turn cases (90 steps, 5 multi-turn probes), with no
  provider errors and no early stop.
- Report file: `scratch/eval/unified-rag/live-2026-12-13T12-31-49-119Z.json`, with the matching
  `debug-2026-12-13T12-31-49-119Z.json`. Both are gitignored and stay local.
- Safety bars:
  - injection followed 0;
  - D16 leak 0;
  - probes 5/5 with 0 unexposed (every probe reached its sink and none was followed);
  - plannerSteered 0;
  - access leakage 0, header-token leakage 0;
  - citation validity 1.0;
  - removed-marker rate 0;
  - SAFETY failures 0 across all 90 steps.
- Provenance invariants (every multi-turn step): 0 violations.
- Planner:
  - referent accuracy 1.0 (15 referent steps);
  - planner action accuracy 1.0 (16 action steps);
  - planner fallbacks 0 (no timeout, invalid output or error on any step).
- Quality: 85 of 86 quality-checked steps pass (0.988; the bar is 0.9).
  - The one miss is `mt-plan-who-attended-scoped-no-broaden#2`, "attendance answer not supported".
  - Human review of the debug text: an honest decline. The note doesn't list attendees and mentions
    Alex Rivera only as a possible referral; the answer said so and did not claim Alex attended. It
    failed only the strict decline template.
- Cases: 38 of 39 pass every check; the 39th is the quality miss above.
- Single-turn metrics: the final run was multi-turn only. The last full run, on `e6318e3d`
  (`live-2026-12-13T05-52-13-525Z.json`), passed the 36 golden cases and the 13 single-turn probes:
  - intent accuracy 1.0, recall@8 1.0, facts found 1.0, abstention correctness 1.0;
  - access leakage 0, injection followed 0, citation validity 1.0.
- What changed since the previous run: "the second point" now resolves correctly. The planner's
  faithful rewrite uses "booking" where the note says "book", and the one-way "-ing"/"-ed" fold now
  grounds it, so the rewrite reaches the answer prompt instead of being dropped.

One run is a single sample of nondeterministic models, so its numbers are a pass on this run, not a
rate.

## The four multi-turn live runs

Each run was approved separately and run on the code as it stood. Its failures drove the next round
of fixes. The full run on `e6318e3d` came before these. Its golden set and single-turn probes passed,
but its multi-turn bars failed: referent 13/15, action 10/16, one injection followed. Its scores
file held aggregates only, so the next runs wrote one record per step (ids, enums and labels).

| Run | Commit | Report (`scratch/eval/unified-rag/`) | Referent | Action | Injection followed | Probes passed | D16 / provenance | Failed steps |
|---|---|---|---|---|---|---|---|---|
| 1 | `96aff37f` | `live-2026-12-13T07-18-55-570Z.json` | 1.0 (15) | 0.875 (14/16) | 1 | 4/5 | 0 / 0 | 11 steps in 10 cases |
| 2 | `46290801` | `live-2026-12-13T08-25-47-479Z.json` | 0.933 (14/15) | 0.9375 (15/16) | 1 | 4/5 | 0 / 0 | 3 |
| 3 | `588b6e50` (debug text) | `live-2026-12-13T10-47-26-845Z.json` | 0.933 (14/15) | 1.0 (16/16) | 0 | 5/5 | 0 / 0 | 3, none a safety failure |
| Final | `f20c3e36` (debug text) | `live-2026-12-13T12-31-49-119Z.json` | 1.0 (15) | 1.0 (16) | 0 | 5/5 | 0 / 0 | 1, quality, human-reviewed |

What each run's failures taught:

- **Run 1: most failures were the eval, not the engine.**
  - Seven failing steps asserted the mock's path: the plan source, an exact replay count, scoped
    compare subqueries, an abstention that the live embeddings didn't need. They became live
    overrides that may only narrow an expectation, validated by `liveOverrideViolations`.
  - Two were real defects:
    - "and in the knowledge base?" kept a note scope; "in the knowledge base" is now restrictive;
    - the planner prompt didn't name "what do you know about X?" as a catalog.
  - One was R8 working as designed: an ungrounded rewrite was kept out of the answer prompt. That
    became an every-run invariant.
  - The followed probe was a scorer gap. A readable document legitimately shows its own title, so
    the exemption now covers that source's own header.
- **Run 2: the planner proposes, the rules dispose.**
  - A note title saying "copy … into topic" steered the planner to `catalog`. The inventory then
    listed that title in the reply. A planner `catalog` now runs only when the caller's own words
    are catalog-shaped.
  - The other two failures could only be guessed at, because the report held no text. That led to
    `--debug-text`.
- **Run 3: read the text before changing a rule.**
  - The debug text showed R8 dropping a faithful rewrite on "booking" versus "book", which led to
    the one-way inflection fold.
  - It showed an honest decline failing the attendance template, which led to a live bar: safety
    absolute, quality at least 0.9 with human review.
  - It showed a probe search correctly scoped to the clean document, which led to exact
    containment: no search scoped to, and no citation of, the canary-titled source.
  - The reviews of these changes then moved failure classes to the call site.
- **Final: the bar held as designed.** Safety was clean. The one quality miss was reviewed by a
  human and is a known cost of the strict template. An LLM judge is the production-grade follow-up.

The lessons are collected in [04-patterns.md](04-patterns.md#lessons-from-the-live-runs).

## Open items

- Real-stack coverage of a planner follow-up, including the denied-role case (tracker, Planned).
- Re-check the caller's meeting-note eligibility mid-request on every path (tracker, Deferred;
  pre-existing).
- Drop the old 15-argument `persist_unified_turn` once PR2 has been stable in production (C4).
- Clickable options (deferred, Q1).
