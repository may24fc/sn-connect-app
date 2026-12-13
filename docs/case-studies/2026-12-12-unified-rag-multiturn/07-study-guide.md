# 07 · Study guide

This guide covers PR1 to PR4. Each exercise names the file to read first and uses synthetic
material, so you can do it in a scratch project.

## Takeaways

1. **Remember references, not text.** The turn state holds ids and enums only. Everything the next
   turn needs is rebuilt from those ids and re-gated, as if the user had named the source. A memory
   that can't hold text can't leak erased text.
2. **A clarifying question needs a way to understand its answer.** The original bug wasn't in the
   first turn; it was that "Number 1" had nothing to resolve against. Store what you showed, in the
   order you showed it, and keep positions stable when an entry disappears.
3. **Let the model point; let the server act.** The planner chooses one action and some labels from
   an enum built for this turn. It never sees an id, never runs a tool, and never loops. Every source
   is retrieved and gated by the same code a first turn uses.
4. **Where text came from is part of the text.** A rewrite written after reading a meeting-note title
   inherits that title's sensitivity. PR3 dropped such text; PR4 keeps it and pays for it by stamping
   the turn with every note the planner saw.
5. **Make the safe path the only path.** `PlannerText.read()` is the one way to the planner's text,
   and calling it records provenance. Reviewing every caller is replaced by reviewing one class.
6. **Check what you send, as it will be sent.** Grounding checked raw strings while the prompt
   rendered cut, neutralized ones. A check and its subject must read the same bytes; build them once.
7. **A gate's verdict expires at the next await.** Put the final check after the last suspension
   point (a `yield` counts), over exactly the items you'll use, and start the use synchronously.
8. **In SQL, one statement is one snapshot.** Under READ COMMITTED, two statements can see two
   different worlds. Judge the caller and the data together, and don't call a volatile helper.
9. **When in doubt, keep the older dependency.** Two snapshots of one note can't both be stored.
   Keeping the lower revision makes the turn redact when either moves; keeping the newer would hide
   a dependency.
10. **Only the user's words restrict.** A model's guess that the user wants documents only isn't a
    restriction. Explicit wording binds the scope before either execution path; everything else is
    treated equally and stamped.
11. **A test you haven't seen fail proves nothing.** Every guard was reverted alone. Three passes
    found guards no test noticed, and one guard was deleted because no test could ever notice it.

## Glossary

| Term | Meaning |
| --- | --- |
| Turn state | Per-turn JSON of ids and enums: what was listed, summarized or compared, and what a pick would do |
| Shape | The kind of turn the state describes: `options`, `topic`, `answer`, `summary`, `compare`, `fixed` |
| Origin | The turn whose question is the pending request, so a clarify chain keeps the user's words |
| Bare pick | A message that is only a choice: "1", "number 2", "the last one" |
| No-list reply | The fixed reply to a bare pick with nothing live to pick from |
| Referent | Something an earlier turn showed or cited that a follow-up may refer to |
| Label | An opaque per-turn name for a referent (`O1`, `S1`, `R1`); the server keeps the map to ids |
| Planner | One fast-model call per follow-up that returns an action, labels, a rewrite and source kinds |
| Fixed steps | The server-side execution of a plan with the existing gates; the opposite of an agent loop |
| Replay | Showing an earlier answer (capped, neutralized, data-framed) to the planner only |
| Re-gate | Checking a stored reference again at use time: RLS for documents, the live gate for notes |
| Snapshot | A note at one `content_revision` and one `source_modified_at` |
| Provenance | The note snapshots the planner read; stored as refs on any turn that used its text |
| Stamp | Recording provenance on a turn, which makes it admin-only and redacted with those notes |
| Structure only | PR3's rule: after a note title, use the plan's action and labels but not its text |
| Grounding (R8) | The rewrite reaches the answer prompt only if each content word is in the questions or sources |
| Explicit restriction | Documents-only or notes-only in the caller's own words; binds the turn's scope |
| D16 | The parent feature's rule that erased meeting-note prose never reappears through a prompt |
| READ COMMITTED | Postgres's default isolation: each statement sees what was committed before it started |
| Revert check | Reverting one guard and requiring at least one test to fail |

## Practice exercises

### 1. A text-free state validator

Read the validator in `supabase/migrations/20261212000006_unified_rag_turn_state.sql`. Write a
TypeScript function that accepts `{ shape, options: [{ kind, sourceId }] }` and rejects any extra
key, any string that isn't an enum value or a lowercase UUID, and more than 8 options. Test it with
`{}` as an option and with a title smuggled into `kind`.

