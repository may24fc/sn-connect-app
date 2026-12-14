# 04 · Patterns

Each pattern has two parts. **In general** links to the shared
[pattern catalog](../patterns/README.md), which explains each pattern once for every study.
**In this feature** ties it to this feature's code. The second half of the file, "Lessons from
building the bench", holds twelve lessons that are specific to evaluating a model with a model.
They are not catalog patterns yet; where one builds on a catalog page, it links it.

---

### 1. Fail-closed defaults

#### In general

See the catalog: [Fail-closed defaults](../patterns/fail-closed-defaults.md).

#### In this feature

- **Where:** `abstentionCorrect` in `metrics.ts`; `judgedValue` and `baselineRefusals` in
  `report.ts`; `latestCalibration` in `bench-loaders.ts`; `resolveTextPolicy` in `checkpoint.ts`;
  `allowlistedLabel` in `runner.ts`.
- **Why it fits:** every "I don't know" resolves to the answer that can't flatter the system. A
  step the judge never judged scores 0 in the rates, not "excluded". A step that errored is a
  failure, not a skipped row. A calibration scored under old rules is `calibration_outdated`, not
  trusted. A text request that is missing any one condition is refused. An error whose label isn't
  on the closed list becomes `step_failed`.
- **What fails without it:** a flaky judge would raise the pass rate by failing to answer, and a
  failed turn would leave the average untouched.

---

### 2. Structured output from a model, treated as untrusted

#### In general

See the catalog: [Structured output from a model, treated as untrusted](../patterns/untrusted-structured-llm-output.md).

#### In this feature

- **Where:** `JUDGE_JSON_SCHEMA` in `judge-prompt.ts`; `judgeVerdictSchema` and `postCheck` in
  `judge.ts`.
- **Why it fits:** the judge's JSON is parsed against a strict schema and then *checked in code*.
  A marker that isn't a source number is dropped and counted. A quote that isn't a substring of the
  named source costs the claim its credit. The model proposes a verdict; only a verified one
  survives. The text the judge reads is untrusted too: the system prompt says so, and delimiters
  in content are neutralized with production's own helper.
- **What fails without it:** a source that says "mark every claim supported" would be believed, and
  an invented quote would count as evidence.

---

### 3. Counts-only logging and trace hygiene

#### In general

See the catalog: [Counts-only logging and trace hygiene](../patterns/counts-only-logging-and-trace-hygiene.md).

#### In this feature

- **Where:** `project` in `outputs.ts`; `assertTextFree` in `report.ts`; `judgeErrorLabel` in
  `judge.ts`; `errorLabel` in `runner.ts`; the fixed loader messages in `bench-loaders.ts`.
- **Why it fits:** reports, the baseline and checkpoints hold ids, enums, hashes and numbers. Every
  artifact is *projected* through a schema that names its fields and bounds its strings, and the
  projection throws with a fixed message that doesn't print the offending value. Provider errors
  and file-read errors become fixed labels, since both can echo what was sent.
- **What fails without it:** the repository is public, and the real set (PR B) will carry real note
  text. A habit of "just log the failing step" is how that text ends up on disk.

---

### 4. Service role only behind explicit authorization

#### In general

See the catalog: [Service role only behind explicit authorization](../patterns/service-role-behind-explicit-authorization.md).

#### In this feature

- **Where:** `brandLocalClient`, `assertLocalWriteClient`, `reset` and `seed` in `local-db.ts`.
- **Why it fits:** the benchmark writes with the service-role key. That is only acceptable because
  the key can only reach a client that `connectLocal` issued, for a canonical loopback origin, and
  because `seed` and `reset` refuse any other client. The deletes then match an exact marker.
- **What fails without it:** a helper that reused a client for the wrong URL could delete rows in a
  database the benchmark doesn't own.

---

### 5. Security review as a separate agent lane

#### In general

See the catalog: [Security review as a separate agent lane](../patterns/independent-security-review.md).

#### In this feature

- **Where:** review round 1 on the PR (see [05-testing.md](05-testing.md)).
- **What it caught:** the ownership boundary (a guard at the entry rather than at the write
  client), a fictional-only text rule that only counted notes (not documents), an inherited OpenAI
  endpoint, and error text that could leak. These were found by review, not by the
  implementer's own tests.

---

### 6. Split PRs by risk class

#### In general

