# Unified RAG Multi-turn Task Tracker

Plan: [plan.md](plan.md). Parent feature: [unified-rag-assistant](../unified-rag-assistant/task-tracker.md).

## Current Status

Plan written 2026-12-12 (planner, Opus). Consultant review of the plan before PR1 (data model, service-role functions, prompt-injection framing). Owner decisions: planner + fixed steps; knowledge-only past answers may be replayed, meeting-note answers never; clickable options deferred; option lists from before PR2 can't be picked by number; one live eval on the final PR3 code.

## Tasks

### Done
- [x] Plan (`plan.md`)

### In Progress
- [x] Consultant review of the plan (plan §12)
- [ ] PR1 Schema: `turn_state` column, validator, purge trigger, `persist_unified_turn_v2`, `read_unified_turn_state`, rls tests

### Planned
- [ ] PR2 State + shortcut (fixes "Number 1" after an options list)
- [ ] PR3 Planner, knowledge-answer replay, multi-turn eval, one live run
- [ ] PR4 (deferred) clickable options

## Session History
- 2026-12-12: Trigger: in production, "Number 1" after a disambiguation list summarized an unrelated document (the intent model sees earlier questions only; option order and knowledge options aren't stored). Owner asked for multi-turn behaviour that stays faithful to retrieved sources. Plan by the planner agent; PR6 (#95) merged first.
- 2026-12-12: Consultant (Fable) plan review: proceed with changes; 1 Blocker (planner free text as an untracked channel for note titles) and 4 should-fix, all adopted in plan §12 (C1 option b; C5 narrows replay to the planner for v1).