*Hint:* check key presence explicitly. In SQL, PR1's first version wrote `IF NOT (a AND b)`; a
missing key made the condition NULL, and `IF NULL` doesn't fire.

Illustrative (not from the repo):
```ts
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KINDS = new Set(['knowledge', 'bsb']);

export function isValidRef(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('sourceId')) return false;
  const { kind, sourceId } = value as Record<string, unknown>;
  return typeof kind === 'string' && KINDS.has(kind) && typeof sourceId === 'string' && UUID.test(sourceId);
}
```

### 2. Stable positions

Read `apps/web/src/lib/ai/rag/followup.ts`. Write `pick(message, list)` where `list` may contain
`null` for an entry the reader can no longer see. "2" must return the second entry shown or a
"not available" result, never the third entry. Test a list of three where the first is `null`.

*Hint:* filter nothing before indexing; decide availability after you index.

### 3. A per-turn enum

Read `plannerJsonSchema` and `plannerOutputSchema` in `apps/web/src/lib/ai/rag/planner.ts`. Build a
JSON schema whose `refs` items are an enum of the labels you offer this turn, and a Zod schema that
re-filters them. Then answer: why is the Zod filter still needed when the provider enforces the
schema, and what do you put in the enum when there are no labels?

### 4. Text behind an accessor

Read `PlannerText` in `apps/web/src/lib/ai/rag/turn.ts`. In a scratch file, write a class that
holds a string derived from sensitive input and exposes it only through `read(record)`, which
pushes the input's ids onto `record.provenance` before returning the string. Show that a function
taking only the class's structure type can't reach the string.

Illustrative (not from the repo):
```ts
export class Tainted {
  readonly #text: string;
  readonly #sources: ReadonlyArray<string>;
  constructor(text: string, sources: ReadonlyArray<string>) {
    this.#text = text;
    this.#sources = [...sources];
  }
  read(record: { provenance: Array<string> }): string {
    record.provenance.push(...this.#sources);
    return this.#text;
  }
}
```

Then answer: what would you lose if `read` returned the text first and recorded provenance in a
`finally` block?

### 5. Lower revision wins

Read `mergeProvenance` in `turn.ts`. Write the same merge for `{ id, revision }` refs and test three
cases: one id at the same revision twice, one id at revisions 3 and 4 in either order, and ids that
differ only in case. Explain in one paragraph why keeping revision 4 would be the wrong failure.

### 6. Find the last await

Take this sketch and mark every point where another task can run. Move the gate so nothing can
change between its verdict and the call.

Illustrative (not from the repo):
```ts
async function* answer(ctx: Ctx) {
  const allowed = await gate(ctx.items);
  const [titles, history] = await Promise.all([readTitles(allowed), readHistory(ctx)]);
  yield { type: 'status', label: 'Thinking' };
  return callModel(buildPrompt(titles, history));
}
```

*Hint:* there are three suspension points after the gate, and the `yield` is one of them. Then read
`planFollowUp` in `turn.ts` and compare.

### 7. Two statements, two snapshots

In a local Postgres, write a function that reads a user's role in one statement and a document's
status in a second. In a second session, lock the document table, call the function from the first,
change the role and commit, then release the lock. Show that the function returns the old role.
Rewrite it as one statement and show the new role is seen. Compare with
`supabase/migrations/20261213000003_bsb_caller_snapshots_single_statement.sql` and the X1 test in
`tests/rls/unified-rag-turn-provenance.rls.test.ts`.

*Hint:* a plpgsql helper called from the single statement can still read with its own snapshot if it
is volatile. Inline it.

### 8. Ground against what is rendered

Read `prepareAnswerPrompt` in `prompt.ts` and `rewriteGrounded` in `turn.ts`. Write a grounding
check that cuts titles to 20 characters when rendering. Find an input where checking the raw title
passes but checking the rendered one fails, and explain which of the two is correct.

## Where to look next

- `docs/features/unified-rag-multiturn/plan.md`: §12 (consultant changes) and §13 (equal
  treatment, with the round-1 and round-2 addenda).
- [adr.md](adr.md): every decision with the options it beat, including the rows each review round
  added.
- `docs/apps/web/api/ai.md`: the current route contract, including the planner and replay rules.
- The parent feature's [study guide](../2026-12-11-unified-rag-assistant/07-study-guide.md): the
  single-turn gates this feature reuses.
