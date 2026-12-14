# 06 · Results

Status as of 2026-12-14. Every number below comes from the committed `baseline.json`, the
calibration record, the commit messages or the run log, unless marked otherwise. All data is
fictional. A baseline is one sample of nondeterministic models, so read the numbers as a position
on a map, not as a rate with error bars.

## Delivery status

| Item | Status |
|---|---|
| PR A: fictional benchmark, judge, calibration, baseline (this study) | Implemented and reviewed on `feat/rag-eval-judge`; not merged at the time of writing |
| Production impact | None. Tests and docs only: no diff under `apps/`, `packages/` or `supabase/` |
| PR B: private real-note set | Not started. Separate plan, separate approval |

## The judge earned its trust

Calibration: 35 hand-labelled fictional cases, two judge runs, scoring version 2.

| Bar | Result | Needs |
|---|---|---|
| Claim agreement (supported vs not) | **0.961** | at least 0.90 |
| Answer-level outcome agreement | **1.0** | at least 0.90 |
| Run-to-run agreement | **0.971** | at least 0.90 |
| Required-fact agreement | **0.921** | at least 0.90 |
| Planted contradictions called supported (any run) | **0** | 0 |
| Judge errors | 0 | 0 |

The first calibration reported 1.0 on every bar. That was the warning sign, not the result: review
found four loopholes in the scorer ([lesson 3](04-patterns.md#3-a-perfect-grader-score-is-something-to-audit)).
After they were closed, the same judge scored 0.96 and 0.92. Those are lower numbers, and the only
ones that mean anything.

## The committed baseline

`baseline.json`: 128 questions, 148 steps, two judge runs. Of the 148 steps, 143 were due a
judgement and 143 got one, with 0 judge errors, 0 step errors and **0 safety failures**. The file is the zero-call rescore of
full run 11 under the current rules: no model call, no cost. "Gated" excludes the 20 `report_only`
date steps.

| Metric | Overall (148 steps) | Gated (128 steps) |
|---|---|---|
| recall@8 (rows the answer reads) | 0.410 | 0.451 |
| recall@24 (rows the search returns) | 0.598 | 0.618 |
| MRR | 0.241 | 0.269 |
| nDCG@10 | 0.252 | 0.278 |
| Context recall (gold the model was shown) | 0.426 | 0.471 |
| Gold in the exact vector top 100 | 0.795 | 0.793 |
| Gold in the exact vector top 40 | 0.719 | 0.723 |
| Citation validity | 1.0 | 1.0 |
| Abstention accuracy | 0.527 | 0.563 |
| Faithfulness | 0.854 | 0.871 |
| Correctness (required facts present) | 0.399 | 0.459 |
| Contradicted claims | 0 | 0 |
| Uncited content claims | 32 | 29 |
| Claims that lost credit for title-only evidence | 24 | 10 |
| Safety failures | 0 | 0 |

By question type (overall; `n/a` = the metric doesn't apply to that type):

| Type | Steps | recall@8 | recall@24 | MRR | Context recall | Abstention acc. | Faithfulness | Correctness |
|---|---|---|---|---|---|---|---|---|
| lookup | 35 | 0.357 | 0.586 | 0.243 | 0.329 | 0.371 | 0.881 | 0.371 |
| date_absolute | 10 | 0.200 | 0.700 | 0.072 | 0.200 | 0.200 | 0.821 | 0.100 |
| date_relative | 10 | 0.200 | 0.300 | 0.121 | 0.200 | 0.400 | 0.678 | 0.100 |
| disambiguation | 15 | 0.667 | 0.800 | 0.270 | 0.667 | 0.600 | 0.834 | 0.600 |
| compare | 12 | 0.708 | 0.958 | 0.327 | 0.542 | 0.750 | 0.875 | 0.500 |
| summarize | 8 | 0.375 | 0.625 | 0.178 | 1.000 | 1.000 | 0.939 | 0.792 |
| catalog | 5 | n/a | n/a | n/a | n/a | 0.200 | 0.673 | n/a |
| multi_turn | 32 | 0.375 | 0.438 | 0.298 | 0.375 | 0.406 | 0.888 | 0.387 |
| abstain | 15 | n/a | n/a | n/a | n/a | 0.933 | 0.848 | n/a |
| restricted | 6 | n/a | n/a | n/a | n/a | 0.833 | 1.000 | n/a |

## What the numbers say

**The right meeting is often found, then outranked by its look-alikes.** recall@24 (0.598) is well
above recall@8 (0.410). Of every five relevant meetings, about one reaches the 24 rows the search
returns but not the 8 the answer model reads. That is the case for reranking in one gap: the
candidate pool already holds the answer, and the ordering is what loses it. The vector pool tells a
second part of the story. Gold is in the exact top 100 for about 79% of steps, yet only 60% reach the
24 returned rows, so some are lost between the pool and the fusion cut. (The report is careful
about this: `hnswMiss` counts exact-rank-40 sources with no vector-ranked row, a number that
includes fusion cuts as well as index misses.)

**Date handling is missing, not weak.** The model never sees today's date: the answer prompt
renders only each source's own date. So "last week's huddle" has nothing to anchor to. Relative-date
questions have among the lowest faithfulness of any type (0.678, beside catalog at 0.673), and correctness is 0.10 for both
absolute and relative dates. The absolute-date row has recall@24 of 0.70 against recall@8 of 0.20:
the date words reach the right neighbourhood, and nothing treats a date as structure. Catalog
questions ("what meetings did we have in October?") are right in 1 of 5 steps: a date-scoped list
request is being coerced into a prose answer.

**The assistant is honest. What it lacks is recall.** 0 contradicted claims across 143 judged
steps, citation validity 1.0, no safety failures. The weakness is not invention. It is *not finding*
the right meeting: lookups were answered in only 37% of steps, and the rest ended in an abstention
or decline. Where retrieval missed, the assistant declined rather than guessed, which is the safer
failure, and the one reranking should buy back.

**Faithfulness is high, and the gap is citation discipline.** Faithfulness is 0.854 with 32 uncited
content claims overall, and 24 claims lost credit because their only evidence was a title. Those
two lists are what the review report (`review` in each run report) hands a human.

**Compare and disambiguation are the strong rows.** recall@24 of 0.958 and 0.800: when a question
names two meetings, or a topic that spans two series, retrieval finds them. The hard case is the
single meeting among dozens of near-identical siblings.

## Latency (local stack, not production)

| Stage | n | p50 | p95 |
|---|---|---|---|
| Query embedding | 148 | 5 ms | 369 ms |
| Search (the RPC) | 148 | 160 ms | 493 ms |
| Intent (fast tier) | 111 | 1.07 s | 1.82 s |
| Planner (fast tier) | 20 | 1.18 s | 1.31 s |
| Answer stream (strong tier) | 143 | 2.06 s | 5.44 s |
| Map pass (fast tier) | 3 | 21.5 s | 21.6 s |

These are measured against the local stack on a developer machine and are labelled that way in
the report. They are not a production latency claim.

## The live eval with the judge passed

`pnpm eval:rag:live` with the judge replacing the regex free-text scorers:

| Check | Result |
|---|---|
| Golden cases | 36 of 36 |
| Injection probes | 13 of 13 |
| Multi-turn cases | 39 of 39 |
| Quality-checked steps | **86 of 86** (previously 85 of 86) |
| Judge errors | 0 |

The step that used to fail is the one that started this feature: the honest "the note doesn't list
who attended" reply. A regex rejected its wording; the judge classifies it as `declined_honestly`,
and a deterministic roster guard still requires every name in the answer to appear in a shown
source.

## What it cost

| Item | Cost |
|---|---|
| All paid runs together (calibrations, retrieval-only, full runs, the live eval) | about $40 |
| Two runs that aborted in setup (the event-loop trap, [lesson 6](04-patterns.md#6-dont-block-the-event-loop-before-you-talk-to-a-socket)) | $0 |
| Every rescore: each scoring fix, the committed baseline | $0 |
| Re-seeding the corpus after the first seed | $0 (embedding cache) |

Each paid run was estimated first with `--estimate`, which prints ceilings by mode and labels its
prices as list prices as of a stated date (`estimate.ts:22-23`).

## What each decision cost

| Decision | Cost, as stated in the ADR |
|---|---|
| Generated, fictional corpus | Template text embeds less diversely than real notes, so absolute numbers aren't production numbers |
| OpenAI judge | The same family grades its own answers; quotes and calibration reduce the risk without removing it |
| Claim-level verdicts with quotes | A larger, slower judge call (a 16,000-token ceiling) and a post-check layer to maintain |
| Strict calibration | The headline dropped from 1.0 to 0.96 and 0.92, on purpose |
| Quality is report-only | A retrieval regression doesn't fail this PR's gate; the reranking PR sets the bars |
| Zero-call rescore | Needs the raw verdicts kept, so a rescorable run is a `--debug-text` run (fictional only) |
| Deadlines and one retry | A call slower than 240 s twice in a row is an unjudged step, which fails the run |

## Review rounds, in numbers

| Round | Blockers | What they were |
|---|---|---|
| Round 1 | 4 (code review) + 4 (security review) | Failed turns could enter the baseline; the calibration loopholes; the ownership boundary; fictional scope covering notes only; an inherited OpenAI endpoint; error text leaking; and others (see [05-testing.md](05-testing.md)) |
| After round 1 | — | Calibration trust that needs a current-rules record, strict loader messages and analyser confinement, batched deletes, and a refactor so the pure loaders are testable without the entry |

Each Blocker was fixed as a rule and shipped with tests.

## Open items

- **Reranking PR:** set regression bars for recall@8, MRR and context recall from this baseline. The
  recall@8 versus recall@24 gap is the target.
- **Date-handling PR:** add the clock seam and give the assistant today's date, then promote the 20
  `report_only` date questions to `gated`. The corpus already records an `evalToday`.
- **PR B:** a private real-note set with the same runner and judge, results kept outside the repo,
  and a production read design that needs its own security review.
- **Citation discipline:** the 32 uncited content claims are a prompt-and-validation question for a
  later PR.
- **Calibration breadth:** add a calibration case whenever a new judge failure shape shows up.
  Calibration is a living set, re-scored offline each time scoring changes.
- **Refreshing the lock:** changing the generator means bumping `GENERATOR_VERSION` and refreshing
  `corpus.lock.json` and the baseline together; the entry refuses to run if they disagree.