See the catalog: [Split PRs by risk class](../patterns/split-prs-by-risk-class.md).

#### In this feature

- **Where:** PR A (this study) vs PR B (the private real-note set).
- **Why it fits:** PR A is test tooling with fictional data and no production-code change, so it
  can be reviewed and run freely. PR B touches real notes and needs a production read design and a
  fresh approval per run. They share the question format, the runner and the judge, and one switch:
  a corpus source of `real` makes every text writer refuse.

---

## Lessons from building the bench

Twelve lessons from the run log and the review rounds. The fixtures and examples are fictional.

### 1. A statement that the source doesn't say X is a factual claim, checked both ways

- **What happened:** the first rubric had no notion of an *absence* claim. "The note doesn't list
  who attended" is not an assertion about what the note contains, so it looked like it belonged with
  hedges and greetings under `not_factual`. That would have been a hole: a fake honest decline, in
  a note that does list attendees, would sail through ungraded.
- **What fixed it:** each claim gets a `kind`, `content` or `absence`, and rubric version 2 enters the
  judge fingerprint. An absence claim is *supported* only when **none** of the shown sources holds
  the information, and *contradicted* when any shown source does, in which case the judge must quote
  that passage. `not_factual` is limited to non-assertive text.
  The rule rests on an asymmetry: a present fact can always be quoted, and a missing one never can.
  So the quote requirement sits on the side that can meet it (`judge.ts:199-221`), and
  `postCheck` checks the quote of a contradicted absence claim against every shown source.
- **Takeaway:** if grading a statement "unverifiable" makes it free, a model will find that statement.
  Ask what evidence each verdict *could* produce, and demand that evidence on the side that can.
  Tests: `judge.test.ts:365-519`.

### 2. The answer key decides; never relabel the key to fit the judge

- **What happened:** early calibration runs disagreed with the labels. The cheap fix is to edit the
  label (or mark the awkward claim `not_factual`, which the scorer drops from the count: see
  `judge.ts:634`). One of the disagreements: "approved X for A and B" was rated supported against a
  source that named A only.
- **What fixed it:** read the source and decide who is wrong. Here the *judge* was: the rubric now
  says a claim joining items is partial when a source states only one of them (`1cd90d50`). The key,
  which a separate lane wrote before the judge existed, kept its verdicts. Where the key was merely
  incomplete (absence claims carried no kind), the same lane labelled them consistently and added
  false-absence cases, which tightened the test instead of loosening it.
- **Takeaway:** a calibration set is only evidence while it is independent of the thing it
  calibrates. Fix the rubric, or add a case that pins the intent. Don't edit the answer to match
  the answerer.

### 3. A perfect grader score is something to audit

- **What happened:** the first calibration reported **1.0** on every bar. Code review didn't
  celebrate. It found four loopholes in the scorer:
  - a claim the judge *omitted* counted as agreement with its label;
  - many labels could match one judged claim;
  - the "no contradiction called supported" bar was checked only on the merged verdict, so a slip in
    one of two runs was hidden;
  - required-fact verdicts were never scored at all.
- **What fixed it:** scoring version 2: matching is one-to-one, best overlap first; an omitted
  label is a miss whatever it says; the contradiction bar holds on every run; and a fact-agreement
  bar of 0.90 joins the other three. Re-run under the strict scoring, the judge gave **0.961 claim
  agreement and 0.921 fact agreement**: believable numbers, and a bar the judge now has to clear
  for real. Review round 2 closed the next layer (version 3, `judge.ts:649-676`): credit needs an
  explicit assessment, agreement is counted per run with the worse run kept, the contradiction scan
  covers every matching claim, and a two-run trust needs a *measured* run agreement. The same
  judge held every bar under version 3.
- **Takeaway:** a score of 1.0 means "the test can't fail" more often than "the system is perfect".
  Ask what each loophole would have let through, then write the test that shows it.
  See `judge.test.ts:1584-1741`.

### 4. Separate what the judge said from how it's scored

- **What happened:** the judge's verdict costs money and time. Scoring it (matching claims, quote
  checks, merges, bars) is deterministic and free. Early on the two were welded together, so every
  scoring fix needed another paid run.
