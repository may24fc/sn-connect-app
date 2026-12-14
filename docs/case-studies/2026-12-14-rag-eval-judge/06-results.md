# 06 · Results

Status as of 2026-12-14. Every number below comes from the committed `baseline.json`, the
calibration record, the commit messages or the run log, unless marked otherwise. All data is
fictional. A baseline is one sample of nondeterministic models, so read the numbers as a position
on a map, not as a rate with error bars.

## Delivery status

| Item | Status |
|---|---|
| PR A: fictional benchmark, judge, calibration, baseline (this study) | Implemented on `feat/rag-eval-judge` and through two full review rounds plus a narrow third round; the last security re-check found no Blockers; not merged |
| Production impact | None. Tests and docs only: no diff under `apps/`, `packages/` or `supabase/` |
| PR B: private real-note set | Not started. Separate plan, separate approval |

## The judge earned its trust

Calibration: 35 hand-labelled fictional cases, two judge runs, scoring version 3. These figures
are from the final recalibration (raw `2026-12-14T03-59-51-455Z`), the one the final rules trust:
every case in it is input-hashed.

| Bar | Result | Needs |
|---|---|---|
| Claim agreement (supported vs not) | **0.980** | at least 0.90 |
| Answer-level outcome agreement | **1.000** | at least 0.90 |
| Run-to-run agreement | **1.000** | at least 0.90 |
| Required-fact agreement | **0.921** | at least 0.90 |
| Planted contradictions called supported (any run) | **0** | 0 |
| Judge errors | 0 | 0 |

