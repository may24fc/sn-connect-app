# 03 · Code walkthrough

This file follows the feature in PR order. PR1's schema is designed in [02-design.md](02-design.md);
here it gets one excerpt, and the rest of the file is the TypeScript and SQL that use it. Examples
are fictional. Excerpts from PR3's own branch are pinned to its last commit (`8b737479`) where PR4
later changed the code.

| PR | Branch or number | What it adds |
|---|---|---|
| PR1 | #100 (merged) | `turn_state` column, validator, clear-on-purge trigger, `persist_unified_turn_v2`, `read_unified_turn_state` |
| PR2 | #101 (merged) | Writes the state each turn; the bare-pick shortcut that fixes "Number 1" |
| PR3 | `feat/unified-rag-multiturn-pr3-planner` | One fast-model planner call per follow-up; server-executed fixed steps |
| PR4 | `feat/unified-rag-multiturn-pr4-note-replay` | Meeting-note answers replayed to the planner, with re-gating and provenance |

## Reading order

1. `supabase/migrations/20261212000006_unified_rag_turn_state.sql`: the state and its erasure.
2. `apps/web/src/lib/ai/rag/followup.ts`: the bare-pick grammar and the no-list reply (PR2).
3. `apps/web/src/lib/ai/rag/conversation.ts`: loading the state, labelling referents, replay
   candidates and their admission (`replayInScope`, `admitReplay`, `withinRefBudget`).
4. `apps/web/src/lib/ai/rag/planner.ts`: the output schema, the per-turn label enum and the prompt.
5. `apps/web/src/lib/ai/rag/turn.ts`: `planFollowUp`, `admitPlan`, `PlannerText`, the planned steps,
   `fixed()`, `reconcileProvenance` and `runRagTurn`.
6. `apps/web/src/lib/ai/rag/prompt.ts`: `prepareAnswerPrompt` and `renderAnswerPrompt`.
7. `apps/web/src/lib/ai/rag/bsb-live.ts`: `recheckCallerSnapshots`, the last check before the planner.
8. `supabase/migrations/20261213000001` to `…03`: the v2 read and the caller-plus-snapshot statement.

## PR1 · A state that can't hold text, and dies with the answer

The validator admits only enums and lowercase UUIDs (see 02-design.md). Erasure needed no change to
any purge function: every purge path already writes `purged_at`, so one trigger on that column
clears the state for all of them.

Source: supabase/migrations/20261212000006_unified_rag_turn_state.sql:184-194
```sql
BEGIN
  IF NEW.purged_at IS NOT NULL THEN
    NEW.turn_state := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER unified_ai_turn_answers_clear_state_on_purge
  BEFORE INSERT OR UPDATE ON public.unified_ai_turn_answers
  FOR EACH ROW EXECUTE FUNCTION public.unified_ai_turn_answers_clear_state_on_purge();
```

`BEFORE` matters. The table also has a CHECK (`purged_at IS NULL OR turn_state IS NULL`), and a
CHECK violation's error `DETAIL` prints the whole row, answer prose included. Because a BEFORE
trigger runs ahead of constraints, the CHECK is a backstop that never fires in practice.

## PR2 · "Number 1" means the first thing shown

The original bug was a bare pick sent into title resolution. PR2 decides a bare pick on the message
alone, before any model call:

Source: apps/web/src/lib/ai/rag/followup.ts:71-83
```ts
export function matchOptionPick(message: string, list: OptionList | null): OptionPick | null {
  const choice = parseOptionChoice(message);
  if (!choice) return null;
  if (!list) return { type: 'no_list', reason: 'no_list' };
  if (list.turnsAgo !== 0) return { type: 'no_list', reason: 'not_previous' };
  const position = 'last' in choice ? list.options.length : choice.position;
  if (position < 1 || position > list.options.length) {
    return { type: 'no_list', reason: 'out_of_range' };
  }
  const ref = list.options[position - 1];
  if (!ref) return { type: 'no_list', reason: 'unavailable' };
  return { type: 'pick', position, ref, list };
}
```

Three details carry the design:

- **Every miss is a fixed reply** ("I don't have a current list to pick from…"), with no search and
  no provider call. Searching with "1" is how the bug happened (consultant change C2).
- **Positions don't move.** An option the reader can no longer see reads back as an empty slot
  (`!ref` → `unavailable`), so "2" still means the second line the user saw.
- **The request is the list turn's own question**, not "Number 1" (M6). The state's `origin`
  field keeps the user's original words across a clarify → re-list chain.

