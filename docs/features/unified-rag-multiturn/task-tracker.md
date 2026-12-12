# Unified RAG Multi-turn Task Tracker

Plan: [plan.md](plan.md). Parent feature: [unified-rag-assistant](../unified-rag-assistant/task-tracker.md). Case study: [docs/case-studies/2026-12-12-unified-rag-multiturn/](../../case-studies/2026-12-12-unified-rag-multiturn/01-problem.md).

## Current Status

Plan written 2026-12-12 (planner, Opus) and reviewed by a consultant (plan §12 overrides §4–§5). Owner decisions: planner + fixed steps; knowledge-only past answers may be replayed, meeting-note answers never; clickable options deferred; option lists from before PR2 can't be picked by number; one live eval on the final PR3 code.

PR1 (schema) is implemented on `feat/unified-rag-multiturn-pr1-schema` and applied to the **local** stack only. Review round 1 (code-reviewer and security-reviewer-2) found two Blockers and three should-fix items; all are fixed (see Session History). Next: re-review of the round-1 delta, then the release gate: `supabase db push --linked --dry-run` must list only `20261212000006`. No user-visible change until PR2.

## Tasks

### Done
- [x] Plan (`plan.md`)
- [x] Consultant review of the plan (plan §12)

### In Progress
- [ ] PR1 Schema - implemented 2026-12-12; `supabase/migrations/20261212000006_unified_rag_turn_state.sql`, `packages/database/src/database.types.ts`, `tests/rls/unified-rag-turn-state.rls.test.ts`; validation below (`rls` layer). Round 1 fixes in `9e37e21f`. Next: re-review of that delta, then the release gate and the production push before PR2 merges.

### Planned
- [ ] PR2 State + shortcut (fixes "Number 1" after an options list). Depends on PR1 being in production (it calls `persist_unified_turn_v2` and `read_unified_turn_state`; PGRST202 fallback per C4).
- [ ] PR3 Planner, knowledge-answer replay, multi-turn eval, one live run
- [ ] PR4 (deferred) clickable options

### Deferred
- [ ] Drop the old 15-argument `persist_unified_turn` - C4; resume when PR2 has been stable in production.

## Validation

PR1, local Supabase only (`rls` layer; no UI change, so no Playwright run). Latest run: review round 1, 2026-12-12, on `9e37e21f`.

| Command | Result |
|---|---|
| `pnpm db:migrate:local` | `20261212000006` reverted locally (objects dropped, `schema_migrations` row deleted) and re-applied after the round-1 edit |
| `pnpm db:generate` | Not rerun in round 1: no function signature changed. First run: the committed file was last generated in #62, so its diff also brings in earlier drift |
| `pnpm typecheck` | Pass (first run, with the regenerated types) |
| `pnpm exec vitest run --config vitest.rls.config.ts tests/rls/unified-rag-turn-state.rls.test.ts` | 66/66 pass, 0 skipped (41 before round 1) |
| The same, plus `unified-rag-index`, `-index-publish`, `-index-round2`, `-index-source-checks`, `-index-staged` and `unified-rag-route-v2` (`.rls.test.ts`) | 7 files, 203/203 pass, 0 skipped |
| Mutation check: the migration with the round-1 guards reverted, applied locally in place of the real one | 14 of 66 tests fail, one or more per reverted guard (the reverted guards are listed in Session History); the real migration was then re-applied |
| `pnpm test:affected` | 5 files, 51/51 pass |
| `pnpm precheck` | Pass |

The new RLS file covers:
- privileges: anon and authenticated are denied EXECUTE on both RPCs, the validator and the trigger function; the answer table stays unreadable (forced RLS, the service role denied);
- validator: 26 shape cases, and 12 malformed-ref cases (missing `kind`, missing `sourceId`, `{}`, null values, a numeric id; in `options` and in `subject`), the malformed cases also sent through persist. Plus a fixed-message persist refusal and a direct-write CHECK;
- write: an untracked BSB ref in `options` and, separately, in `subject`; an ineligible meeting-note caller (an employee, an inactive admin); an invalid reflection pointer (unknown, another user's); a foreign, other-thread or unknown `origin`; replay with a different or dropped state gives `UTR01`; a stateless v2 write replays through the old function; the old `persist_unified_turn` still works;
- read: answer only for a complete knowledge-only `answer`/`summary`/`compare` turn; NULL for `uses_bsb`, aborted, error, `options`, `fixed`, `combined` and `answer_version = 1` turns; no row when only the turn owner differs, only the thread owner differs, another user's turn, a deleted or closing thread; more than 200 ids refused;
- policy parity: for each restricted field of the select policy (`uses_bsb`, `performance_message_id`, `performance_answer`, `bsb_source_id`), the owner's RLS read equals the RPC before and after demoting a fictional admin, and after restoring the role;
- purge: the state is cleared on revoke, content change, delete, the expiry sweep (masked on read before the sweep), the deleted-thread retention purge, a write purged at persist, and a direct insert of an already-purged row (the trigger's INSERT path).

## Session History
- 2026-12-12: Trigger: in production, "Number 1" after a disambiguation list summarized an unrelated document (the intent model sees earlier questions only; option order and knowledge options aren't stored). Owner asked for multi-turn behaviour that stays faithful to retrieved sources. Plan by the planner agent; PR6 (#95) merged first.
- 2026-12-12: Consultant (Fable) plan review: proceed with changes; 1 Blocker (planner free text as an untracked channel for note titles) and 4 should-fix, all adopted in plan §12 (C1 option b; C5 narrows replay to the planner for v1).
- 2026-12-12: PR1 implemented (implementer, Opus) per plan §5 as amended by C3/C4: validator, column + CHECKs, a `BEFORE INSERT OR UPDATE` clear-on-purge trigger (every purge path writes `purged_at`, so no purge function changed), `persist_unified_turn_v2`, `read_unified_turn_state`, service-role-only grants. Beyond the plan:
  - the read also applies the turn select policy's role clauses (no meeting-note turns for a non-admin);
  - the replay hash omits the state when it is NULL, so retries across the old and new persist match;
  - the validator allows options and a pending action only on `options`/`topic` shapes.

  Case study 01, 02 and adr written. Risks: types regeneration carries earlier drift (typecheck passes); the expiry-sweep test waits about 4.5 s on the wall clock.
- 2026-12-12: PR1 review round 1 (code-reviewer and security-reviewer-2, Codex). Blockers, both fixed in `9e37e21f`:
  - (1) `read_unified_turn_state` mirrored only three of the select policy's four role clauses and missed `performance_message_id`. It now mirrors all six predicates of `unified_ai_turns_select_own` (`20261212000001:35-43`), plus the C4 closing-thread exclusion.
  - (2) Validator refs with a missing key evaluated to NULL and passed. Every check is now `IS NOT TRUE`, with explicit `kind`/`sourceId` presence.

  Should-fix 3–5 (independent write and read guards, trigger INSERT path) and the `02-design.md` purge-wording nit are done. The migration was edited in place (never applied outside local), reverted locally and re-applied.

  Mutation check: a migration copy reverting these guards failed 14 tests: the performance-pointer predicate; ref key presence and the NULL-safe ref check; the trigger's INSERT event; the `subject` half of the BSB-ref rule; the turn-owner and thread-owner predicates (reverted together, each fixture isolates one); `answer_version`.

  Risk: the policy and the RPC must change together; the parity test guards it.
