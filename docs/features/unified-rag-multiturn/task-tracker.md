# Unified RAG Multi-turn Task Tracker

Plan: [plan.md](plan.md). Parent feature: [unified-rag-assistant](../unified-rag-assistant/task-tracker.md). Case study: [docs/case-studies/2026-12-12-unified-rag-multiturn/](../../case-studies/2026-12-12-unified-rag-multiturn/01-problem.md).

## Current Status

Plan written 2026-12-12 (planner, Opus) and reviewed by a consultant (plan §12 overrides §4–§5). Owner decisions: planner + fixed steps; knowledge-only past answers may be replayed, meeting-note answers never; clickable options deferred; option lists from before PR2 can't be picked by number; one live eval on the final PR3 code.

PR1 (schema) is implemented on `feat/unified-rag-multiturn-pr1-schema` and applied to the **local** stack only. It still needs code review and security review, then the release gate: `supabase db push --linked --dry-run` must list only `20261212000006`. No user-visible change until PR2.

## Tasks

### Done
- [x] Plan (`plan.md`)
- [x] Consultant review of the plan (plan §12)

### In Progress
- [ ] PR1 Schema - implemented 2026-12-12; `supabase/migrations/20261212000006_unified_rag_turn_state.sql`, `packages/database/src/database.types.ts`, `tests/rls/unified-rag-turn-state.rls.test.ts`; validation below (`rls` layer). Next: code review + security review (security-reviewer-2), then the release gate and the production push before PR2 merges.

### Planned
- [ ] PR2 State + shortcut (fixes "Number 1" after an options list). Depends on PR1 being in production (it calls `persist_unified_turn_v2` and `read_unified_turn_state`; PGRST202 fallback per C4).
- [ ] PR3 Planner, knowledge-answer replay, multi-turn eval, one live run
- [ ] PR4 (deferred) clickable options

### Deferred
- [ ] Drop the old 15-argument `persist_unified_turn` - C4; resume when PR2 has been stable in production.

## Validation

PR1, 2026-12-12, local Supabase only (`rls` layer; no UI change, so no Playwright run):

| Command | Result |
|---|---|
| `pnpm db:migrate:local` | Applied `20261212000006`; `supabase migration list --local` matches the repo |
| `pnpm db:generate` | Types regenerated. The committed file was last generated in #62, so the diff also brings in earlier drift |
| `pnpm typecheck` | Pass (all packages and apps) with the regenerated types |
| `pnpm exec vitest run --config vitest.rls.config.ts tests/rls/unified-rag-turn-state.rls.test.ts` | 41/41 pass, 0 skipped |
| The same, plus `unified-rag-index`, `-index-publish`, `-index-round2`, `-index-source-checks`, `-index-staged` and `unified-rag-route-v2` (`.rls.test.ts`) | 7 files, 178/178 pass, 0 skipped |
| `pnpm test:affected` | 5 files, 51/51 pass |

The new RLS file covers:
- anon and authenticated are denied EXECUTE on both RPCs, the validator and the trigger function; the answer table stays unreadable (forced RLS, the service role denied);
- validator: 23 shape cases, plus a fixed-message persist refusal and a direct-write CHECK;
- a BSB ref missing from `p_bsb_refs`; a foreign, other-thread or unknown `origin`;
- replay with a different or dropped state gives `UTR01`; a stateless v2 write replays through the old function;
- the old `persist_unified_turn` still works;
- read: answer only for a complete knowledge-only `answer`/`summary` turn; NULL for `uses_bsb`, aborted, error, `options`, `fixed` and `combined` turns; no row for another user's turn or a deleted or closing thread; more than 200 ids refused;
- purge clears the state on revoke, content change, delete, the expiry sweep (masked on read before the sweep) and the deleted-thread retention purge, and on a write that is purged at persist.

## Session History
- 2026-12-12: Trigger: in production, "Number 1" after a disambiguation list summarized an unrelated document (the intent model sees earlier questions only; option order and knowledge options aren't stored). Owner asked for multi-turn behaviour that stays faithful to retrieved sources. Plan by the planner agent; PR6 (#95) merged first.
- 2026-12-12: Consultant (Fable) plan review: proceed with changes; 1 Blocker (planner free text as an untracked channel for note titles) and 4 should-fix, all adopted in plan §12 (C1 option b; C5 narrows replay to the planner for v1).
- 2026-12-12: PR1 implemented (implementer, Opus) per plan §5 as amended by C3/C4: validator, column + CHECKs, a `BEFORE INSERT OR UPDATE` clear-on-purge trigger (every purge path writes `purged_at`, so no purge function changed), `persist_unified_turn_v2`, `read_unified_turn_state`, service-role-only grants. Beyond the plan:
  - the read also applies the turn select policy's role clauses (no meeting-note turns for a non-admin);
  - the replay hash omits the state when it is NULL, so retries across the old and new persist match;
  - the validator allows options and a pending action only on `options`/`topic` shapes.

  Case study 01, 02 and adr written. Risks: types regeneration carries earlier drift (typecheck passes); the expiry-sweep test waits about 4.5 s on the wall clock.