Review round 1 found that "the previous turn" was the newest turn *the reader could see*. A demoted
admin's RLS hides the meeting-note turn after a list, and "1" then answered an older list. The fix
reads the id of the thread's actual latest turn (service role, id only) and refuses when it is
hidden (`latest_hidden`). The same round pinned picks to the snapshot that was shown: a note edited
and re-approved between the turns is different content, so it gets the not-available reply. Round 2
had one security Blocker: a picked topic-list document's text came from the service-role search
after an id check; it is now re-read through the caller's RLS in one statement.

## PR3 · A planner that only points

On a follow-up that isn't a bare pick, one fast-model call returns a plan: one action, the labels it
refers to, a rewrite and optional subqueries. The server executes the action with the same gates a
first turn uses. There is no loop: one decision, then fixed steps.

### Opaque labels, enforced twice

The model never sees an id. Each referent gets a label (`O1..O8` for options, `S1..S2` for the
subject, `R1..R4` for cited sources) and the JSON schema for *this* turn offers only those labels:

Source: apps/web/src/lib/ai/rag/planner.ts:123-136
```ts
export function plannerJsonSchema(labels: ReadonlyArray<string>): PlannerJsonSchema {
  return {
    name: 'rag_plan',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'refs', 'standaloneQuery', 'subqueries', 'sourceKinds', 'confidence'],
      properties: {
        action: { type: 'string', enum: [...PLANNER_ACTIONS] },
        refs: {
          type: 'array',
          items: { type: 'string', enum: labels.length > 0 ? [...labels] : [NO_LABEL] },
          maxItems: MAX_REFS,
        },
```

Strict JSON mode rejects an empty enum, so with no labels the schema offers the placeholder `none`.
The Zod mirror (`plannerOutputSchema`) then filters `refs` to the offered set again and
de-duplicates them, so a provider that ignores the schema still can't widen it. The label → source
map never leaves the server. Any planner failure (timeout at 3 s, invalid output, provider error)
falls back to the rules path with no second model call; only the caller's abort stops the turn.

### PR3's answer to provenance: structure only

The planner reads titles. A meeting-note title can be revoked tomorrow; if the planner copied it
into its rewrite and the rewrite became a search query or a stored answer, the title would outlive
its own erasure. PR3's rule (consultant change C1, option b) was: once any note title was offered,
keep the plan's *structure* and replace its text with the rules path's query:

Source: apps/web/src/lib/ai/rag/turn.ts:1457-1466 @ 8b737479
```ts
  const sourceKinds: SourceKindFilter = documentsOnly ? 'documents' : plan.sourceKinds;
  if (!notesOffered) return { ...plan, sourceKinds };
  return {
    action: plan.action,
    refs: plan.refs,
    sourceKinds,
    confidence: plan.confidence,
    standaloneQuery: followUpQuery(input),
    subqueries: [],
  };
```

Review round 2 (R3) moved the strip *before* validation (`structureOnlyOutput` in `planner.ts`), so
an oversized rewrite the server would discard anyway can't reject an otherwise valid plan. PR4
replaced this whole mechanism (below); the excerpt is pinned to PR3's last commit for that reason.

### Rewrite grounding against the exact rendered strings

Replay lets the planner resolve "the second point" from the previous answer. The risk is the other
direction: a rewrite that carries a *fact* from the replayed answer into the answer prompt, where
citation validation (which only checks marker numbers) can't catch it. Rule R8: the rewrite reaches
the answer prompt only if every content word is already in the caller's questions or in the
sources of that prompt.

The first version checked the raw titles and bodies. The security reviewer's final pass found the
gap: the prompt renders titles cut to 200 characters and text neutralized, so a word past the cut
could ground a replay-only token that the model never saw in a source. The fix builds the rendered
strings once and checks those:

Source: apps/web/src/lib/ai/rag/turn.ts:2316-2325
```ts
export function rewriteGrounded(prepared: PreparedAnswerPrompt): boolean {
  if (!prepared.rewrite) return true;
  const asked = contentWords([prepared.question, ...prepared.history].join('\n'));
  const available = contentWords(
    prepared.sources.map((source) => `${source.title}\n${source.text}`).join('\n')
  );
  return [...contentWords(prepared.rewrite)].every(
    (word) => asked.has(word) || available.has(word)
  );
}
```

`PreparedAnswerPrompt` comes from `prepareAnswerPrompt`, and `renderAnswerPrompt` only concatenates
its fields. `buildAnswerMessages` is now prepare-then-render for every caller, so the check and the
prompt can't drift apart. An ungrounded rewrite still drives retrieval and sets
`rag.rewrite_ungrounded` (a boolean, no text).

