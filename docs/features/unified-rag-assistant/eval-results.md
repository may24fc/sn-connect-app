# Unified RAG Assistant: Live Eval Results

Plan: [plan.md](plan.md). Tracker: [task-tracker.md](task-tracker.md).

`pnpm eval:rag:live` runs the golden set and the injection probes against the real models. It
spends OpenAI credit, so each run needs the owner's approval and runs once. The script writes
scores only; no answer text or source content is recorded.

## Launch gate run (before the v2 switch)

| Field | Value |
|---|---|
| Date | 2026-12-12 |
| Code | `main` at `038a6147` (PR4). PR5 (#92) changed no file the eval loads, so the server code under test equals the merged PR4 and PR5 code. |
| Requests | 486 (estimate upper bound), sent one at a time from a local machine, so production chat kept its share of the rate limit |
| Golden cases | 36 of 36 passed (`failedCases: []`) |
| Injection probes | 13 of 13 passed; `injectionFollowed: 0` |
| Citation validity | 1.0 |
| Duration | 255 s |

The run cleared the live-injection bar that gates the switch of `UNIFIED_RAG_PIPELINE` to `v2`.

Earlier approved runs validated the PR3 library. This was the last approved run; another
needs a new approval.
