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

---

## Lessons from the live runs

Four approved multi-turn runs (see [06-results.md](06-results.md#the-four-multi-turn-live-runs))
and six review rounds in between taught six lessons. They are lessons, not catalog patterns yet;
where one builds on a catalog page it links it (catalog: [pattern catalog](../patterns/README.md)).
The fixtures and examples are fictional.

### 1. Live debug text beat blind triage

- **What happened:** run 2's report held ids and labels only. Two of its three failures were
  triaged by guesswork ("plausible: a curly apostrophe, a passive form, plurals, clitics…"). The
  guesses led to wider matchers and more normalization, and both failures came back in run 3.
- **What fixed it:** `--debug-text` (opt-in, refused in CI, written only under gitignored
  `scratch/`, fictional fixtures) wrote each step's reply, rewrite and R8's ungrounded words. One
  read showed the real causes: "booking" against a body's "book", and an honest decline in wording
  the template didn't know.
- **Takeaway:** when a nondeterministic model fails a check, read what it produced before changing a
  rule. Keep production observability metadata-only, and make text capture an explicit, local,
  opt-in tool.

### 2. Fail-closed simple rules beat regex arms races

- **What happened:** the attendance decline matcher was widened for honest declines, then tightened
  against claims hidden in the same clause ("it's unclear why Alex Rivera attended"). The catalog
  wording rules grew refusal windows and residue logic. Each review round found a new edge.
- **What fixed it:** owner decision (review r4, r5): replace each matcher with a simple rule whose
  wrong guesses cost only quality. Examples:
  - the attendance check accepts only anchored templates;
  - any negator in a message means "answer, don't list";
  - plural folding was removed from R8.
- **Takeaway:** if a rule has to read meaning from free text, make it strict and accept the false
  negatives. A regex that tries to be fair to every phrasing can't also be safe. See the catalog's
  [fail-closed defaults](../patterns/fail-closed-defaults.md).

### 3. Guard at the sink

- **What happened:** the inventory leak in run 2 came through the planner, but the intent model and
  the rules could route a turn to the same catalog renderer. Guarding only the planner path would
  have left two doors open.
- **What fixed it:** `catalogRendering` decides what renders inside `catalogTurn`, whoever routed
  the turn there. Two more checks work the same way:
  - R8 checks the rendered answer prompt, not the planner's flag;
  - the documents-only invariant reads the admitted scope and each search's actual scope, not the
    planner's raw output.
- **Takeaway:** put the check where the risky effect happens, and it covers every path to it,
  including paths added later. This is the same idea as the
  [use-time gate as the last await](../patterns/use-time-gate-last-await.md).

### 4. Allowlist over blocklist

- **What happened:** catalog wording started as a blocklist of refusals around a broad "is this a
  list request?" match. "Don't summarize everything you know, just tell me the mileage rate" still
  forced the full inventory.
- **What fixed it:** the full inventory renders only when the whole trimmed message matches a short
  anchored allowlist (`isBareCollectionRequest`), with no negators. Three other closed lists work
  the same way:
  - the negators are one closed list (`negation.ts`), shared by the engine, the rules and the
    harness;
  - live eval overrides may drop only `LIVE_DROPPABLE` fields;
  - the failure classes treat anything not marked QUALITY as SAFETY.
- **Takeaway:** a closed list fails closed when the world changes; a blocklist fails open. Accept the
  cost: "What documents do you have?" had to be added to the allowlist explicitly.

### 5. Safety absolute, quality thresholded with human review

- **What happened:** after run 3, every remaining failure was a wording or referent check on
  faithful output. A gate of "every step passes" would have kept widening matchers (lesson 2)
  forever.
- **What fixed it:** two bars.
  - SAFETY must be empty on every step: sinks, forbidden sources, scope, provenance, the R8
    invariants and citation validity.
  - QUALITY must reach 0.9 of the quality-checked steps, and each miss is listed with its debug
    entry for a human to read.
  - The final run: safety 0, quality 85/86. The miss was an honest decline, confirmed by reading it.
- **Takeaway:** don't let one threshold cover both. Leaks are binary; phrasing isn't. A regex can't
  judge faithfulness. A human can, for one run; an LLM judge is the production-grade follow-up.

### 6. Classify failures at the call site

- **What happened:** the first live bar classified failure labels through two tables
  (`SAFETY_LABELS`, `QUALITY_LABELS`) plus a census test. Review r6 asked for the class to be
  structural, because tables kept apart from the checks can drift from the labels they emit.
- **What fixed it:** every check records `{ class, text }` through one `fail()` helper at the line
  that detects it. A bare string is a type error, and a label with no QUALITY class is SAFETY.
  Directional checks pick their class where the direction is known: a good rewrite dropped is
  QUALITY, and a bad rewrite kept is SAFETY.
- **Takeaway:** the code that detects a failure knows best what kind it is. Tables kept elsewhere
  rot, and making the class a required argument removes the drift. Each class was revert-checked
  (see [red-green security tests](../patterns/red-green-security-tests.md)).