### PR3 review rounds

| Round | Findings | What changed |
|---|---|---|
| r1 | B1–B3, S1–S8 | B1: a planned turn is stamped at the highest knowledge level the planner read, whatever text is used. B2: a re-list re-checks each option right before it is shown. B3/S3: `request` and `topic` left the schema; one `admitPlan` before any decision. S1: compare sides counted after admission. S2: documents-only restricts the turn's scope, not just its chunks. S5: a planner pick keeps the caller's new instruction. S6/S7: live scoring by citations; probes must prove exposure |
| r2 | R1–R8 | R1: re-list reads documents first; the note gate is the last await before rendering. R2: explicit documents-only binds the scope before the planner *and* the rules fallback. R3: strip before validation. R7: documents-only needs exclusive words. R8: rewrite grounding |
| final | R8 Blocker | Grounding reads the rendered strings (above) |

## PR4 · Equal treatment, paid for with provenance

On 2026-12-13 the owner revised the replay rule: "Treat both documents and meeting notes with the
same level of accessibility except when the query is actually restrictive." A follow-up after a
meeting-note answer ("what was the second point?") was the main gap PR3 left. PR4 lets the planner
read an earlier meeting-note answer and use its own text afterwards. Safety moves from *exclusion*
to *re-gating plus provenance*: the planner sees note-derived input only if it is allowed right
now, and any turn that uses the planner's text carries those notes' snapshots, so it is admin-only,
flagged as a meeting-note turn, and redacted when the note is.

### 1. The database still decides who can ever receive note prose

`read_unified_turn_state_v2` is a new function; v1 stays as the rollback path. It returns a note
answer only under the same caller gate `persist_unified_turn_v2` uses, and only when the answer
still has snapshots for the server to re-gate:

Source: supabase/migrations/20261213000001_unified_rag_turn_state_v2.sql:109-118
```sql
       -- Positive list: documents, meeting notes or both; never staff reflections.
       AND t.performance_message_id IS NULL
       AND t.performance_answer IS NULL
       AND t.context_used IN ('knowledge', 'bsb', 'combined')
       -- A meeting-note answer only under the full caller gate, with snapshots to re-gate.
       AND (
         NOT t.uses_bsb
         OR (v_note_caller AND jsonb_array_length(r.bsb_refs) > 0)
       )
      THEN r.answer
```

Performance answers are excluded by a positive list (no reflection pointer, no stored reflection
answer, a known `context_used`) rather than by naming what to exclude. The loader falls back to v1
on PGRST202 only, which keeps deploy order safe; any other error degrades to questions only.

### 2. Text you can only read by stamping

PR3's structure-only rule couldn't survive equal treatment: the point of replaying a note answer is
to use the planner's rewrite. So PR4 moved the control from *what the planner may return* to
*what reading its text costs*. The free text sits behind a private field, and the only accessor
records provenance first:

Source: apps/web/src/lib/ai/rag/turn.ts:1547-1560
```ts
  read(outcome: TurnOutcome): {
    standaloneQuery: string;
    subqueries: ReadonlyArray<string>;
    noteDerived: boolean;
  } {
    outcome.metrics.plannerTextUsed = true;
    stamp(outcome, this.#provenance);
    if (this.#documentInput) outcome.documentInput = true;
    return {
      standaloneQuery: this.#standaloneQuery,
      subqueries: this.#subqueries,
      noteDerived: this.#provenance.length > 0,
    };
  }
```

`admitPlan` splits every plan into a `PlanStructure` (action, refs, kinds, confidence) and a
`PlannerText`. Only `plannedLookup` and `plannedCompare` call `read`; pick, catalog, clarify and
the compare re-list are structure-only by construction because the text never leaves the object.
A future path that wants the text has to call `read`, and calling `read` stamps the turn. "Used the
text without a stamp" is no longer a state the code can reach.

`noteDerived` feeds review fix S1: an embedding of note-derived text is sent once, with no app or
SDK retry, because each retry resends that text to a provider.

### 3. Merge once, keep the older snapshot

The stamp lands in `outcome.provenanceRefs`. `runRagTurn` merges it with the refs the answer used
exactly once, after every path has run and before the state is checked against the refs:

Source: apps/web/src/lib/ai/rag/turn.ts:1742-1753
```ts
export function mergeProvenance(
  used: TurnOutcome['bsbRefs'],
  provenance: TurnOutcome['bsbRefs']
): TurnOutcome['bsbRefs'] {
  const refs = new Map<string, TurnOutcome['bsbRefs'][number]>();
  for (const ref of [...used, ...provenance]) {
    const key = ref.sourceId.toLowerCase();
    const seen = refs.get(key);
    if (!seen || ref.revision < seen.revision) refs.set(key, ref);
  }
  return [...refs.values()];
}
```

