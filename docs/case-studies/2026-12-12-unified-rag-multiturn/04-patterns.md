# 04 · Patterns

Each pattern has two parts. **In general** links to the shared
[pattern catalog](../patterns/README.md), which explains each pattern once for every study.
**In this feature** ties it to this feature's code. Pattern 6 is new to the catalog with this study;
pattern 7 is specific to this feature and has no catalog page.

---

### 1. Fail-closed defaults

#### In general

See the catalog: [Fail-closed defaults](../patterns/fail-closed-defaults.md).

#### In this feature

- **Where:** `matchOptionPick` in `followup.ts`; the planner fallback in `planner.ts`;
  `finalPlannerCheck` in `turn.ts`; the state loader in `conversation.ts`.
- **Why it fits:** every uncertain case resolves to the narrower outcome. A bare pick with no live
  list, an out-of-range index or an unavailable entry gets a fixed reply with no provider call. A
  planner timeout or invalid output takes the rules path, never a second model call. No caller id,
  or a failed caller-plus-snapshot statement, leaves *every* note out of the planner input. A state
  read error other than PGRST202 degrades to questions only. A note seen at two snapshots means the
  answer is withheld.
- **What fails without it:** the original bug is the open version of the first case: with nothing
  to resolve "Number 1" against, the message went into title resolution and matched something.

---

### 2. Access-scoped retrieval and grounded citations in RAG

#### In general

See the catalog: [Access-scoped retrieval and grounded citations in RAG](../patterns/access-scoped-rag-retrieval.md).

#### In this feature

- **Where:** `regateReferents` and `admitReplay` in `conversation.ts`; `restrictedDeps` and
  `rewriteGrounded` in `turn.ts`.
- **Why it fits:** a reference stored in turn 1 is only a pointer. Before the planner sees a title
  and again when a step executes, each referent is re-gated: documents through the caller's RLS,
  notes through the full live gate at the exact snapshot. An explicit restriction in the caller's
  words is applied to the *scope*, so it holds on the planner path and the rules fallback alike.
  Grounding extends "answers come from this turn's sources" to the planner's rewrite: it may select
  among words already in the prompt, never add one.
- **What fails without it:** a note revoked between turns would reach a provider through its title
  or a replayed answer, and a replayed fact could appear in an answer with a valid-looking citation.

---

### 3. Structured output from a model, treated as untrusted

#### In general

See the catalog: [Structured output from a model, treated as untrusted](../patterns/untrusted-structured-llm-output.md).

#### In this feature

- **Where:** `plannerJsonSchema` and `plannerOutputSchema` in `planner.ts`; `admitPlan` in `turn.ts`.
- **Why it fits:** the planner's JSON schema is built per turn, with `refs` an enum of exactly the
  labels offered. Zod filters the labels again, de-duplicates them, and discards `request` and
  `topic` if a provider sends them anyway. The plan can only *point*: ids never enter the prompt, and
  the server maps labels back to sources. Compare sides are counted after admission (PR3 r1 S1), so
  discarded subqueries or duplicate labels can't make a one-sided compare look two-sided.
- **What fails without it:** a model that invents `O9` or an id would name a source nobody gated.

---

### 4. Defense in depth: enforce access in the database and the app

#### In general

See the catalog: [Defense in depth: enforce access in the database and the app](../patterns/defense-in-depth-authorization.md).

#### In this feature

- **Where:** `read_unified_turn_state` (`20261212000006`) and `read_unified_turn_state_v2`
  (`20261213000001`); `replayInScope` and `admitReplay` in `conversation.ts`.
- **Why it fits:** the database decides which earlier answers can *ever* be returned as text: in v1
  only knowledge-only answers; in v2 note answers too, but only under the full meeting-note caller
  gate and only with snapshots to re-gate. The TypeScript then re-checks scope, readability and
  the live gate before replay. Either layer alone would be one bug away from replaying note prose.
- **What fails without it:** a TypeScript bug in candidate selection would load a note answer for an
  employee; with the SQL predicate, the text never arrives.

---

### 5. Service role only behind explicit authorization

#### In general

See the catalog: [Service role only behind explicit authorization](../patterns/service-role-behind-explicit-authorization.md).

#### In this feature

- **Where:** both state reads and `bsb_caller_snapshots_eligible`.
- **Why it fits:** these run as the service role because the answer tables have forced RLS with no
  grants. So each takes an explicit, verified user id and mirrors the turn select policy predicate
  for predicate. PR1 review round 1 found the first version mirrored three of the policy's four role
  clauses; an RLS test now compares the owner's RLS read with the RPC for each restricted field,
  before and after a demotion.
