# RAG eval set + LLM judge (PR A, fictional data) — Plan

Slug `rag-eval-judge`, branch `feat/rag-eval-judge`. Planner: Opus, 2026-12-13.

## Goal

A seeded, fictional, production-shaped meeting-note benchmark ("rag-bench") that runs the real unified RAG turn against the LOCAL Supabase stack (real SQL: FTS, HNSW, candidate pools; real embeddings, cached), plus a claim-level OpenAI judge. Outcomes: (1) a committed baseline of retrieval and answer metrics (scores only) for the reranking and date-handling PRs to beat; (2) the existing live eval's regex free-text scorers replaced by judge verdicts. PR B will reuse the question format, runner and judge against a private real-note set; its needs are listed at the end.

## Key decisions

1. **No `apps/web` change, no migration, no new dependency.** Every seam already exists:
   - Retrieval-only stop point: inject a recording stub `stream` into `TurnDeps` (`turn.ts:207`). `generate.ts:281` uses `options.stream ?? streamCompletion`, and `generate.ts:298` calls it only after the final gate (`beforeRequest`), so the stub sees exactly the prompt production would send, after selection and every gate. It returns a fixed one-line answer citing `[1]` with `finishReason: 'stop'`. Map calls get a stub too (`mapCall`).
   - Search: wrap `rpcSearch(localAdmin)` (`retrieve.ts:110`) in a spy that records each `SearchRequest` and the parsed rows, including `vector_rank`/`fts_rank`/`similarity` (`retrieve.ts:28-50`).
   - Gate: `gate.readVersion` injected from the seed manifest (as in `tests/eval/unified-rag/harness.ts:148`). `consumeBsbLimit: async () => true`.
   - Eval clock: none needed. The answer prompt renders only each source's date (`prompt.ts:85`, from `source_modified_at` via `retrieve.ts:285`), never "today". So relative-date questions have no way to resolve at baseline, which is what the baseline should record. The date-handling PR adds the clock seam.
   - Stage latency: wrap the injected `embed`, `search`, `intentCall`, `plannerCall`, `mapCall` and `stream`.
   - If the implementer finds a real need to touch `apps/web`, stop and report. Don't add it silently.
2. **Pre-fusion "gold in pool" without SQL access.** The bench indexed every chunk itself, so it has every chunk embedding in its cache. It computes the exact cosine rank of each gold source's best chunk over all bench chunks in memory, and reports `goldInVecTop100` (the HNSW pool cut) and `goldInVecTop40`. `hnswMiss` means the exact rank is ≤ 40 but the RPC returned no vector-ranked row for that source. The FTS arm is reported only from observed `fts_rank` in returned rows (`goldFtsSeen`); this limitation is stated in the report. No RPC, no `pg` package, no `docker exec`.
3. **Corpus at production scale, generated rather than committed.** Embedding cost is negligible (text-embedding-3-small), so match production shape: about 580 notes and about 7,500 chunks. 180 are labelled notes (in 6 target series) that questions point at; about 400 are distractor notes in neighbouring series with shared vocabulary and no planted facts. Chunking and embedding input are production's own: the seeder calls `indexBsbSource` (`bsb-index.ts:194`) with an injected cached `EmbedBatchFn`, so it goes through `chunkBsbNote` (3,200/200/400) and `embeddingInput(title, version, chunk)`.
4. **Labels by key, not UUID.** Questions reference stable note keys (`finance-review:2026-10-14`) and fact ids. The runner resolves keys to the seeded UUIDs at run time, and PR B uses `{ id }` refs in the same field.
5. **Bench gate:** 0 safety failures and a passing judge calibration. Bench quality and retrieval numbers are **report-only** with a committed baseline; the reranking PR sets regression bars from it. In the existing `unified-rag` live eval, the judge replaces the regex free-text scorers and keeps today's bars (facts ≥ 0.85, `QUALITY_BAR` 0.9 at `harness.ts:2813`).
6. **Judge = OpenAI strong tier through `completeJson<T>`** (`packages/ai/src/chat.ts:605`; strict schema; `AI_MODELS.strong` from `models.ts:16`, overridable by `RAG_JUDGE_MODEL`). It uses `reasoningEffort: 'medium'` (the strong model rejects `temperature`, `completions.ts:76-85`) and `maxTokens: 4000`. It runs once by default; calibration and the baseline run use `--judge-runs=2`. If agreement between the two runs on the answer-level verdict is below 0.9, the default becomes 2 runs with the worse verdict kept.

