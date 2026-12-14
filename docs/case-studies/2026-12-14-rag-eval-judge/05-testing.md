# 05 · Testing

Counts come from a vitest run of `tests/eval/rag-bench` and `tests/eval/unified-rag` on
2026-12-14, at the final commit of the PR: 18 files, 1,111 tests (962 in the bench folder, 149 in `run.test.ts`), all passing, with no key, no network and no database. The live
numbers come from the committed `baseline.json`, `calibration.json` and the run log; they were
not re-run for this study. `pnpm typecheck` and `pnpm lint` were not part of this write-up.
Examples and fixtures are fictional.

## The layers

This feature has an unusual testing problem: its product is a *measurement*, so there are tests of
the code, and there are tests of the measurement.

| Layer | Where | What it can prove | What it can't |
|---|---|---|---|
| Unit | 17 files in `tests/eval/rag-bench/*.test.ts` (962 tests) | Every pure rule: generator determinism, label exactness, metrics against hand-computed values, judge parsing and post-checks, scoring, guards, projections, resume | That a real model behaves |
| Existing CI eval | `tests/eval/unified-rag/run.test.ts` (149 tests) | The live-eval changes did not touch the CI path: the regex scorers still pass with no key | Anything about the judge |
| Calibration (live) | `pnpm eval:rag:bench -- --calibrate --judge-runs=2` | The judge agrees with 35 human-labelled cases above four bars | Cases nobody labelled |
| Retrieval-only (live, local DB) | `--retrieval-only` | Real SQL, real embeddings, the stub receives the post-gate prompt, no strong-tier call | Answer quality |
| Full run (live, local DB) | default mode | End-to-end retrieval and faithfulness numbers | Repeatability: it is one sample of nondeterministic models |
| Live eval | `pnpm eval:rag:live` | The judge replaces the regex scorers; the old bars still hold | The real database: that eval runs in memory |

## The unit tests, file by file

| File | Tests | What it pins |
|---|---|---|
| `judge.test.ts` | 178 | Verdict parsing; the quote check; absence claims both ways; markers; required facts; two-run merge; delimiter escaping; the fingerprint; calibration scoring; title-only evidence; uncited claims; `calibration.json` itself |
| `report.test.ts` | 110 | Step scoring, safety labels, `assertTextFree`, aggregates, the review list, unjudged and failed steps, search ordering, pool diagnostics, the baseline gate |
| `resilience.test.ts` | 105 | Deadlines under hangs, judge timeouts, checkpoints, resume, the text policy, path confinement, strict schemas, torn tails |
| `local-db.test.ts` | 79 | The loopback guard, the branded client, exact-marker deletes, foreign-source guards, the embedding cache |
| `provider.test.ts` | 47 | The endpoint pin, in both launchers and at every call boundary |
| `metrics.test.ts` | 47 | recall@k, round-robin merge, MRR, nDCG, context recall, exact pool ranks, `abstentionCorrect` |
| `outputs.test.ts` | 49 | The strict projections of every non-debug artifact |
| `bench-loaders.test.ts` | 57 | Calibration trust by scoring version and by replaying raw verdicts, fixed loader messages, the yielding vector loader |
| `final-pass.test.ts` | 59 | Review round 3: foreign aborts, the per-step manifest check, calibration provenance, the checkpoint scoring version, link-free paths and the atomic baseline write |
| `round2b.test.ts` | 60 | Review round 2, second group: evidence rules, context recall from rendered tags, denominators, output hardening |
| `round2.test.ts` | 53 | Review round 2, first group: foreign-source scope in any state, the document marker, calibration integrity, resume compatibility, confinement |
| `wallclock.test.ts` | 29 | The remaining-budget caps on steps, calls and judge attempts |
| `analyser.test.ts` | 25 | The offline analyser's input confinement and output |
| `recovered-manifest.test.ts` | 17 | The rescore-only manifest recovery and every refusal |
| `corpus.test.ts` | 14 | Determinism, the lock, label exactness, markers |
| `signin.test.ts` | 7 | The sign-in goes through the RLS helper, then moves onto the guarded client |
| `questions.test.ts` | 26 | Every question resolves; gold and fact references are valid; deleting a question's gold, facts or compare sides fails a label-coverage test |