Lower revision wins on purpose. If the planner read revision 3 of a note and the answer used
revision 4, storing 4 would hide the dependency on 3. Storing 3 means persist finds that snapshot
is no longer current and writes the redaction marker: the safe failure. Merging in one place also
removed a class of bug where a path overwrote `bsbRefs` and lost the stamp.

### 4. The last await before the planner is the gate

The replay is re-gated (caller RLS for cited documents, the live gate for notes at their stored
snapshot) in parallel with the referents. Review round 1 (B1) found what that left open: those gates
check *notes*, not the *caller*, and they finish before sibling reads do. A demotion during the
remaining awaits would still reach a provider. The fix is one more check placed after every other
await, including the status frame:

Source: apps/web/src/lib/ai/rag/turn.ts:1912-1924
```ts
  yield { type: 'status', phase: 'reading', label: 'Reading the conversation' };
  // PR4 r1 B1: after every read above and the status yield, one check over the exact note
  // snapshots the planner input is about to contain, with the caller's own eligibility. The
  // planner request is built from the survivors and sent with no await in between.
  const checked = await finalPlannerCheck(
    deps,
    input,
    consistent.referents,
    consistent.replay,
    replayGate.live
  );
  addDrops(metrics.referentsDropped, checked.dropped);
  throwIfAborted(input.signal);
```

A `yield` in an async generator is an await in disguise: the consumer decides when the generator
resumes. That is why the check sits *after* the status frame, not before it. Between `checked` and
`runPlanner(...)` there is only synchronous code that builds the input from the survivors.

### 5. One statement, one snapshot

`finalPlannerCheck` calls `recheckCallerSnapshots` in `bsb-live.ts`: Drive first, then one database
function. Round 1's version of that function read the caller into a variable, then checked the notes
in a second statement. Round 2 (X1) caught the race: under READ COMMITTED every statement takes its
own snapshot, so a demotion committed between the two statements was invisible. The replacement
(`20261213000003`, append-only) judges the caller inside the same statement as every snapshot:

Source: supabase/migrations/20261213000003_bsb_caller_snapshots_single_statement.sql:57-70
```sql
  CROSS JOIN LATERAL (
    SELECT
      EXISTS (
        SELECT 1 FROM public.users u
         WHERE u.id = p_user_id
           AND u.role::text IN ('admin', 'super_admin')
           AND u.status::text = 'active'
           AND u.deleted_at IS NULL
      )
      AND EXISTS (
        SELECT 1 FROM auth.users au
         WHERE au.id = p_user_id AND au.email IS NOT NULL AND au.email_confirmed_at IS NOT NULL
      ) AS ok
  ) AS c;
```

The role test is inlined rather than calling `user_has_any_role`: that helper is plpgsql and
volatile, and a volatile function called from a statement reads with a snapshot of its own, which
would reopen the same gap one level down. Each note's verdict is `c.ok AND` the eligibility rule at
exactly that revision and version (lines 39–49 of the same file).

### 6. Two snapshots of one note

A note can appear twice in one turn: as an offered title gated at revision 4 and in a replayed answer
recorded at revision 3. Review round 1 (B3) made that a conflict at three points:

- **Before planning,** `withoutConflicts` leaves out every title and replay naming that note.
- **After planning,** if the answer would use a note at a snapshot the planner didn't read, the
  answer is withheld before any provider call: no stream, no map pass, no citation, a fixed state.
- **As a backstop,** `reconcileProvenance` in `runRagTurn` repeats the check.

Round 2 (X2) found the gap in that list: server-rendered replies (catalog, topic view, summary
options, re-lists) don't go through the answer path. They all do go through one function, so the
check moved there:

Source: apps/web/src/lib/ai/rag/turn.ts:429-435
```ts
function fixed(outcome: TurnOutcome, text: string): Generator<StreamEvent, TurnOutcome> {
  if (provenanceConflict(outcome.provenanceRefs, outcome.bsbRefs)) {
    outcome.metrics.provenanceConflict = true;
    return emitFixed({ ...outcome, turnState: FIXED_TURN_STATE }, WITHHELD_REPLY);
  }
  return emitFixed(outcome, text);
}
```

In every case the refs keep the older snapshot, so persist reaches its redaction branch instead of
raising on a citation that doesn't match its ref. A note edited mid-turn costs that one answer.