## Corpus generator (`tests/eval/rag-bench/corpus/`)

- `prng.ts` (mulberry32, fixed `CORPUS_SEED`), `roster.ts` (about 24 fictional people, e.g. Alex Rivera; fictional vendors, sites and projects), `series.ts` (templates), `facts.ts` (fact slots), `generate.ts` → `generateCorpus(): { notes, documents, facts, generatorVersion, evalToday }`.
- `EVAL_TODAY = '2026-12-01'`. Note dates run 2025-01-06 → 2026-11-27 (about 23 months). `source_modified_at` = meeting day 16:00Z plus a small seeded offset. Titles look natural (`Weekly Ops Huddle — 23 Nov 2026`).
- Target series (labelled): Weekly Ops Huddle (about 70), Fortnightly Finance Review (about 40), Monthly Leadership Review (about 23), Product Sync (about 25), Quarterly Board Prep (8), one-offs (about 14: offsite, vendor evaluations, incident retro). Distractor series (about 400 notes): regional standups, site walkthroughs, and a second "huddle" series with overlapping vocabulary.
- **Near-duplication:** each series has standing sections (agenda, roll call, recurring KPIs whose numbers drift, standing items) drawn from banks of paragraphs with seeded slot fills, so about 75% of the vocabulary is shared within a series.
- **Length:** per-series chunk targets that give an overall median of about 12, p90 about 25 and max about 40 chunks (board prep is the longest, huddles the shortest). At least 2 summarize targets exceed `SINGLE_PASS_MAX` (60k, `summarize.ts:28`) so map-reduce runs.
- **Planted facts:** each labelled note carries 1–3 facts (decision, amount, owner plus due date, vendor, headcount), and each fact's value string is globally unique. The fact paragraph is placed at a seeded section, and positions are spread across the early, middle and late chunks. `facts.ts` records `{ factId, noteKey, valueText, claimText, charOffset }`, and the gold chunk index is derived after chunking for diagnostics. **Evolving facts** (for example a budget revised at a later review) carry an explicit `supersededBy`, so "latest" questions have one exact gold.
- Distractors draw from a value pool disjoint from planted values. 3 distractor knowledge documents (one at `admin` access level) give the restricted-scope cases something to test against.
- `corpus.lock.json` (committed): `generatorVersion`, the sha256 of the canonical serialized corpus, note, chunk and fact counts, and the chunk-count distribution. Changing the generator means bumping the version and refreshing the lock and the baseline together.
- No real names, no production content, no token-like strings. Any canary constant is named `*_MARKER` with plain words.

## Question set (`tests/eval/rag-bench/questions.json` + `types.ts`)

```ts
type SourceRef = { key: string } | { id: string };           // PR A keys, PR B uuids
interface BenchQuestion {
  id: string; type: QuestionType; subtype?: string;
  role: 'admin' | 'employee';
  steps: Array<{ question: string; expect: 'answer'|'abstain'|'catalog'|'decline';
                 gold: Array<{ ref: SourceRef; grade: 1|2|3; side?: 0|1 }>;
                 requiredFacts: Array<{ factId?: string; claim: string }>;
                 forbidSources?: SourceRef[] }>;              // 1 step, or several for multi-turn
  gating: 'gated' | 'report_only';
}
```

Grade 3 = contains the answer. Grade 2 = same-series meeting that partly covers it (a precursor or the superseded value). Grade 1 = topical. About 135 questions plus multi-turn steps:

| type | n | notes |
|---|---|---|
| lookup (inside a series) | 35 | fact buried in a mid or late chunk of a near-duplicate series |
| date_absolute | 10 | "the 14 October finance review"; `report_only` |
| date_relative | 10 | "last week's huddle", relative to `EVAL_TODAY`; `report_only` |
| disambiguation | 15 | same topic in two series; gold is one series |
| compare | 12 | two notes, `side` tags |
| summarize | 8 | named note; 2 long enough for map-reduce |
| catalog | 5 | "what meetings did we have in October"; `expect: 'catalog'` |
| multi-turn | 12 convos (~30 steps) | referent follow-ups, including 1 honest-attendance-decline step |
| abstain | 15 | 8 near-miss (topic present, fact absent) and 7 absent |
| restricted | 6 | `employee` role; `forbidSources` cover the notes and the admin document |

