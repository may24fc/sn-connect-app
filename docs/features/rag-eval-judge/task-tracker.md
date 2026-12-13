# RAG Eval Set + LLM Judge Task Tracker

Plan: [plan.md](plan.md). Parent features: [unified-rag-assistant](../unified-rag-assistant/task-tracker.md), [unified-rag-multiturn](../unified-rag-multiturn/task-tracker.md).

## Current Status

Plan written 2026-12-13 (planner, Opus) after Codex research. Owner decisions (2026-12-13): fictional corpus in the repo plus a private real-note set (PR B, kept outside the repo); judge on OpenAI only (notes are approved for OpenAI processing only); standing approval for up to 10 live runs on fictional data, each estimated first. Runs on real notes need a fresh yes each time.

PR A (fictional bench + judge): implementer and verifier lanes started.

## Tasks

- [x] Research (Codex)
- [x] Plan (`plan.md`)
- [ ] PR A: corpus generator + lock
- [ ] PR A: questions + label-exactness test
- [ ] PR A: local seeder + embedding cache + retrieval-only runner
- [ ] PR A: metrics
- [ ] PR A: judge + calibration (verifier labels)
- [ ] PR A: live eval uses judge verdicts for free-text checks
- [ ] PR A: committed baseline
- [ ] PR A: reviews (code-reviewer, security-reviewer-2)
- [ ] PR A: case study, CHANGELOG, release
- [ ] PR B: private real-note set and read-only production runner (separate plan)

## Live run log (standing approval: 10 fictional runs)

| # | Date | Command | Estimate | Result |
|---|---|---|---|---|

## Validation

(Entries added by the verifier and the parent.)
