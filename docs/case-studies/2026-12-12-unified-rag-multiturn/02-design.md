# 02 · Design: remember references, never text

Plan: `docs/features/unified-rag-multiturn/plan.md`. The consultant review (plan §12) overrides the earlier sections where they differ. This file covers the whole feature and goes deeper on PR1, the schema.

## The shape of the fix

Each turn stores a small **turn state**: what the turn listed, what it summarized or compared, and what picking an option would do. The state holds **references only**: source ids and enums, no titles and no prose. The next turn rebuilds everything it needs from those references, re-gating each one at use time, exactly as if the user had named the source.

```mermaid
flowchart LR
  subgraph T1["Turn 1 (options)"]
    A1[retrieve + gate] --> B1[render numbered options]
    B1 --> P1["persist_unified_turn_v2<br/>answer + bsb refs + turn_state<br/>{shape: options, options: [ids…]}"]
  end
  P1 --> S[("unified_ai_turn_answers<br/>turn_state jsonb<br/>(ids and enums only)")]
  subgraph PURGE["Erasure (any time)"]
    R[revoke / edit / delete / expiry sweep / thread retention] --> U["UPDATE … SET purged_at"]
    U --> TR["BEFORE trigger:<br/>turn_state := NULL"]
  end
  TR --> S
  S --> RD["read_unified_turn_state<br/>(user's live threads, redaction masked)"]
  subgraph T2["Turn 2 ('Number 1')"]
    RD --> G["re-gate the chosen ref<br/>(RLS / full meeting-note gate)"]
    G --> X[summarize the source<br/>request = turn 1's own question]
  end
```

## Alternatives considered

### A. Parse the rendered options text

Read the previous answer, find "1. Alex Rivera — 12 Example St listing — Transcript", and map that title back to a source.

- It puts meeting-note-derived prose back into the context path, which D16 forbids in spirit: the title came from a note that may since have been revoked.
- Mapping titles to ids is ambiguous. The two Alex Rivera transcripts have near-identical titles, and a title shown in turn 1 came from a gated snapshot that may have changed since.
- Knowledge options would need a second title search, whose results depend on the reader's current access.
- It couples the conversation logic to Markdown escaping (`escapeInlineMarkdown`).

### B. Stored, text-free turn state (chosen)

Store `{kind, sourceId}` refs in display order, plus enums for the shape and the pending action. Picking "1" resolves to an exact id at the snapshot that was shown.

- No text to leak. A purge doesn't delete the row the state lives in: it keeps the row as a redaction marker and clears the prose and citations, and this design adds the turn state to what it clears.
- One migration. Running code is untouched because every function has a new name.

### C. An agent tool loop

Give the model tools (`search`, `summarize`, `list_options`) and let it loop until it decides it's done.

- Every tool result goes back into the model, so meeting-note text and titles flow through an unbounded, model-steered loop. Bounding provenance (plan §12 C1) becomes very hard.
- Latency and cost are open-ended. The existing per-turn gates (meeting-note rate limit, final snapshot re-check) assume one retrieval plan per turn.
- The owner chose "planner + fixed steps": one structured decision per turn, executed by the server with today's gates.

### Comparison

| | A. Parse text | B. Stored state | C. Agent loop |
|---|---|---|---|
| Exact source for "Number 1" | No (title match, ambiguous) | Yes (id in display order) | Usually; model-dependent |
| Meeting-note prose in context | Yes | Never | Yes, through tool results |
| Erasure coverage | Needs new purge logic | Existing purges + one trigger | Needs per-loop bookkeeping |
| Knowledge options | Second search, access-dependent | Stored like any ref | Re-searched |
| Schema change | None | One additive migration | None or more |
| Latency | Low | Low (one RPC) | Unbounded loop |
| Testability | Fragile (Markdown) | Deterministic | Hard to mock in CI |

## PR1: the schema

One append-only migration, `20261212000006_unified_rag_turn_state.sql`. All new names, so the deployed route keeps calling the old functions until PR2 ships.

### The state

Illustrative (not from the repo):

```json
{
  "v": 1,
  "shape": "options",
  "pending": "summarize",
  "options": [{ "kind": "bsb", "sourceId": "…uuid…" }, { "kind": "knowledge", "sourceId": "…uuid…" }],
  "subject": [],
  "origin": "…turn uuid…"
}
```

- `shape`: `options | topic | answer | summary | compare | fixed`.
- `pending`: what picking an option does (`summarize | lookup`), only on list shapes.
- `options` ≤ 8 in display order; `subject` ≤ 4 (the summarized target or the compared sides).
- `origin`: the turn whose question is the pending request, so a clarify → re-list chain keeps the user's original words (C3).