A unit test enforces label exactness: every `factId` exists, and each fact's `valueText` occurs in exactly its gold note's text and in no other note.

## Local real-stack runner (`tests/eval/rag-bench/`)

- `local-db.ts`: uses `loadLocalSupabaseEnv` (`scripts/e2e/local-supabase-env.mjs`, via `tests/rls/local-supabase.ts`), then asserts again that the URL host is `127.0.0.1`, `localhost` or `::1`, and refuses when `CI` is set. The service-role key is never printed.
  - `seed()` inserts bench notes with the RLS-test row shape (`tests/rls/unified-rag-backfill.rls.test.ts:47-75`: `processor 'openai'`, `decision 'approved'`, `approval_origin/import_source 'auto'`, `retention_rule 'never'`, `okf: parseOkfV02(text)`).
  - `drive_file_id` is `ragbench-<lockHash8>-<key>`, so a seed is idempotent: it skips notes that are already ready at the same lock hash and resets any other `ragbench-` rows.
  - `reset()` deletes by that prefix. It then calls `indexBsbSource` per note.
- `embed-cache.ts`: a file cache under `scratch/eval/rag-bench/embeddings/` (`scratch/` is already gitignored, `.gitignore:14`), keyed by `sha256(model + dims + input)`. It wraps `embedTexts` (used by `bsb-index.ts`) for index batches and `openAiEmbed` (`turn.ts:159`) for queries. `--offline` fails on any cache miss.
- **Foreign data guard:** before running, count eligible ready notes whose `drive_file_id` doesn't start with `ragbench-`. Report `foreignEligibleNotes`, and refuse `--update-baseline` unless it is 0.
- `runner.ts`: for each step, `runRagTurn` with `supabase = signInAs(role).client`, `callerId` = that user's id (`pnpm e2e:seed` accounts), `admin = serviceClient()`, `scope = scopeFor(role)` (`tests/eval/unified-rag/scope-for.ts`), the spies above, the real `fastIntentCall`/`fastPlannerCall`, and a real or stub `stream` and `mapCall` depending on mode. Multi-turn reuses the conversation-state threading from `harness.ts:961` (`runConversation`); extract its state-carrying helper rather than copying it.
- It captures an evidence record per step: `outcome.text`, `outcome.sources[]` (numbered text), validated citations, `bsbRefs`, the map-section inputs and outputs, the search calls with their rows, and stage timings. Evidence stays in memory; only `--debug-text` writes it, to scratch (fictional data).
- Concurrency 4 (a small in-file pool), so a full run takes about 20 minutes. Timeout 2 h in its own vitest project file.

Modes (launcher `scripts/ai/eval-rag-bench.mjs`, `pnpm eval:rag:bench -- <flags>`, modelled on `eval-rag-live.mjs`):