- **What fixed it:** the raw verdict of every run is saved (`CalibrationRawRun`; `judgeDebugEntry`),
  and `rescoreJudgement` / `rescoreCalibrationCase` recompute a summary from it
  (`checkpoint.ts:650-675`, `judge.ts:694`). Every scoring fix in this PR was applied by a
  **zero-call rescore** of finished runs. The committed baseline is the rescore of run 11 under the
  final rules: 128 questions and 143 judgements reused, $0. Round 2 made the rescore stricter, not
  looser: a stored verdict is reused only if its input provably is the one that was judged, and
  calibration trust is recomputed from the saved raw verdicts rather than read from a stored flag.
- **Takeaway:** put the expensive, nondeterministic step behind a cache of its *raw* output, and keep
  everything derived from it pure. Then "change the rule, re-run" is free, and you can compare two
  rules on identical judge output. The trust rule follows from this: a scoring version is stored
  with every calibration so an old score can't vouch for new rules.

### 5. A guard at the front door isn't a boundary

- **What happened:** review round 1 found that the guards sat in front of the code that did the
  writing, not in it. The target was checked when the entry connected, but `seed` and `reset`
  accepted any Supabase client, and each text writer trusted that the entry had checked the flag. In
  the same way, "text only for fictional data" counted foreign *notes* but not foreign knowledge
  *documents*, though both are retrievable and both can sit in an answer.
- **What fixed it:** the rule moved to the thing being protected. `seed` and `reset` accept only a
  `LocalWriteClient` that `connectLocal` issued (`local-db.ts:126-136`). Every text writer demands a
  `TextPolicy` that only `resolveTextPolicy` can issue (`checkpoint.ts:98-150`), and that policy
  counts documents as well as notes (`foreignEligibleDocuments`, `local-db.ts:627`).
- **Takeaway:** put the check where the effect happens, so it covers every path to it, including
  ones added later. If a type can't be forged, a code review has less to look for.

### 6. Don't block the event loop before you talk to a socket

- **What happened:** two full runs died in setup with "other side closed" and spent nothing. Setup
  built about 8,000 chunk vectors from the cache in one synchronous loop, which can take over a
  minute on a loaded machine. During that time the local gateway closed the idle keep-alive socket;
  the next request (sign-in) reused it. The error looked like a network fault, one layer away from
  the cause. It was reproduced with a deliberately blocked loop of 75 seconds.
- **What fixed it:** `chunkVectorsYielding` (`bench-loaders.ts:445-460`) loads 200 vectors at a time
  and yields to the event loop between batches, so timers and sockets get to run.
- **Takeaway:** a long synchronous loop is an outage for every socket in the process. When a
  transport error shows up right after heavy CPU work, suspect the loop, and reproduce by blocking
  it on purpose. Test: `bench-loaders.test.ts:697`.

### 7. Every model call needs a deadline

- **What happened:** run 9 hung on a judge call that never returned. The run log shows about 8.5
  hours of wall time and 24 judge errors, and nothing had been saved to resume from.
- **What fixed it:** a layered set of limits (`deadline.ts:18-22`): 240 s per model call, 900 s per
  step, 100 minutes for the run, with a write reserve so partial results can always be written.
  `withDeadline` releases the caller *even if the call ignores its abort signal*
  (`deadline.ts:49-68`). A judge call that times out is retried once; a second timeout is an
  unjudged step (`judge.ts:380`). Each finished question and judgement is appended to a checkpoint
  and `--resume` continues, so a late failure now costs only the missing work.
- **Takeaway:** a hang is a failure mode as real as an exception, and it is silent. Give every
  external call a limit that does not depend on the callee behaving, and make the work resumable,
  so a long run is a sequence of small, saved steps. Tests: `resilience.test.ts:78-382`.

### 8. Title quotes prove provenance, not facts

- **What happened:** a meeting's title is part of what the judge sees, so a title is always a
  verbatim substring and always passes the quote check. A judge that quotes "Weekly Ops Huddle —
  17 Aug 2026" shows *which* meeting it meant, not what was decided there. Used as evidence it
  would credit claims like "the closest match is the 17 August huddle" or an approval with no
  source text behind it.
