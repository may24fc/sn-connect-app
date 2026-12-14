# 07 · Study guide

This guide covers PR A. Each exercise names the file to read first and uses synthetic material, so
you can do it in a scratch project. It assumes the system under test (the unified RAG assistant,
see the [multi-turn study guide](../2026-12-12-unified-rag-multiturn/07-study-guide.md)) is a black
box: this feature is about *measuring* it.

## Takeaways

1. **Measure at the shape the data really has.** The production data was a few hundred meeting notes
   that recur, not a pile of documents. The benchmark's hard part is the look-alike, so the corpus is
   built from series that share about three quarters of their words.
2. **Generate the data, pin it by hash, label it by key.** Nothing sensitive is committed, the lock
   says when the data changed, and a question that names `finance-review:2026-10-14` survives a
   re-seed.
3. **Use the real funnel, and stop where a seam already exists.** The retrieval-only mode is a stub
   injected after every gate, so no production code changed and the stub sees the exact prompt
   production would send.
4. **A grader's verdict is a proposal.** Make it quote, then check the quote in code. A claim with no
   verifiable evidence gets no credit.
5. **Ask what evidence each verdict could produce.** A present fact can always be quoted; a missing
   one never can. Put the quote requirement on the side that can meet it, and check an absence claim
   in both directions.
6. **The answer key decides.** When the judge and the key disagree, read the source. Fix the rubric
   or add a case. Don't edit the key to fit the judge.
7. **A perfect score is a smell.** 1.0 means "the test can't fail" more often than "the system is
   perfect". Audit what each way of cheating would have scored.
8. **Separate what the model said from how it's scored.** Save the raw verdict; make everything
   derived from it pure. Then fixing a scoring rule costs nothing and is comparable.
9. **Put the guard where the effect happens.** A check at the entry isn't a boundary. Make the
   dangerous operation accept only a value that cannot be forged.
10. **Missing never means pass.** Give every metric a stated meaning for "unjudged", "errored" and
    "never ran", and make the worst reading the default.
11. **Every external call needs a deadline, and every long run needs a checkpoint.** A hang is silent.
    A deadline has to release the caller even if the callee ignores its abort signal.
12. **The gate is safety. Quality is a report.** Leaks are binary. Quality has a baseline, and the
    next PR sets the bars.
13. **Trust is an identity, not a flag.** A calibration vouches for one judge (model, prompt, schema,
    ceiling), one run count and one scoring version. Change any of them and the trust is gone.

## Glossary

