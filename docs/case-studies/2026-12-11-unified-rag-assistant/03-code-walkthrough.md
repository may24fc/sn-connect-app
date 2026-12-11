# 03 · Code walkthrough

Each PR adds its own section. PR1's schema is walked through in [02-design.md](02-design.md); this
file starts with the library that uses it. Examples are fictional.

## PR3 · The RAG library

PR3 adds `apps/web/src/lib/ai/rag/`, a library with no route of its own. PR4 wraps it in the
streaming route. Keeping it route-free means the eval in `tests/eval/unified-rag/` drives the
same code that production will.

### Reading order

1. `stream-events.ts`: the v2 event union. Every frame the server can send is one Zod schema, and
   error frames carry fixed messages only.
2. `scope.ts`: `resolveRetrievalScope(auth)` returns a branded, frozen `RetrievalScope`. It is the
   only source of `allowed_access_levels` and `include_bsb` for `match_unified_chunks`.
3. `intent.ts`: rules first, then the fast tier through `completeJson`, with a 3 s race.
4. `retrieve.ts`: parses RPC rows with Zod, selects context (D5), decides abstention, and keeps
   only meeting-note chunks that passed the live gate.
5. `bsb-live.ts`: the use-time gate for meeting notes.
6. `prompt.ts` and `citations.ts`: framing, neutralization and marker validation.
7. `catalog.ts` and `summarize.ts`: the two intents that are not "search, then answer".
8. `generate.ts`: the strong-tier stream and the end-of-stream citation pass.
9. `turn.ts`: `runRagTurn`, which ties the steps together and returns a `TurnOutcome` that PR4
   persists.

### 1. The TypeScript gate decides what text is read

Retrieval already filters notes on `bsb_source_is_eligible()`. Before any note text reaches a
prompt, the library still re-reads the row and runs the same checks the v1 path used:

Source: apps/web/src/lib/ai/rag/bsb-live.ts:84-94
```ts
  const { data: row, error } = await deps.admin
    .from('bsb_okf_sources')
    .select('*')
    .eq('id', expected.sourceId)
    .eq('tenant_key', BSB_TENANT_KEY)
    .eq('decision', 'approved')
    .is('revoked_at', null)
    .maybeSingle();
  if (error || !row) return 'missing';
  const record = row as Record<string, unknown>;
  if (!isBsbRowUsable(record, deps.now()) || !isOkfV02(record.okf)) return 'not_publishable';
```

Next come a check that the chunk is not from an older version, the database rule at the wall
clock, and the live Google Doc version under a 2.5 s timeout:

Source: apps/web/src/lib/ai/rag/bsb-live.ts:109-112
```ts
  const { data: eligible, error: rpcError } = await deps.admin.rpc('bsb_source_is_eligible', {
    p_source_id: expected.sourceId,
  });
  if (rpcError || eligible !== true) return 'db_ineligible';
```

Source: apps/web/src/lib/ai/rag/bsb-live.ts:114-125
```ts
  const fileId = record.drive_file_id;
  if (typeof fileId !== 'string') return 'drive_unavailable';
  let liveVersion: string;
  try {
    liveVersion = await withTimeout(
      deps.readVersion(fileId, { timeoutMs: deps.timeoutMs }),
      deps.timeoutMs + 100
    );
  } catch {
    return 'drive_unavailable';
  }
  if (!isSameInstant(liveVersion, record.source_modified_at)) return 'drive_changed';
```

Every failure returns an enum label. The labels feed span attributes as counts, never as text.
At most 6 notes are checked per turn, in parallel; the rest are dropped as `over_limit`.

A chunk that passes is then compared with the live note text at its stored offsets. A chunk whose
text has drifted is dropped, never repaired:

Source: apps/web/src/lib/ai/rag/retrieve.ts:218-228
```ts
export function keepLiveChunks(
  chunks: ReadonlyArray<RetrievedChunk>,
  live: ReadonlyMap<string, LiveNote>
): Array<RetrievedChunk> {
  return chunks.filter((chunk) => {
    if (chunk.kind === 'knowledge') return true;
    const note = live.get(chunk.sourceId);
    if (!note || chunk.startOffset === null || chunk.endOffset === null) return false;
    return note.okf.sourceText.slice(chunk.startOffset, chunk.endOffset) === chunk.chunkText;
  });
}
```

### 2. Neutralize everything that came from a document

Source text, titles, earlier questions and map-pass outputs all pass through one function before
they are framed. A document can't close `</source>`, open a fake `<system>` block, or pose as a
citation marker:

Source: apps/web/src/lib/ai/rag/prompt.ts:32-43
```ts
export function neutralizeSourceText(text: string): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .replace(
        /<(\/?[A-Za-z!?][^<>]*)(>?)/g,
        (_match, inner: string, close: string) => `${LT}${inner}${close ? GT : ''}`
      )
      .replace(/\[(\s*\d{1,4}(?:\s*,\s*\d{1,4})*\s*)\]/g, '($1)')
  );
}
```

`LT` and `GT` are the fullwidth `＜` and `＞`. A person reads them the same way, but the model
doesn't treat them as markup. A bare `<` that doesn't start a tag (`ratio < 4`) is left alone.
Titles go further: one line, no quotes, at most 200 characters. In the reduce prompt, map outputs
are wrapped as `<section_summary>` data blocks, and the system prompt says they are derived data.

### 3. Abstain before spending anything

When retrieval is weak (no full-text hit and no cosine of at least 0.30), the turn abstains
before the Drive checks or the BSB rate limit run. It lists only document titles as suggestions,
because note titles haven't passed the gate:

Source: apps/web/src/lib/ai/rag/turn.ts:434-444
```ts
    // Abstain before the gate, so a weak match never spends Drive checks or the BSB limit. Only
    // document titles are offered here: note titles haven't passed the gate.
    if (selected.length === 0 || shouldAbstain(selected)) {
      outcome.abstained = true;
      return yield* fixed(
        outcome,
        abstentionAnswer(
          selected.filter((chunk) => chunk.kind === 'knowledge').map((chunk) => chunk.sourceTitle)
        )
      );
    }
```

### 4. Intents that don't need the strong model

- **Catalog** is rendered by the server: an inventory of documents with descriptions, plus note
  titles and dates for AI admins. The same request always gets the same text, and nothing a
  document says can steer it. Every title and description is neutralized and Markdown-escaped, so
  it can't add links, images or citation chips.
- **Chit-chat, out-of-scope and PII refusals** are fixed strings.
- **Summarize** resolves the title on the server. A clear winner is summarized; a close call
  returns up to five titles to choose from. A note's text is read only after the full gate passes,
  and the recorder header is stripped first. Up to 60k characters go to the model in one pass.
  Longer text is mapped over sections of about 12k characters (four at a time, 15 s each). The
  reduce starts with whatever finished by about 35 s, and the prompt names the parts that weren't
  covered.

### 5. What the route gets back

`runRagTurn` yields `status`, `sources`, `delta`, `citations-final` and `error` frames. The route
adds `meta` and `done`. Its return value, `TurnOutcome`, carries what PR4 persists: the cleaned
text, the citation records (ids, offsets and hashes, no text), and `bsbRefs`, which lists every
note shown to the model with its version and revision. It also carries `metrics` with counts
only. `turnSpanAttributes(outcome)` turns that into span attributes that follow the #71/#74 rule:
numbers, booleans and enum labels, never questions, titles or answers.

Performance turns return `status: 'delegated'`. D10 runs them alone through the Insights library,
so they stay in the route (PR4).