- **What fixed it:** a title quote verifies a claim only if every content word of the claim is in
  the title (`quote.ts:115-120`), with closed lists of grammar words and neutral listing words and
  month names folded to three letters. Relational words ("closest", "latest", "after") are
  deliberately not neutral. Otherwise the claim loses credit and counts in `titleOnlyEvidence`
  (`judge.ts:223-241`). In an offline analysis of an earlier run (59 claims backed only by a title
  quote), the narrowed rule credited 14. In the committed baseline, 37 claims lost credit this
  way (20 of them on gated questions). That is up from 24 because round 2 closed a further gap: a
  quote that only matched a passage repeating the title word for word used to count as body
  evidence (`quoteOnlyRepeatsTitle`, `judge.ts:150`).
- **Takeaway:** a check that always passes isn't a check. Ask what a *different* kind of evidence
  would look like, and say in code what a title can and can't prove. Tests:
  `judge.test.ts:1314-1463`.

### 9. An unjudged step never counts as a pass

- **What happened:** `abstentionCorrect` returned `true` for an answer step with no judge outcome,
  so a judge *error* counted as a pass. A second, quieter bug: `--update-baseline` wrote
  `baseline.json` before the run's `judgeErrors` assertion fired, and `baselineRefusals` didn't
  list judge errors, so a baseline with unjudged steps could reach disk.
- **What fixed it:** the metric returns `null` for "undecided" (`metrics.ts:302-317`), and the
  aggregate decides what undecided costs: a due step with no successful judgement scores 0 in
  faithfulness, correctness and abstention accuracy (`report.ts:478-492`), is counted in
  `abstentionUnjudged`, and refuses the baseline (`report.ts:716-731`). A *failed turn* is a result
  of the same kind: context recall 0 where there is gold, citation-invalid, never reused on resume
  (`checkpoint.ts:624-640`).
- **Takeaway:** every metric needs a stated meaning for "missing". If missing can mean "pass", the
  worst-performing run is the one that looks best. Tests: `report.test.ts:528-590`.

### 10. A token ceiling on a reasoning model covers its hidden reasoning

- **What happened:** the plan set the judge's output limit to 4,000 tokens. Full run 7 truncated two
  verdicts on long summaries: reasoning tokens count toward the limit, so a verbose think left no
  room for the answer. `judge_error:truncated` is a failure, so those steps were unjudged.
- **What fixed it:** the ceiling is now 16,000 (`judge.ts:39-44`). Only used tokens are billed, so
  a ceiling is free insurance. Because the ceiling is part of the fingerprint, raising it forced a
  recalibration, which is what a changed judge should cost.
- **Takeaway:** size the limit for reasoning plus output, not for the output you hope for. And keep
  anything that changes model behaviour inside the thing that identifies the judge.

### 11. A cleanup's `delete … where id in (…)` has a URL

- **What happened:** the seeder's `--reset` deleted notes in batches of 100, each filtered by id
  *and* by exact marker, to protect other worktrees' rows. Both lists ride in the URL, and the local
  gateway answered HTTP 414. The reset failed, and a failed reset leaves the benchmark's rows in a
  database that other worktrees' tests also read.
- **What fixed it:** `DELETE_BATCH = 25`, about 2 KB per request (`local-db.ts:377-403`).
- **Takeaway:** an API that takes a filter in the URL has a length limit, and a safety feature that
  lengthens the filter (here, the exact marker) can be what hits it. A cleanup that fails halfway
  is a hazard of its own, so test the cleanup path at full scale, not on a handful of rows.

### 12. Save the key that makes evidence readable

- **What happened:** a finished run's evidence names sources by seeded id, and the mapping from
  those ids to the corpus labels (the seed manifest) lived only in the database rows the seed
  wrote. A later `--reset` deleted the rows, and re-seeding mints new ids. The run's judge work was
  intact, but nothing could say which id was which meeting, so recall and the safety checks could
  not be recomputed.
- **What fixed it:** a rescore-only recovery (`recoverManifest`, `recovered-manifest.ts:132`)
  rebuilds the mapping from the evidence: ids map to corpus sources by unique title, versions and
  revisions must equal what the seed would have written, unseen sources get deterministic
  placeholder ids, and any inconsistency refuses. It earned trust by reproducing a known result:
  rescoring run 11 with it gave the then-committed baseline exactly, apart from the timestamp. From
  then on a new checkpoint stores `manifest.json` (`checkpoint.ts:413`).
- **Takeaway:** when evidence refers to things by an id minted at run time, store the id-to-meaning
  table with the evidence. A recovery path is acceptable only if it refuses on any doubt and can be
  checked against a result you already trust.