**`unified_rag_turn_state_is_valid(jsonb)`**: IMMUTABLE, `search_path = pg_catalog`, the same style as the citation validator. Keys are whitelisted at both levels. Every string is an enum or a lowercase UUID, so the column cannot hold free text. The consultant review removed the BSB `version`/`revision` from refs. The snapshot is rebuilt on read from `unified_ai_turn_answer_bsb_sources`, so the state has nothing a timestamp-shaped string could smuggle.

### Clear on purge

Every purge path writes `purged_at` on the answer row:

- the note update and delete triggers, and every sweep version, through `unified_rag_purge_answers_for_source`;
- the retention purge `purge_deleted_thread_answers` (and its `_v2` wrapper);
- a persist that finds the note already ineligible and inserts the redaction marker.

So one `BEFORE INSERT OR UPDATE` trigger, `turn_state := NULL when purged_at IS NOT NULL`, covers all of them without touching any purge function. A CHECK (`purged_at IS NULL OR turn_state IS NULL`) backs it up. Because BEFORE triggers run ahead of constraints, the CHECK never fires in practice. That matters: a CHECK violation's `DETAIL` echoes the whole row, answer prose included, into error responses and logs.

### `persist_unified_turn_v2`

This is the current `persist_unified_turn` plus `p_turn_state`:

- **Validated first**, with fixed messages (no row echo).
- **BSB refs ⊆ `p_bsb_refs`.** Every meeting note named in the state must be among the notes recorded for the answer. The note purges join on that refs table, so anything the state points at is covered by revoke, change, delete and expiry erasure. PR2 filters the state against the refs before calling, so a mismatch is a bug, not a lost answer (C3).
- **Origin** must be a turn in the same thread, owned by the same user.
- **Payload hash.** The state joins the replay hash, so a retry with a different state raises the existing `UTR01`. When no state is passed, the hashed object is exactly the old function's, so a retry through either function is recognised. That keeps PR2's PGRST202 fallback (C4) idempotent.
- **Stored only with the answer.** A purged write keeps no state.

### `read_unified_turn_state(p_user_id, p_turn_ids)`

This is a service-role read built on `read_unified_turn_answers`' redaction:

- It has authorization parity with the turn select policy (`unified_ai_turns_select_own`, latest in `20261212000001`): the policy is an upper bound on what it returns, and every predicate is mirrored: own turn; own, not-deleted thread; and the four role clauses (`performance_answer`, `bsb_source_id`, `uses_bsb`, `performance_message_id`, each visible only to a current admin). It adds two restrictions of its own: no closing thread (C4), and the turn must have a stored answer row, so a legacy turn without one is not returned. An RLS test compares the policy read with the RPC for each restricted field, before and after a demotion.
- A redacted turn returns `turn_state = NULL`.
- `answer` is returned only when the turn is not redacted, `status = 'complete'`, `answer_version = 2`, `NOT uses_bsb`, `context_used = 'knowledge'`, and the stored shape is `answer`, `summary` or `compare` (C4). The database, not the TypeScript, enforces "meeting-note answers are never replayed". Answers written before the state existed have no shape, so they are never replayed either.

### Privileges

The validator and the trigger function get the existing REVOKE pattern (`PUBLIC, anon, authenticated`). The two RPCs are EXECUTE for `service_role` only. The answer tables keep forced RLS with no grants to any role.

## Later PRs (summary)

- **PR2, state + shortcut:** write the state from each turn and load it with `read_unified_turn_state`. A bare pick ("1", "number 2", "the last one") right after a list resolves deterministically, with no model call. The summarize request is the options turn's stored question, not "Number 1". A bare pick with no live list gets a fixed reply (C2).
- **PR3, planner:** one structured fast-model call per follow-up. It chooses an action and labels (`O1…`, `S1…`, `R1…`) from an enum the server offers. Provenance rules (C1): after a meeting-note title is shown to the planner, only its structural output is used. Knowledge-only answers are replayed to the planner only (C5).

## Risks

| Risk | Mitigation |
|---|---|
| The state becomes a text channel | Validator admits only enums and lowercase UUIDs, and every check is NULL-safe (`IS NOT TRUE`), so a missing key fails; CHECK on the column; RLS tests try names, extra keys, missing keys, nulls and text values |
| A purge path misses the state | One BEFORE trigger on the only column every purge writes; RLS tests cover revoke, change, delete, expiry sweep and retention |
| State points at a note the purges can't see | Persist requires every BSB ref in the state to be in `p_bsb_refs` |
| Meeting-note prose replayed later | `read_unified_turn_state` returns answer text only for knowledge-only, complete, v2, answer-like turns |
| Another user's turn read via a guessed id | The read mirrors every predicate of the turn select policy (owner, thread, four role clauses), tested against the policy itself |
| Code deploys before the migration | New function names; the release gate pushes PR1 before PR2 deploys; PR2 falls back on PGRST202 |
| A constraint error echoes prose into logs | Fixed-message validation before any write; the trigger prevents the purge CHECK from firing |