- **What fails without it:** a guessed turn id would return another user's state.

---

### 6. Use-time gate as the last await (new)

#### In general

See the catalog: [Use-time gate as the last await before use](../patterns/use-time-gate-last-await.md).

#### In this feature

- **Where:** `finalPlannerCheck` in `turn.ts` (PR4 r1 B1), the re-list order in PR3 r2 R1, and
  `bsb_caller_snapshots_eligible` in `20261213000003` (PR4 r2 X1).
- **Why it fits:** the planner input is assembled from several parallel reads and a status `yield`.
  Every earlier gate's verdict can go stale before the provider call. The fix places one check,
  over the *exact* snapshots about to be sent and the caller's own eligibility, after the last
  await, and builds the request from its survivors synchronously. Inside the database the same idea
  applies at statement level: one statement, one snapshot.
- **What fails without it:** a demotion or note edit committed during a sibling read (or between
  two SQL statements) reaches a provider. The lock-ordered RLS race test reproduces the SQL case.

---

### 7. Provenance stamped on read (feature-specific)

#### In general

No catalog page yet. The idea is taint tracking through an accessor: data derived from sensitive
input sits behind a single read method, and reading it records the dependency on the caller's
result. Code that never calls the method can't be tainted; code that does can't forget to record it.
If a second feature uses it, it belongs in the catalog.

#### In this feature

- **Where:** `PlannerText` in `turn.ts`; `mergeProvenance` and `reconcileProvenance`.
- **Why it fits:** after equal treatment, the planner's rewrite can carry words from a meeting
  note. Rather than review every path that might use the rewrite, the text lives behind private
  fields and `read(outcome)` stamps the turn with every note the planner saw. The stamps merge into
  the stored refs once, lower revision winning, so erasure of any of those notes redacts the turn.
- **What fails without it:** a new planned step that read the rewrite directly would store a
  note-derived answer as a document answer, and a later revoke would leave it standing.

---

### 8. Counts-only logging and trace hygiene

#### In general

See the catalog: [Counts-only logging and trace hygiene](../patterns/counts-only-logging-and-trace-hygiene.md).

#### In this feature

- **Where:** span attributes and audit fields added in PR3 and PR4 (`rag.plan_source`,
  `rag.plan_fallback`, `rag.rewrite_ungrounded`, `rag.replayed_note_answers`,
  `rag.planner_text_used`, `rag.provenance_notes`, `rag.provenance_conflict`; audit
  `planner_gate_drops`, `replay_gate_failures`).
- **Why it fits:** each is an enum, a count or a boolean. A note title in a span would outlive the
  note's erasure exactly as a title in a stored answer would.

---

### 9. Red-green security tests

#### In general

See the catalog: [Red-green security tests](../patterns/red-green-security-tests.md).

#### In this feature

- **Where:** every review round (see [05-testing.md](05-testing.md)).
- **How it was checked:** each guard was reverted alone and had to fail at least one test. Across
  PR3 and PR4 the counts were 12, 16 and 8 mutations for PR3's initial pass and two rounds; 24 TS
  plus 7 SQL, then 26 TS plus 7 SQL plus 4 route, then 9 SQL plus 10 TS and eval for PR4. Three of
  those passes found guards no test noticed; one guard was removed instead of tested, because no test
  could ever observe it.

---

### 10. Security review as a separate agent lane

#### In general

See the catalog: [Security review as a separate agent lane](../patterns/independent-security-review.md).

#### In this feature

- **Where:** every PR had a code reviewer and an independent security reviewer.
- **What it caught:** PR1's NULL-unsafe validator and incomplete policy mirror; PR2's picked
  document text read through the service role; PR3's grounding against raw instead of rendered
  strings; PR4's two-statement caller check under READ COMMITTED. None of these showed up in the
  implementer's own tests, which all passed before each round.

---

### 11. Split PRs by risk class

#### In general

See the catalog: [Split PRs by risk class](../patterns/split-prs-by-risk-class.md).

#### In this feature

- **Where:** PR1 is schema only, with new function names so deployed code keeps calling the old
  ones. PR2 is a deterministic shortcut with no model. PR3 adds the model. PR4 changes one owner
  decision (note replay) with its own migrations.
- **Why it fits:** the original bug was fixed in PR2 and could merge without waiting for the planner.
  The highest-risk change, note prose reaching a model again, was reviewed in isolation.
