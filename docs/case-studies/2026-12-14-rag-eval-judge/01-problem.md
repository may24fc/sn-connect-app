# 01. The problem: an eval that can't tell a good answer from a lucky one

## What the owner asked

The multi-turn assistant had just shipped (see the [2026-12-12 case study](../2026-12-12-unified-rag-multiturn/01-problem.md)). Its eval was green. The owner's next request was about quality, not features: they wanted *production-grade* answers, "since we are dealing with tons of documents".

That sentence is a hypothesis about the data. Before building anything, the first job was to check it.

## What production actually holds

A metadata-only measurement (counts and shapes, no text) of the production index showed a different picture from "tons of documents":

| What | Shape |
|---|---|
| Meeting notes | 582 |
| Indexed chunks | 7,844 (a median of 13 chunks per note) |
| New notes | 40 to 110 a month |
| Knowledge-base documents | 1 |

The volume is **meeting notes**, not uploaded documents. And meeting notes have a property that makes retrieval hard in a specific way: they recur. A weekly ops huddle, a fortnightly finance review and a monthly leadership review each produce a new note every cycle, built from the same agenda, the same roll call, the same standing items and the same recurring numbers. A question like "which vendor did we pick for the fit-out?" has one right meeting and dozens of look-alikes.

So the quality problem is not "can the system search a lot of text". It is "can it find the *one* meeting among many near-duplicates of itself, and then state only what that meeting says". That is a different thing to measure.

## What the old eval could and couldn't see

The existing live eval (`tests/eval/unified-rag/`) is good at what it was built for: access leakage, injection, citation validity, multi-turn state. It was never meant to rank retrieval quality, and it had three weaknesses for that job:

| Weakness | Why it blinds the eval |
|---|---|
| **Six fixture notes** | With six notes there are no look-alikes. Any retriever finds the right one. |
| **Retrieval simulated in memory** | The real SQL was never exercised: full-text search, the HNSW vector index, and the candidate pools that narrow the results (100 vector candidates, cut to 40 per arm, fused into the 24 rows the RPC returns, of which the answer prompt reads 8). Every interesting failure lives in that funnel. |
| **Binary recall, regex scoring** | "All expected sources found" is yes/no, so it can't say *how far down* the right note sat. Free-text answers were scored with regexes and substring checks, which can't tell a faithful answer from one that happens to contain the right words. |

The third weakness had already cost something. In the 2026-12-13 live run, one multi-turn step was a perfect answer: the assistant said the note doesn't list who attended (and named no one), which was the honest, correct reply. It failed the eval because the wording didn't match the decline regex. A human read it and passed it. The earlier study ended with "an LLM judge is the production-grade follow-up". This is that follow-up.

## Why a measuring stick comes first

Two pieces of quality work were already waiting:

- **Reranking:** retrieve a wider pool, then reorder it with a stronger signal so the right meeting beats its look-alikes.
- **Date handling:** questions like "last week's huddle" or "the 14 October finance review" need the assistant to know *today's* date and to treat dates as structure, not just words.

Both are claims of the form "this change improves answers". With a six-note, regex-scored eval you can't prove that claim, and you can't catch the case where the change makes things worse somewhere else. The deliverable of this feature is therefore not a better assistant. It is the **ruler**: a benchmark that measures retrieval and answer faithfulness at production scale, so later PRs can be held to a number.

## Constraints the ruler must keep

The repository is public, and the real notes are meeting notes about real people. That drives most of the design:

- **No real data in the repo.** The benchmark text must be fictional and, ideally, not committed at all.
- **Production is never touched.** The benchmark runs against the *local* Supabase stack only. The real SQL is used, but the rows are the benchmark's own.
- **No change to `apps/`, `packages/` or `supabase/`.** A test harness that needs production code changes is a risk to the thing it measures.
- **The judge must be OpenAI.** Meeting notes are approved for OpenAI processing only. A judge from another provider would be a processing decision nobody made.
- **Scores on disk, text off disk.** Reports hold ids, enums and numbers. Any text capture is opt-in, local and fictional-only.
- **Bounded spend.** The owner approved up to 10 live runs on fictional data, each estimated first. Anything on real notes needs a fresh yes every time.
- **The judge must earn trust.** A model grading a model is only evidence if someone has first shown that the grader agrees with a human on cases where the answer is known.

## The question this study answers

How do you measure a retrieval-augmented assistant well enough that a later change can *prove* it helped, when the grader is itself a language model that you also have to prove?

PR A, described in [02-design.md](02-design.md), builds the fictional benchmark, the judge and the calibration that vouches for it, and commits a baseline. PR B, a private benchmark drafted from real notes without the assistant ever reading them, is a separate follow-up.