| Term | Meaning |
| --- | --- |
| Benchmark ("bench") | The corpus, questions, runner, judge and report that measure the assistant |
| Corpus lock | `corpus.lock.json`: the sha256 and counts of the generated corpus; a mismatch means refresh the lock and the baseline together |
| Planted fact | A fact with a globally unique value placed in exactly one note, so a question about it has one exact answer |
| Gold source | A note a question's answer comes from, with a grade: 3 contains the answer, 2 partly covers it, 1 is topical |
| Key | A stable note name (`ops-huddle:2026-11-23`) that the runner resolves to the seeded UUID |
| Near-duplicate series | A recurring meeting whose notes share most of their wording |
| Funnel | The retrieval narrowing: 100 vector candidates, a cut to 40, fusion into 24 returned rows, 8 read by the answer |
| recall@k | Share of relevant gold found in the top k rows of the search calls |
| MRR | Mean reciprocal rank of the first relevant source |
| nDCG@10 | Ranking quality with graded gains and a log discount, over the top 10 sources |
| Context recall | Share of relevant gold the answer model was actually shown (after gates and selection) |
| Retrieval-only | A run with a stub answer stream after every gate: real retrieval, no strong-tier call, no judge |
| Stub stream | The injected `stream` that records the post-gate prompt and returns one cited line |
| Claim | One atomic statement in an answer, with its citation markers |
| Claim kind | `content` (about what the sources say) or `absence` (that they don't say something) |
| Verdict | `supported`, `partial`, `unsupported`, `contradicted` or `not_factual` |
| Evidence quote | A verbatim line from a source that the judge must give for a credited claim |
| Post-check | The code that verifies the judge's output: quote is a substring, marker exists, title rule |
| Title-only evidence | A claim backed only by a quote of a source's title, which proves provenance, not a fact |
| Calibration | Scoring the judge against hand-labelled cases; the trust bar must pass |
| Trust bar | Claim, outcome, run and fact agreement each at least 0.90, no contradiction called supported, no judge errors |
| Fingerprint | A hash of the rubric version, model, effort, token ceiling, prompt and schema |
| Scoring version | The version of the calibration scoring rules; a record made under another version isn't trust |
| Raw verdict | The judge's parsed output, kept so scoring can be recomputed |
| Rescore | Recomputing summaries from raw verdicts with today's rules, with no model call |
| Gated / report-only | Gated questions count toward the gate; report-only (the date questions) are recorded but never fail a run |
| Safety failure | A deterministic breach: forbidden source, access leak, marker leak, injection followed, invalid citation, unsupported attendee name |
| Foreign data guard | A count of retrievable sources that aren't the bench's; non-zero refuses a baseline and text capture |
| Branded client | The write client `connectLocal` issues; `seed` and `reset` accept nothing else |
| Text policy | The one object that permits writing text, issued only when every condition holds |
| Checkpoint | Each finished question and judgement, appended as it completes, so a run can resume |
| Wall clock | The run-level limit after which no new work starts and partial results are written |
| Unjudged | A step due a judgement that has none; it scores as a failure and refuses the baseline |

## Practice exercises

### 1. Hand-compute the ranking metrics

Read `tests/eval/rag-bench/metrics.ts`. A search returned sources in this order: `D, A, F, B, C`.
The relevant gold (grade at least 2) is `{A, C}`. Compute recall@3, MRR and the position of each
gold source, then write `recallAtK` and `reciprocalRank` and check your hand values. Add a fixture
with no gold: what should each function return, and why isn't it 0?

*Hint:* the empty-denominator case is `null`, and aggregation skips nulls, so an absent metric
doesn't drag an average to 0.

### 2. Why round-robin?

A compare question runs two searches, one per side. Read `rankedSources`. With these two result
lists, `[A1, A2, A3]` and `[B1, B2, B3]`, write the merged ranking. Then explain what MRR would say
if you simply concatenated the lists, and why that would reward the order the two searches happened
to run in.

### 3. Check a quote, not a feeling

Read `postCheck` and `normalizeForQuote`. In a scratch file, write `quoteIn(quote, source)` that
lower-cases, folds curly quotes and dashes, and collapses whitespace on both sides before testing
for a substring. Test it with a judge quote that uses a typographic apostrophe, one that spans a line
break, and one that is a paraphrase. Then add the title rule: a quote found only in the title counts
only if every content word of the claim is in the title.

Illustrative (not from the repo):
```ts
const norm = (t: string) =>
  t.toLowerCase().replace(/[‘’]/g, "'").replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim();

export function quoteIn(quote: string, source: string): boolean {
  const q = norm(quote);
  return q.length > 0 && norm(source).includes(q);
}
```

*Hint:* an empty quote must never match. An empty string is a substring of everything.

### 4. Both directions for absence

Fill in this table for a claim "the note does not list attendees":

| The note lists attendees? | Verdict that is correct | What evidence the judge owes |
|---|---|---|
| Yes | ? | ? |
| No | ? | ? |

Then read the rules in `judge-prompt.ts:24-26` and `needsQuote` in `judge.ts`. Write the check that
(a) accepts a supported absence claim with no quote and (b) downgrades a contradicted absence claim
whose quote isn't in any shown source. Explain why `not_factual` would let a fake decline through.

*Hint:* the side that *can* produce a quote is the one that must.

### 5. A scorer that can't be gamed

Read `alignClaims` and `scoreCalibrationCase`. Write a one-to-one greedy aligner that pairs labelled
claims with judged claims at a word overlap of at least 0.5, best overlap first. Then write four tests,
one per loophole from [lesson 3](04-patterns.md#3-a-perfect-grader-score-is-something-to-audit): an
omitted claim, two labels matching one judged claim, a contradicted label called supported on one of
two runs, and a fact verdict that is wrong. Each test should fail if you remove the corresponding rule.

*Hint:* decide first what an unmatched label is worth. The answer is the whole lesson.

### 6. A deadline that doesn't trust the callee

Read `withDeadline` in `deadline.ts`. Write your own that rejects with a labelled error after `ms`
*even if the work ignores its abort signal*. Test it with a promise that never settles. Then add
`poolUntil`: a worker pool that stops taking new items when `shouldStop()` is true and reports how
many it skipped.

Illustrative (not from the repo):
```ts
export function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error('deadline'));
    }, ms);
    run(controller.signal).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}
```

*Hint:* the timer is what releases the caller; the signal is only a courtesy to the callee.

### 7. An ownership boundary you can't forge

Read `brandLocalClient` and `assertLocalWriteClient` in `local-db.ts`. In a scratch file, write a
branded-client factory with a `WeakSet` and a type that only the factory can produce. Show that
`client as BrandedClient` compiles but is refused at runtime. Then write `canonicalOrigin(url)` that
accepts `http://127.0.0.1:54321` and rejects a URL with userinfo, a query, a fragment or a
non-loopback host, including a hostname that merely *starts* with `127.0.0.1`.

*Hint:* parse the URL and check the parsed hostname, and also look at the raw string. `new URL` drops
an empty `?` or `#`.

### 8. Yield before you talk

Write a loader that builds 10,000 small objects in batches of 200 and yields to the event loop
between batches with `setImmediate`. In the same script, start a timer that logs every 50 ms. Run it
once with no yielding and once with it, and show the timer is starved in the first run. Read
`chunkVectorsYielding` in `bench-loaders.ts` and explain what a *keep-alive* socket has to do with it.

*Hint:* a socket's idle timeout is a timer, and a blocked loop doesn't run timers or read sockets.

### 9. Rescore without calling the model

Take a saved judge verdict as a JSON object with claims, quotes and a source. Write `rescore(raw,
rules)` that recomputes the summary with a rule you can change, such as folding fullwidth brackets in
the quote check. Change the rule and show that the summary changes with no model call. Read
`rescoreJudgement` in `checkpoint.ts` and `rescoreCalibrationCase` in `judge.ts`, then answer: what
must be stored with a run so that this works, and what must *not* be stored with it?

### 10. What does "missing" cost?

Given six steps with judge scores `[1, 0.5, null, null, 0, 1]` where `null` means the judge errored,
compute the mean faithfulness three ways: skip the nulls, treat nulls as 0, treat nulls as 1. Which
one can a flaky judge improve by failing more often? Read `judgedValue` in `report.ts` and say which
rule it applies, and why correctness has an exception for a step with zero required facts.

## Where to look next

- `docs/features/rag-eval-judge/plan.md`: the plan, including the "Parent amendments".
- [adr.md](adr.md): every decision with the options it beat.
- [The multi-turn study](../2026-12-12-unified-rag-multiturn/04-patterns.md#lessons-from-the-live-runs):
  the regex arms race this feature ends, and the lessons it set up.
- The [pattern catalog](../patterns/README.md): fail-closed defaults, untrusted model output,
  counts-only logging.
- `tests/eval/rag-bench/baseline.json`: the numbers a reranking or date-handling PR has to beat.