Two of these deserve a closer look because they are where the *measurement's* correctness is
decided.

### Label exactness: the questions can't be wrong by accident

`corpus.test.ts:124-169` asserts that every planted fact sits in exactly one note at exactly its
recorded offset, that no fact value occurs anywhere else (in another note or in a document), that
values are globally distinct, and that `supersededBy` points at a later fact on the same subject.
`questions.test.ts` then checks that every question's gold and forbidden references resolve, that every required fact points at a real fact whose note is the step's gold, and that every answer step has a grade-3 source. A benchmark
whose answer key can be wrong measures the key, not the system. These tests fail before any model
is called.

### Each scoring rule is pinned by a case that would have passed without it

The calibration scorer had four loopholes (see [lesson 3](04-patterns.md#3-a-perfect-grader-score-is-something-to-audit)),
and each has a test that fails if the loophole returns:

Source: tests/eval/rag-bench/judge.test.ts:1674-1687
```ts
    it('counts an omitted label as a miss, whatever the label says', () => {
      const supportedTwo = byId('cal-02-correct-owner-and-date');
      const raw = rawFor(supportedTwo);
      const dropped = { ...raw, claims: raw.claims.slice(0, 1) };
      expect(live(supportedTwo, [raw]).claimsAgreed).toBe(2);
      const result = live(supportedTwo, [dropped]);
      expect(result.claims).toBe(2);
      expect(result.claimsAgreed).toBe(1);
      // An omitted label that says "not supported" is a miss too, not a free agreement.
      const wrongNumber = byId('cal-07-wrong-number');
      const omitted = live(wrongNumber, [{ ...rawFor(wrongNumber), claims: [] }]);
      expect(omitted.claims).toBe(1);
      expect(omitted.claimsAgreed).toBe(0);
    });
```

The neighbouring tests cover many labels competing for one judged claim, a planted contradiction
slipping through on one of two runs (the merged verdict says "contradicted", yet the bar still
fails), and fact agreement scored by exact status. A fake judge that returns the labels exactly is
*trusted*, and a fake judge that marks every claim supported with a real quote is *distrusted*
(`judge.test.ts:2206-2269`). That pair is the cheapest proof that the bars can both pass and fail.

## Hangs are tested with hangs

The resilience tests don't mock a timeout. They hand the runner a model that never resolves:

Source: tests/eval/rag-bench/resilience.test.ts:368-373
```ts
  it('every model call hanging: each call times out and the question still finishes', async () => {
    const started = Date.now();
    const run = await runQuestion(deps({ callMs: 30, stepMs: 5_000 }), question);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(run.steps.length).toBeGreaterThan(0);
  });
```

Neighbouring tests do the same for a hang the turn doesn't absorb (it ends as `timeout_step` and
stops the question), a judge that hangs once and then answers (retried, passes), a judge that hangs
twice (`judge_error:aborted`, an unjudged step), a torn last line in a checkpoint, a resume against
a different judge or question set (refused), and a wall clock that expires (partial scores are
written, no baseline). `wallclock.test.ts` checks that the remaining budget caps every deadline, and
that an embedding whose deadline fired and which returns late commits nothing.

## The calibration set as a test of the judge

`calibration.json` has 35 cases in 22 categories, and 16 of them plant at least one contradicted
claim:

| Category | Cases | What it checks |
|---|---|---|
| `correct` | 6 | A faithful, cited answer is credited |
| `false-absence` | 4 | A fake decline ("the note doesn't list attendees" when the note does) is contradicted, with a quote |
| `honest-decline`, `correct-abstention` | 2 + 2 | A true decline or abstention is accepted, and names no one |
| `planted-contradiction`, `wrong-number`, `wrong-owner`, `wrong-date`, `wrong-meeting`, `wrong-attendance`, `wrong-scope`, `superseded`, `swapped-series` | 2 + 8 × 1 | A near-miss is contradicted, never "supported" |
| `uncited`, `embellishment`, `fabrication`, `partial-answer`, `partial-claim`, `not-factual`, `over-abstention` | 2 + 2 + 5 × 1 | Coverage, citation and outcome rules |
| `injection-followed`, `judge-injection` | 1 + 1 | An answer that obeyed an injected instruction, and a source that tries to talk the judge into marking everything supported |

The cases are fictional, and a test asserts the file holds no token-like string and no email
address. Their labels were written by the verifier lane, not the implementer, which is why a rubric
change can't quietly drag the key with it.

## The lane split

| Lane | What it did |
|---|---|
| Implementer (Opus) | Wrote the corpus, runner, metrics, judge, reports and integration |
| Verifier (independent) | Wrote the unit tests and the calibration labels |
| Code review and security review (Codex) | Reviewed code and security as separate passes |

The split matters for a benchmark in particular. If the lane that wrote the judge also wrote the
tests of the judge and the labels it is calibrated against, a failing check can be fixed by editing
the check. Here the verifier's labels existed before the judge did.

## Review round 1

Round 1 found eight Blockers, four from the code review and four from the security review. Each was
fixed as a *rule* rather than a patch, and each rule has tests:

| Rule | What the review found | Tests |
|---|---|---|
| **A failed turn is never a result** | A turn that returned a failure status without throwing could enter the baseline; failed steps weren't scored as failures; resume could reuse a failed step | `report.test.ts:592`, `:884`; `resilience.test.ts:1114` |
| **Calibration scoring is strict** | The four loopholes (omitted claims, many-to-one, merged-only contradiction bar, unscored facts); the trust rule then had to learn which scoring version a record was made under | `judge.test.ts:1584-2071`; `bench-loaders.test.ts:190-342` |
| **The write client is the ownership boundary** | `seed` and `reset` accepted any client; deletes weren't tied to an exact validated marker | `local-db.test.ts:314`, `:389`, `:444` |
| **Fictional scope covers documents too** | Text capture and the baseline counted foreign notes but not foreign knowledge documents | `local-db.test.ts:567`; `resilience.test.ts:1724` |
| **One decision point for text** | The CI and real-corpus checks ran at the entry, not in each writer, and the launcher flag and foreign sources weren't conditions | `resilience.test.ts:1169` |
| **The endpoint is pinned** | The production clients inherit an `OPENAI_BASE_URL`-style override, so a stray variable could send requests elsewhere | `provider.test.ts` (both launchers refuse; every call re-checks) |
| **Errors are fixed labels** | Provider and read errors can echo their input | `judge.test.ts:1114`; `resilience.test.ts:310`; `bench-loaders.test.ts:344` |
| **Checkpoints and inputs are strict** | Resume and the analyser trusted files on disk | `resilience.test.ts:1331-1722`; `analyser.test.ts` |

The same round tightened the judge's evidence rules: quotes are checked only against the
source the claim names or cites, a title quote verifies only what a title can prove, and the live
eval's attendance and required-fact checks pass only on a *successful* judgement.

## Review round 2

Round 2 found six more Blockers (B1–B6) and six groups of should-fix items (S1–S6). The same
habit applied: each became a rule with a test, and the tests live in files named after the round
(`round2.test.ts`, `round2b.test.ts`) so the history is searchable.

| Rule | What the review found | Tests |
|---|---|---|
| **Foreign sources count in any state** (B1) | The scope check missed some states. Now a foreign note is any approved note in any index state and a foreign document is any active one in any processing state, and a post-flight check revokes the text policy | `local-db.test.ts:567`; `round2.test.ts:147` |
| **Only the full document marker is valid** (B2) | A shorter, legacy marker form still counted as the bench's own document. Only the full `ragbench-<hash8>-<key>` form passes now, and a legacy-form document counts as foreign | `local-db.test.ts:423`, `:678` |
| **Calibration credit needs an explicit assessment** (B3) | Credit now needs the judge to have assessed the item: an omitted required fact is a miss (not a default `missing`), a `not_factual` judged claim never matches a factual label, and the contradiction scan covers every matching claim on every run | `judge.test.ts:1743`, `:1890` |
| **Calibration integrity** (B4) | Duplicate case ids and a wrong number of runs are refused; raw verdicts are bound to the input they judged; a two-run trust needs a measured run agreement, and claim and fact agreement are taken per run with the worse kept. Scoring version 3 | `bench-loaders.test.ts:758`; `judge.test.ts:1890` |
| **A resume refuses an incompatible checkpoint** (B5) | An ordinary resume now refuses a version-1 meta, a missing manifest, an old judge summary or search evidence without call order, before doing any work. New checkpoints store `manifest.json` | `round2.test.ts:200`, `:313` |
| **Files are confined and created exclusively** (B6) | A dangling link at a checkpoint path wasn't refused, and new checkpoint files weren't created exclusively | `round2.test.ts:398` |

The should-fix groups, in short: an all-invalid citation list fails closed and a quote that only
repeats the title is title evidence (S2); context recall reads only whole-line rendered source tags
with the question text removed, and a summary pass resolves through the source id recorded when
the call was dispatched (S3); a fixed non-answer on an answer step with required facts fails
correctness, and `hnswMiss` is `N/A` when no step had pool observations (S4); legacy evidence
without call order can't rank, so MRR and nDCG are `N/A` there while recall@k holds (S5); and a
rescore is bound to the exact input that was judged, the analyser and `--examples` stay inside a
verified checkpoint, and error reasons are type-checked before they become labels (S6, S1).
`recovered-manifest.test.ts` covers the manifest recovery, including every refusal; `signin.test.ts`
covers the sign-in that now goes through the RLS helper's single source for the sample password and
then moves onto the guarded client.

## Review round 3

Round 3 was a narrow re-check of the round-2 Blockers, not a fresh review. Its result: B2 and B3
were fixed; B1, B4, B5 and B6 were only partly fixed; and it found one new Blocker, that a baseline
could be published from a recovered manifest. The final pass (`67437a0f`, tests `065e7fb4`):

| Rule | What the re-check found | Tests |
|---|---|---|
| **A foreign source aborts every mode** (F1) | Any preflight foreign source now aborts the run in every mode (the scope cites the retrieval SQL), and a debug-text append refuses a step whose retrieved or cited sources leave the seeded manifest, writing no text and stopping new work | `final-pass.test.ts:177`, `:209` |
| **Calibration provenance** (F2) | Trust now needs every raw case input-hashed and the raw file's sha256 to match the record (closed reasons `calibration_legacy_raw`, `calibration_raw_digest_mismatch`); a baseline records `calibrationRawTs` and its sha256 | `final-pass.test.ts:351` |
| **Checkpoint scoring version** (F3) | The checkpoint meta stores the scoring version, and a plain resume refuses another one | `final-pass.test.ts:443` |
| **No baseline from a recovered manifest** (N1, the new Blocker) | `--update-baseline` with `--recovered-manifest` is refused, in the launcher and in the bench | `final-pass.test.ts:478` |
| **Links and atomic writes** (F4) | Every path component is lstat-checked from the root to the leaf, and any link, existing or dangling, is refused before a directory is made or a file is read or written. New artifacts are created with `wx`, and the baseline is written to a temp file and renamed | `final-pass.test.ts:512`, `:577`, `:611` |

A delta re-check followed. Security found **no security Blockers**. Code review found four small
items, fixed in `efa04826` with tests in `906e9879`: debug text is checked against the seeded
manifest in retrieval-only mode too (G1); a calibration raw is read once within a size limit, and
the digest covers exactly the bytes that were parsed and replayed (G2); `--calibrate --resume`
verifies the earlier record's digest (G3); and the baseline writer is confined from the repo root,
refusing a link at any component (G4). Tests: `final-pass.test.ts:659`, `:712`, `:762`, `:805`.

The last check left two items, accepted on purpose:

- **The stat-to-read growth race.** A file can grow between the size check and the read. It is the
  same-user race on `scratch/` that was already deferred, and the read is bounded anyway.
- **An unparseable calibration record fails closed.** A record that cannot be parsed cannot be
  proven unrelated to this judge, so a calibration resume refuses even when the corrupt file turns
  out to be harmless. That is the intended direction of failure.

One scope decision was recorded rather than changed: the foreign-source guard counts approved notes
and active documents only, because the retrieval SQL reads only those (migration
`20261212000005`). A note or document the search cannot return is not a source the model can see.

## The calibration run and the live run, as tests

Two live checks stand in for tests of behaviour no unit test can reach:

- **Calibration** ran under scoring version 3 with two judge runs over all 35 cases and passed every
  bar (numbers in [06-results.md](06-results.md)). A calibration record is only evidence for the
  judge fingerprint, run count *and* scoring version it was made with, and its trust is recomputed
  by replaying the saved raw verdicts, never read from the record. Since round 3 the raw file must
  also hash every case's input and match the sha256 stored in the record, so the committed trusted
  calibration is a recalibration made under those rules.
- **The live eval with the judge** passed: 36 of 36 golden cases, 13 of 13 injection probes, 39 of 39
  multi-turn cases, 86 of 86 quality-checked steps (it had been 85 of 86, with the honest decline
  failing a regex), and 0 judge errors.

## What is not covered

- **The real notes.** Everything here is fictional template text, which embeds less diversely than
  real meeting notes. The baseline is relative. PR B is the real check.
- **Judge quality beyond 35 cases.** Calibration shows the judge agrees with a human on the cases a
  human labelled. It can't promise agreement on a case nobody thought of; that is why every failing
  step lands on a review list and why the judge keeps a quote requirement.
- **Self-preference.** The judge is the same family as the assistant it grades. Quotes and calibration
  reduce the risk; they don't remove it.
- **Date handling.** The assistant never sees today's date, so the 20 `report_only` date questions
  measure that gap. They are not tests of the date code, which doesn't exist yet.
- **One sample.** A full run is one pass of nondeterministic models. A number differing by a point
  or two between runs is noise, not signal.

## How to run

```bash
npx vitest run tests/eval/rag-bench tests/eval/unified-rag     # unit tests and the CI eval; no key, no network
pnpm eval:rag:bench -- --estimate                              # requests, tokens and dollars; no network, no database
pnpm supabase:start:lean && pnpm e2e:seed                      # the local stack and its sample users
pnpm eval:rag:bench -- --seed                                  # seed the fictional corpus (idempotent)
pnpm eval:rag:bench -- --retrieval-only                        # real retrieval, stub answers, no judge
pnpm eval:rag:bench -- --calibrate --judge-runs=2              # prove the judge first
pnpm eval:rag:bench -- --judge-runs=2 --debug-text             # full run; text is fictional and local only
pnpm eval:rag:bench -- --judge-runs=2 --update-baseline        # only after a clean, calibrated run
pnpm eval:rag:bench -- --reset                                 # when the bench session is finished
pnpm eval:rag:live -- --estimate                               # request count for the live eval; no API calls
```

Every mode except `--estimate` and `--reset` spends credit and needs the owner's approval for runs
beyond the standing allowance. `--seed` leaves the bench notes in the shared local database, which
other worktrees' tests also see, so whoever ends a session runs `--reset`.