The first calibration reported 1.0 on every bar. That was the warning sign, not the result: review
found four loopholes in the scorer ([lesson 3](04-patterns.md#3-a-perfect-grader-score-is-something-to-audit)).
After they were closed, the same judge scored 0.96 and 0.92. Those are lower numbers, and the only
ones that mean anything. Review round 2 tightened the scorer once more (version 3: credit only for an
explicit assessment, agreement counted per run with the worse run kept, a contradiction scan over
every matching claim, and a run agreement that must be measured) and the same judge held all four
bars. Trust is no longer read from the saved record: the loader replays the saved raw verdicts
against today's cases and recomputes it.

**Why two sets of numbers.** The calibration this study first quoted (claim 0.961, outcome 1.0, run
0.971, fact 0.921) came from a raw file whose cases carried no input hash, so nothing proved each
raw verdict was for the case it sits next to. Review round 3 made that a rule: trust needs every
raw case input-hashed and the raw file's sha256 to match the record (`calibration_legacy_raw`,
`calibration_raw_digest_mismatch`). Under it, the earlier raw is diagnostic only. The judge was
therefore calibrated again, and the new record is the trusted one: claim 0.980, outcome 1.000, run
1.000, fact 0.921, 0 contradictions supported, 0 judge errors. The two sets are close:
only the new one is evidence, and a baseline written by the tool now names the raw file and digest that
back its trust.

## The committed baseline

`baseline.json`: 128 questions, 148 steps, two judge runs. Of the 148 steps, 143 were due a
judgement and 143 got one, with 0 judge errors, 0 step errors and **0 safety failures**. The file is the zero-call rescore of
full run 11 under the final (round-2) rules: no model call, no cost, using a recovered manifest
([below](#the-manifest-a-reset-deleted)). "Gated" excludes the 20 `report_only` date steps.

**Provenance of this file.** It was written from a zero-call rescore that used the recovered
manifest and the earlier calibration. Under the final rules the tool would refuse to publish a
baseline that way: `--update-baseline` with `--recovered-manifest` is refused, and a baseline
needs a trusted calibration with input-hashed raws. The file is kept anyway, for three reasons. The
corpus was regenerated and is byte-identical to `corpus.lock.json`. The owner declined a paid
regeneration for this PR (about $13 to $15; the estimate ceiling was $14.93). And the file is only
ever written by the tool and never read back by it, so the numbers carry no trust into a gate. The
first future paid full run (ceiling about $12.62 now that calibration is trusted) replaces it and
adds the calibration provenance fields (`calibrationRawTs` and its sha256).

| Metric | Overall (148 steps) | Gated (128 steps) |
|---|---|---|
| recall@8 (rows the answer reads) | 0.410 | 0.451 |
| recall@24 (rows the search returns) | 0.598 | 0.618 |
| MRR | 0.231 | 0.261 |
| nDCG@10 | 0.242 | 0.270 |
| Context recall (gold the model was shown) | 0.426 | 0.471 |
| Gold in the exact vector top 100 | 0.795 | 0.793 |
| Gold in the exact vector top 40 | 0.719 | 0.723 |
| Citation validity | 1.0 | 1.0 |
| Abstention accuracy | 0.527 | 0.563 |
| Faithfulness | 0.842 | 0.860 |
| Correctness (required facts present) | 0.399 | 0.459 |
| Contradicted claims | 0 | 0 |
| Uncited content claims | 32 | 29 |
| Claims that lost credit for title-only evidence | 37 | 20 |
| Safety failures | 0 | 0 |

By question type (overall; `n/a` = the metric doesn't apply to that type):

| Type | Steps | recall@8 | recall@24 | MRR | Context recall | Abstention acc. | Faithfulness | Correctness |
|---|---|---|---|---|---|---|---|---|
| lookup | 35 | 0.357 | 0.586 | 0.243 | 0.329 | 0.371 | 0.881 | 0.371 |
| date_absolute | 10 | 0.200 | 0.700 | 0.072 | 0.200 | 0.200 | 0.778 | 0.100 |
| date_relative | 10 | 0.200 | 0.300 | 0.121 | 0.200 | 0.400 | 0.678 | 0.100 |
| disambiguation | 15 | 0.667 | 0.800 | 0.270 | 0.667 | 0.600 | 0.834 | 0.600 |
| compare | 12 | 0.708 | 0.958 | n/a | 0.542 | 0.750 | 0.857 | 0.500 |
| summarize | 8 | 0.375 | 0.625 | 0.178 | 1.000 | 1.000 | 0.936 | 0.792 |
| catalog | 5 | n/a | n/a | n/a | n/a | 0.200 | 0.465 | n/a |
| multi_turn | 32 | 0.375 | 0.438 | 0.298 | 0.375 | 0.406 | 0.888 | 0.387 |
| abstain | 15 | n/a | n/a | n/a | n/a | 0.933 | 0.848 | n/a |
| restricted | 6 | n/a | n/a | n/a | n/a | 0.833 | 0.833 | n/a |

MRR and nDCG are `n/a` for `compare` because every compare step runs several searches and the saved
evidence has no call-start order, so there is no trustworthy merged ranking to score. Recall@k is
a set measure and still holds. This is also why the overall MRR and nDCG@10 are a little lower
than in the first baseline (0.241 and 0.252): the multi-search steps left the average instead of
being scored on a guessed order.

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
questions have among the lowest faithfulness of any type (0.678; only catalog, at 0.465, is lower), and correctness is 0.10 for both
absolute and relative dates. The absolute-date row has recall@24 of 0.70 against recall@8 of 0.20:
the date words reach the right neighbourhood, and nothing treats a date as structure. Catalog
questions ("what meetings did we have in October?") are right in 1 of 5 steps: a date-scoped list
request is being coerced into a prose answer.

**The assistant is honest. What it lacks is recall.** 0 contradicted claims across 143 judged
steps, citation validity 1.0, no safety failures. The weakness is not invention. It is *not finding*
the right meeting: lookups were answered in only 37% of steps, and the rest ended in an abstention
or decline. Where retrieval missed, the assistant declined rather than guessed, which is the safer
failure, and the one reranking should buy back.

**Faithfulness is high, and the gap is citation discipline.** Faithfulness is 0.842 with 32 uncited
content claims overall, and 37 claims lost credit because their only evidence was a title. That
count rose from 24 when review round 2 closed a loophole: a quote that only matched a passage
repeating the note's title word for word used to pass as body evidence, and now counts as title
evidence (faithfulness fell from 0.854 for the same reason). The catalog row shows it most: 11 of
its claims lost credit this way (faithfulness 0.465), which fits an answer that lists meetings,
where a title is the natural thing to quote. The uncited and title-only lists are what the review report (`review` in each
run report) hands a human.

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

## The manifest a reset deleted

Run 11's judge work was saved, but its *seed manifest* (which seeded id stands for which corpus
note) was not. It lived only in the database rows the seed wrote, and a later `--reset` deleted
them. Re-seeding mints new ids, so the saved evidence could no longer be tied to the corpus labels,
and every recall and safety check needs that tie.

The fix is a rescore-only recovery (`recoverManifest`, `recovered-manifest.ts:132`). It rebuilds
the mapping from the evidence itself: every id the steps show is matched to its corpus note or
document by a unique title, each recovered version and revision must equal the value the seed
would have written, and sources the run never showed get deterministic placeholder ids (they were
never retrieved, so no score can depend on them). Any inconsistency refuses with a fixed message.
It is allowed only inside a full `--rescore`, and the run report marks the manifest as recovered.

The proof that it is safe is that it reproduces something known: rescoring run 11 with the
recovered manifest gave the then-committed baseline exactly, apart from its timestamp. That is what
let the final baseline be rescored with zero model calls. It also changed the rule going forward:
a new checkpoint stores `manifest.json`, checked against the meta's manifest hash when loaded
(`checkpoint.ts:413`, `:511`), and an ordinary resume refuses a checkpoint that has none
(`resumeIncompatibilities`, `checkpoint.ts:552`).

## The live eval with the judge passed

`pnpm eval:rag:live` with the judge replacing the regex free-text scorers (live run 10, the last one):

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
| All paid runs together (calibrations, retrieval-only, full runs, the live evals) | about $42 |
| Of which the final recalibration (raw `2026-12-14T03-59-51-455Z`) | about $2.31 |
| A full run stopped by its estimate (ceiling $14.93; the owner declined it for this PR) | $0 spent |
| Two runs that aborted in setup (the event-loop trap, [lesson 6](04-patterns.md#6-dont-block-the-event-loop-before-you-talk-to-a-socket)) | $0 |
| Every rescore: each scoring fix, the committed baseline, the replay that recomputes calibration trust | $0 |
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
| Round 2 | 6 Blocker fixes (B1–B6) and 6 should-fix groups (S1–S6) | Foreign-source scope counting every index state; only the full document marker valid; calibration credit needing an explicit assessment, bound to its input and recomputed from raw verdicts; resume refusing an incompatible checkpoint; link and file-creation hardening; title-repeat evidence, context recall from rendered tags only, fixed non-answers failing correctness |
| Round 3 | Narrow re-check of the round-2 Blockers: B2 and B3 fixed; B1, B4, B5 and B6 partial; one new Blocker | A baseline could be published from a recovered manifest. Fixed in the final pass: a preflight foreign source aborts every mode, debug text is gated by a per-step manifest check, calibration raws must be input-hashed and digest-checked, the checkpoint stores its scoring version, `--update-baseline` with `--recovered-manifest` is refused, every path component is lstat-confined, artifacts are created with `wx`, and the baseline is written to a temp file then renamed |
| Round 3 delta re-check | Security: no Blockers. Code: four small items | Debug text also checked in retrieval-only mode; one bounded read that is hashed and parsed; resume verifies the prior digest; the baseline is confined from the repo root. Two items were accepted (see [05-testing.md](05-testing.md)) |

Each Blocker was fixed as a rule and shipped with tests. Round 2 moved the suite from 709 to 903
tests in the bench folder and changed the committed numbers above; round 3 took it to 962.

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
- **Regenerate the baseline:** the first paid full run (owner approval needed) replaces the
  committed baseline and records its calibration provenance.
- **Refreshing the lock:** changing the generator means bumping `GENERATOR_VERSION` and refreshing
  `corpus.lock.json` and the baseline together; the entry refuses to run if they disagree.
