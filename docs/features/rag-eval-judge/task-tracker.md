# RAG Eval Set + LLM Judge Task Tracker

Plan: [plan.md](plan.md). Parent features: [unified-rag-assistant](../unified-rag-assistant/task-tracker.md), [unified-rag-multiturn](../unified-rag-multiturn/task-tracker.md).

## Current Status

Plan written 2026-12-13 (planner, Opus) after Codex research. Owner decisions (2026-12-13): fictional corpus in the repo plus a private real-note set (PR B, kept outside the repo); judge on OpenAI only (notes are approved for OpenAI processing only); standing approval for up to 10 live runs on fictional data, each estimated first. Runs on real notes need a fresh yes each time.

PR A (fictional bench + judge) is implemented on `feat/rag-eval-judge`. Two full review rounds and a narrow round 3 on the round-2 Blockers are done (the last security re-check found no Blockers). The calibration is trusted under the final rules (recalibrated, raw `2026-12-14T03-59-51-455Z`). The committed baseline is the zero-call rescore of full run 11 under the round-2 rules, kept with its provenance written down (see Baseline provenance). The case study (`docs/case-studies/2026-12-14-rag-eval-judge/`), the plan's "Deviations" note and the CHANGELOG entry are written. PR B has not started.

## Tasks

- [x] Research (Codex)
- [x] Plan (`plan.md`)
- [x] PR A: corpus generator + lock
- [x] PR A: questions + label-exactness test
- [x] PR A: local seeder + embedding cache + retrieval-only runner
- [x] PR A: metrics
- [x] PR A: judge + calibration (verifier labels)
- [x] PR A: live eval uses judge verdicts for free-text checks
- [x] PR A: committed baseline (rescored under the round-2 rules; MRR 0.231, nDCG@10 0.242, faithfulness 0.842, 37 title-only claims)
- [x] PR A: review rounds 1 and 2 (code-reviewer, security-reviewer-2)
- [x] PR A: narrow review round 3 on the round-2 Blockers, and its delta re-check
- [x] PR A: case study, CHANGELOG
- [ ] PR A: release
- [ ] PR B: private real-note set and read-only production runner (separate plan)

## Live run log (standing approval: 10 fictional runs)

Reconstructed from the run records and logs kept under `scratch/eval/` (gitignored). Every live run on fictional data was estimated first with `--estimate`. Spend across all paid runs was about $42: the earlier roughly $40 plus the roughly $2.31 recalibration below.

| # | Date | Command | Result |
|---|---|---|---|
| 1-2 | 2026-12-13 | `--retrieval-only` | Retrieval-only runs against the local stack (the first record is 14:02 UTC); no judge |
| 3 | 2026-12-13 | `--calibrate --judge-runs=2` | Untrusted: claim agreement 0.884 against the 0.90 bar. The rubric was fixed (a claim joining items is partial when a source states only one) |
| 4 | 2026-12-13 | `--calibrate --judge-runs=2` | Trusted under the first scoring rules (a 1.0 that review later showed to be too easy) |
| 5, 6 | 2026-12-13 | `--judge-runs=2 --update-baseline` | Both died in setup with "other side closed" (the event-loop trap); $0 |
| 7 | 2026-12-13 | `--judge-runs=2 --update-baseline` | Completed; the baseline was refused because long summaries hit the 4,000-token judge ceiling |
| 8 | 2026-12-13 | `--calibrate --judge-runs=2` | The recalibration the 16,000-token ceiling forced (a new judge fingerprint); trusted, run agreement 0.971 |
| 9 | 2026-12-13 | `--judge-runs=2 --update-baseline --debug-text` | A judge call hung and the run took about 8.5 hours of wall time; 24 judge errors, baseline refused. This is what the deadlines, checkpoints and resume work answers |
| 10 | 2026-12-14 | `pnpm eval:rag:live` (judge scoring) | 36/36 golden, 13/13 probes, 39/39 multi-turn, 86/86 quality-checked steps, 0 judge errors |
| 11 | 2026-12-14 | `--judge-runs=2 --update-baseline --debug-text` | Beyond the standing allowance, owner-approved. 148 steps, 143 judged, 0 judge errors, trusted. The source of the committed baseline |
| calibration under scoring version 2 | 2026-12-14 | `--calibrate --judge-runs=2` | Beyond the standing allowance, owner-approved. The strict scorer gave claim 0.961, outcome 1.0, run 0.971, fact 0.921; its raw verdicts were saved |
| recalibration under the final rules | 2026-12-14 | `--calibrate --judge-runs=2` | About $2.31. Raw `2026-12-14T03-59-51-455Z`, 35 cases, every case input-hashed: claim 0.980, outcome 1.000, run 1.000, fact 0.921, 0 contradictions supported, trusted. It replaces the earlier figures, which came from a raw without input hashes that the final rules treat as diagnostic only |
| full run, stopped by its estimate | 2026-12-14 | `--estimate` | Ceiling $14.93; the owner declined the run for this PR. $0 spent |
| rescores | 2026-12-14 | `--rescore` and the calibration replay | $0, no model call: the baseline after each scoring fix (the last one with a recovered manifest) and the scoring-version-3 calibration replay (same four numbers, 0 contradictions supported) |

## Validation