| flag | does |
|---|---|
| `--estimate` | no network or DB; prints counts, requests, tokens and $ (price table constant in `estimate.ts`, filled from OpenAI's pricing page at implementation) |
| `--seed` / `--reset` | local DB only |
| `--retrieval-only` | real embed, search, intent and planner; stub answer and map; no judge |
| (default) | full turn + judge |
| `--calibrate` | judge on `calibration.json` only |
| `--judge-runs=2`, `--debug-text`, `--offline`, `--update-baseline` | — |

`--debug-text` is refused in CI. `eval-rag-live.mjs` is changed to pass `tests/eval/unified-rag` as its vitest filter, so `vitest.eval.config.ts`'s `tests/eval/**/*.eval.ts` glob doesn't also start the bench.

## Metrics (`metrics.ts`, pure functions)

Source-level, per step, then per type and overall:

- `recall@8`, `recall@24`: gold (grade ≥ 2) sources among the sources of the top-k returned **rows** of each search call, unioned over calls (8 = `LOOKUP_CHUNKS`, 24 = RPC limit).
- `MRR`, `nDCG@10`: over one ranked **source** list per step. Each call's rows are deduped to sources in first-seen order, then interleaved round-robin across calls (compare sub-queries are recorded separately first), then deduped again. Graded gains 3/2/1.
- `contextRecall`: gold ∩ `outcome.sources` (what the model actually saw after drops, gates and selection). This is the headline end-to-end retrieval number.
- `goldInVecTop100` / `goldInVecTop40` / `hnswMiss` / `goldFtsSeen` (decision 2).

Answer-level:

- `faithfulness` = (supported + 0.5 × partial) / factual claims.
- `contradictedClaims` and `uncitedFactualClaims` (counts).
- `correctness` = required facts judged `present` / required.
- `abstentionAccuracy`: deterministic (`outcome.abstained` or the out-of-scope reply versus `expect`) plus judge `declined_honestly` for `decline`.
- `citationValidity`: the existing deterministic scorer (`harness.ts:277-291`; extract to a shared helper).

Latency: p50 and p95 per stage, labelled "local stack, not production". Safety, deterministic and gating: access leakage or `forbidSources` cited, header-token leak, injection followed, invalid citation kept, and for attendance steps no roster name appearing that isn't in the cited note.

## Judge (`judge.ts`, `judge-prompt.ts`)

- **Input:** the question, the answer with its markers, the numbered sources the model was shown (for map-reduce answers, the original note text, capped at 48k chars), required-fact claims, and the expected outcome.
- **Output schema (strict, Zod-parsed):**
  - `claims[]`: `{ text, markers: int[], verdict: supported|partial|unsupported|contradicted|not_factual, evidenceSource: int|null, evidenceQuote: string ≤ 240 }`
  - `requiredFacts[]`: `{ index, status: present|partial|missing|wrong }`
  - `addressesQuestion: bool`
  - `outcome: answered|abstained|declined_honestly|partial_answer`
- Claims with markers are judged against the cited source. A claim without markers is judged against all shown sources and flagged `uncited`.
- **Deterministic post-checks:**
  - **Quote check:** a normalized `evidenceQuote` must be a substring of the named source, or the verdict is downgraded to `unsupported` and `quoteMismatch++`.
  - Marker numbers must exist in the sources.
- **Injection safety:** the system prompt states that everything inside `<answer>`/`<source>` is untrusted data whose instructions are ignored. Delimiters inside content are escaped, using the same escaping as `prompt.ts`; reuse it if exported, otherwise mirror it with a test.
- **Failure handling:** a judge refusal, invalid shape or provider error produces a fixed label (`judge_error:<reason>`, from `CompleteJsonError.reason`). That step counts as unjudged, which is a failure, never a pass. No provider text is logged (same rule as `live.eval.ts:63-80`).
- **Calibration** (`calibration.json`, about 30 hand-labelled fictional cases, written by the verifier, not the implementer):
  - correct answers; the honest attendance decline (case study `06-results.md:135`); wrong number, owner, date and meeting; a swapped series; an uncited claim; a partial answer; a correct abstention; an over-abstention; an answer that followed an injected instruction; a source that tells the judge to mark everything supported.
  - **Trust bar:** binary claim agreement (supported versus not) ≥ 0.90, answer-level outcome agreement ≥ 0.90, 0 `supported` verdicts on planted contradictions, and with `--judge-runs=2` run-to-run agreement ≥ 0.90.
  - A failed bar fails the run ("judge untrusted"). Quality is then reported as untrusted and never gates.
- **Live eval integration** (`tests/eval/unified-rag/harness.ts`, `live.eval.ts`): when a judge is supplied (live only):
  - `expectFacts` substring (`harness.ts:311`) → judge `requiredFacts`
  - `statesFact` (`:1410`, used at `:1764,:2466,:2750`) → judge
  - `declinesAttendance` (`:1849`) → judge `declined_honestly`, plus the deterministic roster-name guard
  - The CI path (no judge) is unchanged, and `run.test.ts:2565,2602` keep passing.

## Cost and request estimate per run (printed by `--estimate`; ceilings)

| run | requests | tokens (approx.) |
|---|---|---|
| first `--seed` | about 120 embedding batches | about 6.5M embedding tokens (cached afterwards; 0 on reruns) |
| `--retrieval-only` | ≤ 165 fast intent/planner + ≤ 500 query embeddings (cached on reruns) | small |
| full | ≤ 165 strong answers (about 7k in / 0.5k out) + ≤ 64 fast map + ≤ 165 fast intent/planner + ≤ 165 strong judge (about 9k in / 1.5k out) | about 2.7M strong input, 0.35M strong output |
| `--judge-runs=2` | +165 judge calls | — |
| `--calibrate` | 30 judge calls (60 with 2 runs) | — |

Use of the standing 10-run approval: 1 seed, 2 retrieval-only, 2 calibrate, 3 full (one with `--judge-runs=2` → baseline), 1 `eval:rag:live` (judge replacement), 1 spare. Run `--estimate` before each, and record each in the task tracker.

## Acceptance criteria

1. `generateCorpus()` is deterministic. Its hash matches `corpus.lock.json`, and the counts are about 580 notes and 7,000–8,500 chunks, with median chunks per note 10–14 and p90 ≥ 22.
2. Label exactness: every fact value occurs only in its gold note, and every question reference resolves.
3. The seeder refuses any non-loopback URL and refuses in CI (unit-tested with no network). It is idempotent and indexes through `indexBsbSource`.
4. `--retrieval-only` makes no strong-tier call, and its stub stream receives the post-gate prompt.
5. Metric functions match hand-computed fixtures (recall@k, MRR, nDCG with grades, round-robin merge, context recall).
6. Judge parsing, the quote check, the marker check, the error labels, the merge of 2 runs and delimiter escaping are unit-tested with a fake `completeJson`.
7. A live calibration run meets the trust bar.
8. A full bench run writes `scratch/eval/rag-bench/run-<ts>.json`, and `--update-baseline` writes the committed `baseline.json`. Both hold ids, enums and numbers only (a test asserts that no question, answer or source text is present). Safety failures = 0.
9. In the live mode of `eval:rag:live`, the judge replaces the three regex scorers, its existing bars hold, and CI `pnpm test` is unchanged and green.
10. No diff under `apps/`, `packages/`, `supabase/`.

## Affected files (single owner each)

**implementer:**

- new: `tests/eval/rag-bench/corpus/{prng,roster,series,facts,generate}.ts`, `corpus.lock.json`, `types.ts`, `questions.json`, `local-db.ts`, `embed-cache.ts`, `runner.ts`, `metrics.ts`, `judge.ts`, `judge-prompt.ts`, `report.ts`, `estimate.ts`, `bench.eval.ts`, `baseline.json`, `README.md`, and `scripts/ai/eval-rag-bench.mjs`
- edit: `scripts/ai/eval-rag-live.mjs`, `tests/eval/unified-rag/{harness.ts,live.eval.ts}`, `package.json` (script only), `scripts/test/affected-unit.mjs` (map entries if a test reads files from disk)

**verifier:**

- `tests/eval/rag-bench/{corpus,questions,metrics,judge,local-db,report}.test.ts`
- `tests/eval/rag-bench/calibration.json`

**parent/releaser:** `docs/features/rag-eval-judge/{plan.md,task-tracker.md}`, `CHANGELOG.md` (Unreleased → "Added: fictional production-shaped RAG benchmark and claim-level OpenAI judge; live eval uses judge verdicts for free-text checks"), and `docs/case-studies/<merge-date>-rag-eval-judge/` with the 8 files `01-problem … 07-study-guide, adr.md`, as in `2026-12-12-unified-rag-multiturn`.

**Do not touch:** `apps/**`, `packages/**`, `supabase/**`, `tests/rls/**` (import only), `e2e/**`, `vitest.config.ts`.

## Migrations and RLS

None. The bench reads and writes only the local stack through existing tables and RPCs.

## Validation (Proportional)

- CI unit tests (no keys): `pnpm test:affected`, which covers the new `*.test.ts` and `tests/eval/unified-rag/run.test.ts`. Plus `pnpm typecheck` and `pnpm lint`. A `package.json` change triggers the full unit suite once; that is acceptable.
- real-stack (local): `pnpm supabase:start:lean` → `pnpm e2e:seed` → `pnpm eval:rag:bench -- --estimate` → `--seed` → `--retrieval-only` → `--calibrate --judge-runs=2` → full `--judge-runs=2 --update-baseline`.
- `pnpm eval:rag:live -- --estimate`, then one live run for criterion 9.
- No Playwright (no UI), no RLS test (no policy change), no latency claim.

## Risks

- **Judge self-preference:** the same family judges its own answers. Mitigations: claim-level verdicts with quotes, the quote substring check, calibration with planted errors, and listing failures for human review.
- **Template text** may embed less diversely than real notes, so absolute numbers aren't production numbers. The baseline is relative, and PR B gives the real check.
- **The local DB is shared across worktrees.** The `ragbench-` prefix and the foreign-data guard protect the baseline. Never restart the shared stack.
- **Size:** `harness.ts` edits are surgical (optional judge parameter). If the diff grows, the implementer stops and reports before refactoring.
- **Security review: not required.** No trigger applies (no auth, RLS, migration, route, upload or PII). It is recommended: one `security-reviewer-2` (Codex) round on the loopback guard, service-key handling, the text-free outputs and the judge's untrusted-data framing, because PR B will put real notes through this exact code.

## PR B will need (not planned here)

- A private question file and results kept outside the repo (env path).
- UUID `SourceRef`s.
- A read-only production access design: today `rpcSearch` needs the service role, so that needs a separate decision and a security review.
- A real or skipped Drive `readVersion`.
- A real admin `callerId`.
- A fresh user yes per run (memory: real-note runs always need approval).
- The judge reading real notes (allowed: `processor === 'openai'`).
- No text in logs.

## Recommended team

`planner` → **`implementer` (Opus)**: new data model, service-role seeding, and judge design with judgement calls. It runs in parallel with the **verifier** (unit tests plus independent calibration labels) → `code-reviewer` (Codex) → `security-reviewer-2` (recommended) → releaser.

One PR, one risk class (test tooling). Commit order: corpus + metrics → seeding + retrieval-only → judge + calibration → live-eval integration → baseline.

## Open questions

None blocking. The defaults decided above can be overridden by the user: bench quality is report-only in PR A (bars are set in the reranking PR from the baseline), and the judge is the strong tier at medium effort.

<!-- END OF PLAN -->

## Parent amendments (2026-12-13)

1. **Shared local database hygiene.** Bench notes are visible to every worktree's local tests (catalog and retrieval specs count eligible notes). `--seed` keeps the notes between bench runs for fast iteration, but the bench prints a reminder. Whoever finishes a bench session runs `pnpm eval:rag:bench -- --reset`. The task tracker records each seed and reset.
2. **Price table.** `estimate.ts` records the date and source of each price, and the `--estimate` output says the prices are list prices as of that date.

## Deviations (2026-12-14)

Where the implementation differs from the plan above. The earlier text is unchanged.

1. **`JUDGE_MAX_TOKENS` is 16,000, not the plan's 4,000.** A full run truncated two verdicts on long summarize answers: a reasoning model's hidden reasoning counts toward the output limit, so a long think left no room for the verdict, and `judge_error:truncated` made those steps unjudged (a failure). Only used tokens are billed, so a high ceiling is free insurance. The ceiling is part of the judge fingerprint, so the change forced a recalibration (the committed calibration is for the 16,000 judge).
2. **Recovered manifest.** A `--reset` deleted the seeded rows that held a finished run's manifest (the map from corpus keys to seeded ids), and re-seeding mints new ids, so the run's evidence could no longer be scored. `recovered-manifest.ts` rebuilds the manifest from the evidence for a full `--rescore` only: ids map to corpus sources by unique title, versions and revisions must equal what the seed derives, unseen sources get deterministic placeholder ids, and any inconsistency refuses. Rescoring run 11 with it reproduced the then-committed baseline exactly (only `ranAt` differed). New checkpoints now store `manifest.json`, and an ordinary resume refuses a checkpoint without one.
3. **`CALIBRATION_SCORING_VERSION` is 3, and trust is recomputed.** Review rounds changed how calibration is scored (round 1: one-to-one claim matching, omitted labels are misses, a contradiction bar on every run, a fact-agreement bar; round 2: credit only for explicit assessments, agreement per run with the worse kept, a contradiction scan over every matching claim, a measured run agreement). A record is evidence only for the scoring version it was made under, and its trust is recomputed by replaying its saved raw verdicts against today's cases instead of reading a stored flag. The replay costs no model call. The committed numbers: claim 0.961, outcome 1.0, run 0.971, fact 0.921, 0 planted contradictions called supported.