### 7. Only the caller's words restrict

The owner's exception, "except when the query is actually restrictive", is about what the *caller*
said. A planner that guesses "documents only" is not a restriction; its plan is stamped like any
other. PR3 had `asksForDocumentsOnly`; PR4 adds its mirror:

Source: apps/web/src/lib/ai/rag/turn.ts:1686-1695
```ts
export function asksForNotesOnly(question: string): boolean {
  const negated = question.match(NEGATED_DOCUMENTS) !== null;
  // PR4 r2 X4: a bare exclusion of documents ("only the meeting notes, not the documents") is
  // part of a restriction, not a document-kind word, so it never vetoes one. It restricts nothing
  // on its own: the result still needs an exclusive notes clause or a negation aimed at documents
  // ("not the documents, what did we agree?" stays unrestricted).
  const rest = question.replace(NEGATED_DOCUMENTS, ' ').replace(EXCLUDED_DOCUMENTS, ' ');
  if (DOCUMENT_KIND.test(rest)) return false;
  return negated || EXCLUSIVE_NOTES.test(rest);
}
```

The wording rules came from reviews. Round 1 (S2): the verb "note", bare "notes" or "minutes", and a
hypothetical "no documents" are ordinary words, so notes-only needs a meeting-note source noun or a
negation aimed at the document source. Round 2 (X4): "only the meeting notes, not the documents"
was vetoed because "documents" counted as a document word; a bare exclusion is now stripped first.

An explicit restriction is applied to the *scope* before either path runs (`restrictedDeps`):
documents-only drops meeting-note scope, notes-only sets the document access levels to none. So a
planner timeout that falls back to the rules path is still restricted.

### 8. Greetings don't pay for the planner

Round 2 (X3): after a note answer, "thanks" went to the planner with the note replay, and B2's rule
(any executed plan after a note replay is stamped) made the thank-you an admin-only, redactable
meeting-note turn. A confident rules greeting is now decided before the planner:

Source: apps/web/src/lib/ai/rag/turn.ts:2851-2861
```ts
  const greeting = classifyByRules({ question: input.question, history: [] });
  if (greeting.intent === 'chitchat' && greeting.confident) {
    const outcome = emptyOutcome({
      intent: 'chitchat',
      standaloneQuery: input.question,
      subqueries: [],
      source: 'rules',
    });
    if (input.history.length > 0) outcome.metrics.planSource = 'shortcut';
    return yield* fixed(outcome, CHITCHAT_REPLY);
  }
```

### PR4 review rounds

| Round | Findings | What changed |
|---|---|---|
| Initial revert check | 2 unguarded lines | R8 grounding after a note title with no replay; the notes-only offer filter. Tests added |
| r1 | B1–B3, S1–S5 | B1: final caller + snapshot check as the last await. B2: any executed plan after a note replay stores every replayed note, even if no text is read; a `performance` plan after one isn't delegated. B3: conflicting snapshots excluded, withheld, reconciled. S1: one embedding attempt for note-derived text. S2: notes-only wording. S3: document input recorded in `context_used`. S4: the 2-answer cap applies after every check, over at most 4 candidates. S5: eval scores provenance in every run |
| r2 | X1–X5 | X1: one SQL statement for caller and snapshots. X2: the conflict check in `fixed()`. X3: greetings before the planner. X4: a bare document exclusion never vetoes notes-only. X5: the second-point case must state the fact; every admitted replay snapshot must be stored |

## How each round was checked: the revert check

Every round ended the same way. Each guard a fix added was reverted on its own, the tests were run,
and the revert had to fail at least one of them. A guard no test noticed was either given a test or
removed. Some examples of what that found:

- **PR4 initial:** grounding after a note title (with no replay) and the notes-only offer filter were
  unobserved; both got tests.
- **PR4 r1:** live provenance scoring, a snapshot match on only one field, and the note-eligibility
  call were unobserved. The last one is instructive: the only test revoked the note, and a revoke
  also bumps the revision, so the snapshot match failed first and the eligibility call was never
  the deciding check. A note that expires at its *current* snapshot now tests it alone.
- **PR4 r2:** the topic view's withheld state, and a stamp that omitted a replayed snapshot, were
  unobserved and got tests. The third, a condition that stripped a bare exclusion "only beside a
  notes-only clause", could never change the result: a bare exclusion restricts nothing alone. It
  was simplified away (`cb2dbe2d`) rather than given a test that couldn't fail.

Counts per round are in [05-testing.md](05-testing.md).