- `tests/eval/rag-bench`: 962 tests in 17 files, all passing, with no key, no network and no database. `tests/eval/unified-rag/run.test.ts`: 149 tests (the CI eval is unchanged).
- Final validation at `906e9879`: `pnpm test:affected` 4,399 passed, 1 skipped; precheck, `check:credentials` and typecheck pass; `tests/eval/rag-bench` plus `run.test.ts` 1,111 tests (962 + 149).
- No diff under `apps/`, `packages/` or `supabase/`.
- Calibration (scoring version 3, 35 fictional cases, two judge runs, raw `2026-12-14T03-59-51-455Z`, every case input-hashed): claim agreement 0.980, outcome 1.000, run 1.000, fact 0.921, 0 planted contradictions called supported, 0 judge errors, trusted. The earlier figures (0.961, 1.0, 0.971, 0.921) came from a raw without input hashes; under the final rules that raw is diagnostic only.
- Baseline (`baseline.json`, 128 questions, 148 steps): 143 of 143 due judgements succeeded, 0 judge errors, 0 safety failures.

## Decisions

Full records with options and rationale are in `docs/case-studies/2026-12-14-rag-eval-judge/adr.md`. The ones that shaped the work:

- Fictional generated corpus, text not committed, pinned by `corpus.lock.json`; the real-note set is PR B.
- OpenAI-only judge; claim-level verdicts with verbatim, verifiable quotes; absence claims checked both ways.
- Quality numbers are report-only with a committed baseline; the gate is safety. An unjudged or failed step scores as a failure and refuses the baseline.
- Calibration bars of at least 0.90, and trust tied to the judge fingerprint, run count and scoring version (now 3, recomputed from saved raw verdicts).
- `JUDGE_MAX_TOKENS` raised from 4,000 to 16,000 after long summaries truncated.
- Rescore from saved raw verdicts instead of re-running the judge; the recovered manifest made that possible for run 11.
- No change under `apps/`: the retrieval-only stop point is a stub `stream` injected after every gate.
- Text only under `--debug-text`, behind one policy every writer re-checks, with a post-flight foreign-source check.
- Legacy multi-search steps without call order have no MRR or nDCG (n/a), not a guessed one.
- The foreign-source guard scope stays approved notes and active documents, because the retrieval SQL reads only those (migration `20261212000005`).
- Calibration is trusted only from an input-hashed, digest-verified raw; a baseline is never published from a recovered manifest.

## Review rounds

- Round 1: 4 Blockers from the code review and 4 from the security review. All fixed as rules, with tests.
- Round 2 (second full round): Blockers B1-B6 (foreign-source scope in any state, the full document marker, calibration credit and integrity with scoring version 3, resume compatibility, file confinement) and should-fix groups S1-S6, all fixed with tests.
- Round 3 (narrow re-check of the round-2 Blockers): B2 and B3 fixed; B1, B4, B5 and B6 partial; one new Blocker (a baseline could be published from a recovered manifest). Final pass `67437a0f` + `065e7fb4`: a preflight foreign hit aborts every mode and debug text is gated by a per-step manifest check; calibration raws must input-hash every case, the raw sha256 is recorded and verified, and the baseline records `calibrationRawTs` and its sha256; the checkpoint stores its scoring version; `--update-baseline` with `--recovered-manifest` is refused; every path component is lstat-confined, artifacts use `wx`, and the baseline is written as a temp file then renamed.
- Round 3 delta re-check: security found no security Blockers. Code found four small items, fixed in `efa04826` + `906e9879`: debug text is also checked in retrieval-only mode; one bounded read that is hashed and parsed; resume verifies the prior digest; the baseline is confined from the repo root. Two items were accepted: the stat-to-read growth race (the same-user TOCTOU on `scratch/` that is already deferred) and an unparseable calibration record failing closed (it cannot be proven unrelated).

## Baseline provenance

The committed baseline (`8ae11bd0`) came from a zero-call rescore that used the recovered manifest and the earlier calibration. Under the final rules the tool would refuse to publish it that way. It is kept because the corpus was regenerated byte-identical to the lock, the owner declined a roughly $13 to $15 regeneration for this PR (the estimate ceiling was $14.93), and the file is only written by the tool, never read back. The first future paid full run (ceiling about $12.62 now that calibration is trusted) replaces it and adds the calibration provenance fields (`calibrationRawTs` and its sha256).

## Local cleanup

Two stale non-bench rows in the local database were deleted with the owner's approval before the final rescore. The bench's own rows are removed with `--reset`, which deletes only exact-marker rows.

## Deferred follow-ups

Recorded, not done in PR A:

- Regenerate the baseline with a paid full run (needs owner approval).
- Wall-clock cancellation gaps.
- Privacy of mutations through the issued client.
- Launcher env inheritance for direct vitest.
- `apps/web` upstream error-code logging.
- The sign-in request uses the helper's default transport.
- Same-user TOCTOU on `scratch/`, extended: the stat-to-read growth race, and a linked folder above `tests/eval` was fixed for the baseline only.
- Model exposure to a row inserted into the local database mid-run (accepted).
- The calibration resume refuses when an unrelated record is corrupt (fail-closed by design).
- Judge prompt: put the title in the body, or ask for two quotes.
- The PGRST202 persist fallback.
- The flaky docx-extract test (tabled).

Accepted by design: required-fact credit is independent of claim evidence.
