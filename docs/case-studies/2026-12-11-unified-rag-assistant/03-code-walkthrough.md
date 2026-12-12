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

Source: apps/web/src/lib/ai/rag/bsb-live.ts:125-137 @ fdc5cc74
```ts
  let query = deps.admin
    .from('bsb_okf_sources')
    .select('*')
    .eq('id', sourceId)
    .eq('tenant_key', BSB_TENANT_KEY)
    .eq('decision', 'approved')
    .is('revoked_at', null);
  if (deps.signal) query = query.abortSignal(deps.signal);
  const { data: row, error } = await query.maybeSingle();
  if (deps.signal?.aborted) throw new GateAborted();
  if (error || !row) return 'missing';
  const record = row as Record<string, unknown>;
  if (!(isBsbRowUsable(record, deps.now()) && isOkfV02(record.okf))) return 'not_publishable';
```

Then comes a check that the chunk isn't from an older version, the live Google Doc version under a
2.5 s timeout (cancellable with the turn), and last, once Drive has answered, one statement that
checks the database rule for exactly the revision and version that were read:

Source: apps/web/src/lib/ai/rag/bsb-live.ts:194-208 @ fdc5cc74
```ts
  const row = await readUsableRow(deps, expected.sourceId);
  if (typeof row === 'string') return row;
  const snapshot = toLiveNote(expected.sourceId, row);
  if (
    (expected.version !== undefined && !isSameInstant(expected.version, snapshot.version)) ||
    (expected.revision !== undefined &&
      expected.revision !== null &&
      expected.revision !== snapshot.revision)
  ) {
    return 'stale_chunk';
  }
  const drive = await driveIsFresh(deps, snapshot);
  if (drive) return drive;
  // Last, after Drive has answered: the DB rule, for exactly this snapshot, in one statement.
  return (await snapshotIsEligible(deps, snapshot)) ? snapshot : 'db_ineligible';
```

Every failure returns an enum label. The labels feed span attributes as counts, never as text.
At most 6 notes are checked per turn, in parallel; the rest are dropped as `over_limit`.

A chunk that passes is then compared with the live note text at its stored offsets. A chunk whose
text has drifted is dropped, never repaired:

Source: apps/web/src/lib/ai/rag/retrieve.ts:258-271 @ fdc5cc74
```ts
  return chunks.flatMap((chunk) => {
    if (chunk.kind === 'knowledge') return [chunk];
    const note = live.get(chunk.sourceId);
    if (!note || chunk.startOffset === null || chunk.endOffset === null) return [];
    if (
      chunk.sourceRevision !== note.revision ||
      !isSameInstant(chunk.sourceVersion, note.version)
    ) {
      return [];
    }
    const text = note.okf.sourceText.slice(chunk.startOffset, chunk.endOffset);
    if (text !== chunk.chunkText) return [];
    // B2: the final gate re-reads this Google Doc right before the model request.
    return [{ ...chunk, driveFileId: note.driveFileId }];
```

The gate's verdict can go stale while the turn waits on the quota, a map batch or a paused
consumer. So the function that issues each model request runs one more check itself and starts
the request in the same step. That check reads every Google Doc first, then checks every note's
exact snapshot in one statement (`bsb_sources_snapshot_eligible`). The SDK's own retries are off
for these requests, so a retry can't resend note text past it:

Source: apps/web/src/lib/ai/rag/model-gate.ts:18-25 @ fdc5cc74
```ts
export async function guardedModelCall<T>(
  gate: ModelGate | undefined,
  start: () => T
): Promise<Guarded<T>> {
  if (gate && !(await gate().catch(() => false))) return { ok: false };
  // No await, no yield: the request starts in the same step the gate's verdict arrives.
  return { ok: true, value: start() };
}
```

### 2. Neutralize everything that came from a document

Source text, titles, earlier questions and map-pass outputs all pass through one function before
they are framed. A document can't close `</source>`, open a fake `<system>` block, or pose as a
citation marker:

Source: apps/web/src/lib/ai/rag/prompt.ts:32-43 @ fdc5cc74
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

Source: apps/web/src/lib/ai/rag/turn.ts:805-812 @ fdc5cc74
```ts
  // Abstain before the gate when retrieval is weak, so it costs no Drive checks or BSB limit;
  // after the gate when nothing usable is left. Only document titles are offered (a note title
  // in an abstention would be note content without provenance).
  if (!usable(retrieved)) {
    if (intent.intent === 'out_of_scope') return yield* fixed(outcome, OUT_OF_SCOPE_REPLY);
    outcome.abstained = true;
    return yield* fixed(outcome, abstentionAnswer(documentTitles(retrieved)));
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

## PR2 · Sync and backfill

PR2 fills the meeting-note index that PR1 built and PR3 reads. Four ways in all go through one
indexer: the intake job, the approve action, a daily reconcile cron and a one-off backfill script.

### Reading order

1. `bsb-chunks.ts`: `chunkBsbNote(sourceText)`, the header-free, offset-native splitter.
2. `bsb-index.ts`: `indexBsbSource(deps, sourceId)`, one note's current revision, end to end.
3. `functions/index-bsb-source.ts`: the Inngest function, one run per note at a time.
4. `bsb-reconcile.ts` and `api/cron/bsb-index-reconcile/route.ts`: the daily safety net.
5. `bsb-backfill.ts` and `scripts/ai/backfill-bsb-note-index.ts`: the resumable backfill.
6. `embedTexts` in `packages/ai/src/embeddings.ts`: array input, 96 texts per request.

### 1. A chunk is a slice of the note, not a copy

`chunkDocument` in `packages/ai` has the right sizes, but it rebuilds chunk text from split units,
so its offsets don't map back to the source. The new splitter works on offsets only, and each
chunk is exactly `sourceText.slice(start, end)` with its own hash:

Source: apps/web/src/lib/ai/rag/bsb-chunks.ts:101-115 @ f43b2361
```ts
export function chunkBsbNote(sourceText: string): Array<BsbChunk> {
  const ranges = stripBoilerplate(sourceText);
  const pieces = ranges.flatMap((range) => chunkRange(sourceText, range));
  return pieces.map((piece, chunkIndex) => {
    const text = sourceText.slice(piece.start, piece.end);
    if (text.length > DB_CHUNK_MAX_CHARS) throw new Error('chunk exceeds the stored maximum');
    return {
      chunkIndex,
      startOffset: piece.start,
      endOffset: piece.end,
      text,
      sha256: sha256Hex(text),
    };
  });
}
```

`stripBoilerplate` is the same function the summarize path uses, so the recorder header never
reaches a chunk. The title and date go into the embedding input only (`embeddingInput`), never into
the stored text.

### 2. Write the chunks, then the ready mark, and let the database say no

The indexer reads the note's `content_revision` with the note, writes chunks at that revision,
and marks it ready last. PR1's guards lock the note and refuse (SQLSTATE 23514) a write for a
revision that is no longer current or a note that is no longer eligible. The indexer doesn't treat
that as an error: the note moved on, and the newer revision gets its own run.

Source: apps/web/src/lib/ai/rag/bsb-index.ts:205-211 @ f43b2361
```ts
    const { error } = await deps.admin.from('bsb_note_chunks').insert(rows);
    if (isGuardRefusal(error)) {
      result.outcome = 'superseded';
      return result;
    }
    if (error) return await fail('write_failed');
  }
```

The ready mark has the same check, and its guard also recounts the chunks at that revision.
Failures store a fixed code (`embed_failed`, `write_failed`, `no_chunks`) in
`bsb_note_index_state.last_error_code`, never provider text.

### 3. Index requests carry ids only

Intake sends the event in its own step, so a failed send is retried without re-running the
Drive sync:

Source: apps/web/src/lib/inngest/functions/process-bsb-intake.ts:26-34 @ f43b2361
```ts
    // D3: a separate step, so a failed send is retried without re-running the sync. A note that
    // never gets the event is picked up by the daily reconcile.
    if (synced.sourceId) {
      await step.sendEvent('request-index', {
        name: 'bsb/source.index.requested',
        data: { sourceId: synced.sourceId, reason: 'intake' },
      });
    }
    return synced.result;
```

Approval sends the same event after the update and swallows a send failure, so the approval never
fails because the queue is down. The function parses the event with Zod before it creates the
service-role client, and runs one job per note at a time (`concurrency` keyed on `sourceId`).

### 4. The daily cron drains the sweep before anything else

The sweep backs the 24-hour erasure guarantee, so it runs first and repeats while a run is full.
Notes it could not lock (`sources_skipped`) count toward "full", because they are still waiting.
The loop stops at 4 runs or when under 10 s of the budget is left, and says so (`sweepIncomplete`):

Source: apps/web/src/lib/ai/rag/bsb-reconcile.ts:111-123 @ f43b2361
```ts
    const { data, error } = await deps.admin
      .rpc('sweep_ineligible_bsb_content', { p_limit: SWEEP_LIMIT })
      .abortSignal(timeout(DB_CALL_TIMEOUT_MS));
    const run = error ? null : toSweepRun(data);
    if (!run) {
      report.failed.push('sweep');
      return;
    }
    report.sweepRuns.push(run);
    deps.log?.('bsb index sweep run', { run: i + 1, ...run });
    if (run.sources_swept + run.sources_skipped < SWEEP_LIMIT) return;
  }
  report.sweepIncomplete = true;
```
Then the purge of answers in long-deleted threads loops the same way, and last the re-enqueue
sends up to 200 missing or stale notes, oldest attempt first. Each database call has an abort
timeout, each send a 5 s timeout, and the whole run a 50 s budget. A failed step makes the
response 503, so Vercel shows the cron run as failed instead of quietly green.

### 5. The backfill refuses production unless asked twice

Source: scripts/ai/backfill-bsb-note-index.ts:100-107 @ f43b2361
```ts
  const local = isLocalHost(url);
  if (!local) {
    if (args.envFile !== PROD_ENV_FILE) {
      throw new Error(`A remote database needs --env-file=${PROD_ENV_FILE}`);
    }
    if (args.apply && !args.confirmProd) throw new Error('A production apply needs --confirm-prod');
    if (args.fakeEmbeddings) throw new Error('--fake-embeddings is for a local database only');
  }
```

Selection is "eligible and not ready at the current revision", the same query the reconcile uses,
so the script resumes by construction: a re-run after a partial run picks up only what is left.

### Review round 1: what changed and why

The excerpts above are pinned to `f43b2361`, the code that went to review. Codex's code and
security reviews found three blockers in it. This is the code that replaced it.

**B1: text left for OpenAI after a stale check.** The indexer checked eligibility once, by id,
and then awaited state reads and an attempt write before it embedded. A revoke in that gap still
sent the note's text out. The fix follows PR3's `guardedModelCall` pattern: the indexer hands
`embedTexts` a gate that checks the exact snapshot it read (id, revision and version, one
statement):

Source: apps/web/src/lib/ai/rag/bsb-index.ts:172-180 @ 776c7a69
```ts
  // B1: the exact snapshot whose text is about to leave, re-checked before every request.
  const gate = async (): Promise<boolean> => {
    const { data, error } = await deps.admin.rpc('bsb_source_snapshot_is_eligible', {
      p_source_id: sourceId,
      p_revision: revision,
      p_version: version,
    });
    return !error && data === true;
  };
```

`embedTexts` runs that gate inside the request attempt, so every batch and every retry is
checked, and nothing is awaited between the verdict and the request:

Source: packages/ai/src/embeddings.ts:360-366 @ 776c7a69
```ts
      async () => {
        if (options.gate && !(await options.gate().catch(() => false))) {
          throw new EmbedGateClosedError();
        }
        // No await between the gate's verdict and the request.
        requests += 1;
        const response = await client.embeddings.create(
```

There is no live Google Drive check at index time. Chunks are never shown to anyone without
passing PR3's use-time gate, which re-reads Drive (`recheckBsbSnapshotSet`), so a Drive call per
note here would add latency and quota use without protecting a reader.

**B2: overlapping workers could publish a ready mark over a partial set.** Inngest's
concurrency key covers only Inngest, not the backfill script. The delete, the inserts and the mark
are now one database function, serialized per note, that re-checks the snapshot under the note's
lock:

Source: supabase/migrations/20261211000006_unified_rag_index_publish.sql:105-118 @ c52e9efd
```sql
  -- One publish per note at a time, whoever runs it (Inngest, the backfill, a retry).
  PERFORM pg_advisory_xact_lock(hashtextextended('bsb_note_index:' || p_source_id::text, 0));

  SELECT * INTO v_src FROM public.bsb_okf_sources s WHERE s.id = p_source_id FOR SHARE;
  IF NOT FOUND
     OR v_src.content_revision <> p_revision
     OR v_src.source_modified_at <> p_version
     OR NOT public.bsb_okf_eligibility(
       v_src.tenant_key, v_src.decision, v_src.revoked_at, v_src.source_owner_email,
       v_src.classification, v_src.processor, v_src.acl_checked_at, v_src.retention_rule,
       v_src.retention_until, v_src.expires_at, clock_timestamp()
     ) THEN
    RAISE EXCEPTION 'bsb_note_index_publish: superseded' USING ERRCODE = 'check_violation';
  END IF;
```

A worker that dies anywhere before its commit leaves nothing behind. The ready guard now raises
its chunk-count mismatch as `BSB01`, so a bug can't pass as supersession (23514).
`bsb_note_index_record_attempt` counts attempts in one statement and never downgrades a ready
mark.

**B3: a short sweep run isn't proof the sweep is done.** The sweep stops starting notes after
about 4 s and skips notes it can't lock, so a run far below its limit can still leave work. The
new `sweep_ineligible_bsb_content_v2` reports `drained` itself, and the loop trusts only that:

Source: apps/web/src/lib/ai/rag/bsb-reconcile.ts:142-154 @ 776c7a69
```ts
    const { data, error } = await deps.admin
      .rpc('sweep_ineligible_bsb_content_v2', { p_limit: SWEEP_LIMIT })
      .abortSignal(timeout(DB_CALL_TIMEOUT_MS));
    const run = error ? null : toSweepRun(data);
    if (!run) {
      report.failed.push('sweep');
      return;
    }
    report.sweepRuns.push(run);
    deps.log?.('bsb index sweep run', { run: i + 1, ...run });
    if (run.drained) return;
  }
  report.sweepIncomplete = true;
```

An undrained run makes the cron answer 503 and is recorded in the audit row. The follow-up comes
from a new Inngest cron, `bsb-erasure-sweep`, which runs the sweep and the purge every 6 hours in
UTC and throws when it doesn't finish. It uses Inngest because sub-daily Vercel crons need a paid
plan, and this repo already schedules with Inngest.

**The should-fix items.**
- **S1:** candidates are picked in the database (`bsb_index_candidates`), with filter, order and
  limit together, so the API's 1,000-row cap can't hide a note.
- **S2:** budget skips and a failed audit write (the helper's own `false`) count as failures, and
  a backfill apply writes one audit row.
- **S3:** the backfill reads its credentials only from the selected file. A remote target must be
  the expected project:

Source: scripts/ai/backfill-bsb-config.ts:151-163 @ 776c7a69
```ts
  if (!local) {
    if (args.envFile !== PROD_ENV_FILE) throw new BackfillConfigError('remote_needs_prod_env');
    const expected = args.projectRef ?? linkedProjectRef?.trim() ?? null;
    if (!(expected && PROJECT_REF.test(expected))) {
      throw new BackfillConfigError('remote_needs_project');
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== `${expected}.supabase.co`) {
      throw new BackfillConfigError('remote_wrong_project');
    }
    if (args.apply && !args.confirmProd) throw new BackfillConfigError('prod_apply_needs_confirm');
    if (args.fakeEmbeddings) throw new BackfillConfigError('fake_embeddings_local_only');
    if (args.sourceIds) throw new BackfillConfigError('source_ids_local_only');
  }
```

- **S4:** every CLI error is a fixed message.
- **S5:** `createOpenAIClient` refuses while `DEBUG=true`. The installed v4 SDK has no
  per-client log level, so that switch is the only way to stop it logging request bodies.
- **S6:** the overlap start gets the same surrogate guard as the end:

Source: apps/web/src/lib/ai/rag/bsb-chunks.ts:45-50 @ c52e9efd
```ts
/** Never start inside a surrogate pair: a start on a low half moves past it. */
function safeStart(text: string, at: number): number {
  const code = text.charCodeAt(at);
  const before = text.charCodeAt(at - 1);
  return code >= 0xdc00 && code <= 0xdfff && before >= 0xd800 && before <= 0xdbff ? at + 1 : at;
}
```

- **S7:** the real-stack test runs the CLI with the local-only `--source-ids`, so it touches only
  its own notes.

### Review round 2: what changed and why

Round 2 reviewed the round-1 fixes (`f43b2361..776c7a69`). Its findings changed code that
excerpts in the round-1 section show, so those excerpts are now pinned to `776c7a69`. Migration
`20261211000006` was already applied locally, so it stays as it is, and every SQL change is in
`20261211000007`.

**R2-B1: the publish could not find `vector`.** PR1 supports pgvector installed in `public` or
in `extensions`. The publish function casts to a bare `vector`, but its search path listed only
`public`. With pgvector in `extensions`, every publish would have failed. The fix puts
`extensions` on the publish function's search path, as PR1's vector functions already do. A
schema in the path that doesn't exist is skipped, so the one setting covers both layouts:

Source: supabase/migrations/20261211000007_unified_rag_index_round2.sql:42-43 @ c52e9efd
```sql
ALTER FUNCTION public.bsb_note_index_publish(uuid, bigint, timestamptz, jsonb)
  SET search_path = public, extensions, pg_temp;
```

A test now pins the search path of every feature function that uses `vector`, whether in its
body, its argument types or its return type.

**R2-B2: attempt bookkeeping and revocation locked the same rows in opposite orders.**
`bsb_note_index_record_attempt` locked the state row first. Over a ready row, its upsert fired
the ready guard, which then locked the source row. A revocation runs the other way: it locks the
source row, and its invalidation trigger then locks the state row. When the two met, Postgres
broke the deadlock by aborting one of them, and that could be the revocation. The function now
takes the source lock first:

Source: supabase/migrations/20261211000007_unified_rag_index_round2.sql:66-69 @ c52e9efd
```sql
  -- Lock order: source, then state (the order a revocation and its invalidation trigger use).
  PERFORM 1 FROM public.bsb_okf_sources s WHERE s.id = p_source_id FOR SHARE;

  INSERT INTO public.bsb_note_index_state AS st (
```

I checked the rest of `000006` for the same problem. The publish function locks the source,
then the chunks, then the state row. The sweep locks the source row for update before touching
chunks or state. `bsb_index_candidates` takes no row locks. A two-session test reproduces the
race: one session holds the state row, an attempt recording waits behind it, and a revocation
waits too. Against the old function body the revocation was aborted with `40P01`. Against the new
one, both statements commit.

**R2-S1: already-clean notes kept the sweep from draining.** For a day after a note's deadline
passes, the sweep keeps selecting it, even when nothing of it is stored. That covers an answer
write that was still in flight at the deadline. With 200 or more such notes, every call filled
its limit and reported `drained = false`. `sweep_ineligible_bsb_content_v3` takes a cursor for
those clean notes: each call still locks and checks each one once per run, then moves past it.
A note skipped for a lock holds the cursor back, so it is retried on the next call:

Source: supabase/migrations/20261211000007_unified_rag_index_round2.sql:195-202 @ c52e9efd
```sql
      IF NOT v_row.has_content AND NOT v_cursor_held THEN
        v_cursor := v_row.id;
      END IF;
    EXCEPTION WHEN lock_not_available THEN
      v_skipped := v_skipped + 1;
      IF NOT v_row.has_content THEN
        v_cursor_held := true;
      END IF;
```

Notes with stored text or a ready index are always selected first and don't use the cursor,
because sweeping them clears them. The cursor is a note id, so it stays inside
`sweepUntilDrained` and is never logged or reported.

**R2-S2: two purge runners could misreport drained.** The daily Vercel route and the 6-hourly
Inngest job could purge at the same time. The second runner found its rows already purged,
updated 0 of them and reported drained. `purge_deleted_thread_answers_v2` lets one runner purge
at a time:

Source: supabase/migrations/20261211000007_unified_rag_index_round2.sql:241-246 @ c52e9efd
```sql
  IF NOT pg_try_advisory_xact_lock(hashtextextended('purge_deleted_thread_answers', 0)) THEN
    RETURN QUERY SELECT 0, false, true;
    RETURN;
  END IF;

  v_purged := public.purge_deleted_thread_answers(p_limit);
```

A runner that finds the lock taken gets `busy`, and the job reports the purge incomplete. The
`drained` flag now comes from the data (nothing left to purge), not from the row count. A busy
sweep is reported in the same way.

**The other round-2 items.**
- **R2-S3:** if the snapshot check before a batch fails, the gate still closes. The note ends as
  a retryable `gate_check_failed` instead of `superseded`. Inngest retries it, and the backfill
  counts it as failed and exits nonzero:

Source: apps/web/src/lib/ai/rag/bsb-index.ts:209-210 @ c52e9efd
```ts
    if (error instanceof EmbedGateClosedError) {
      if (gateCheckFailed) return await fail('gate_check_failed');
```

- **R2-S4:** the backfill always passes `https://api.openai.com/v1` to `embedTexts`. Note text
  can no longer follow an `OPENAI_BASE_URL` inherited from the shell.
- **R2-S5:** the CLI prints the record id of its audit row. The real-stack test deletes only the
  rows its own runs wrote.
- **R2-N1:** a test checks effective `EXECUTE` on all six functions from `000006` and
  `000007`: denied for `anon` and `authenticated`, granted for `service_role`.

### PR2 follow-up: one note failed to publish in production

PR2 merged as `c52e9efd`, and the pre-approved production backfill ran once. It indexed 579 of
580 eligible notes (7,815 chunks, 6.33 million embedding tokens). One note failed with
`write_failed`, and the run exited 1. Nobody read production data to find out which note failed
or why: that needs the owner's approval, and the backfill approval covers counts only. The
diagnosis below comes from the code alone.

**What can produce `write_failed`.** The publish sent all of a note's chunks and their vectors
in a single request. The indexer mapped only two errors: `23514` (superseded) and `BSB01` (count
mismatch). Everything else was reported as `write_failed`. A note at the 200,000-character cap
makes about 70 chunks. With vectors serialized as JSON numbers, that is roughly 2.5 MB in one
request and one statement. The repo sets no request-body limit. PostgREST documents none, Kong's
body check is off by default, and Cloudflare allows at least 100 MB, so size alone is an unlikely
cause. The statement timeout is the API role's 8 s: `service_role` has no setting of its own, so
`authenticator`'s 8 s applies, and Supabase documents the same for hosted projects. The candidates
are therefore:
- the largest note's statement running past 8 s (`57014`);
- a lock wait past 5 s (`55P03`), for example behind an intake update of the same note;
- the gateway giving up or having no database connection (504, 544, `PGRST003`);
- a dropped connection.

Each of these was indistinguishable from the others. `BSB01` is ruled out, because it had its own
code. The code alone can't tell which one happened, so the fix makes the next failure say what it
is, and removes the single large request.

**Fixed failure classes.** A failed write is classified from its HTTP status and SQLSTATE only,
never from the message:

Source: apps/web/src/lib/ai/rag/bsb-index.ts:147-159
```ts
export function classifyWriteError(error: WriteError, status?: number): WriteFailureClass {
  const code = error?.code ?? '';
  if (status === 413) return 'payload_too_large';
  if (code === '57014') return 'statement_timeout';
  if (code === '55P03') return 'lock_timeout';
  if (code === 'BSB01') return 'count_mismatch';
  if (code === 'BSB02') return 'incomplete_set';
  // Supersession is BSB04 (attempt functions and write guards), so a 23514 is a failed CHECK.
  if (code === 'BSB07' || code === 'BSB08' || code === '23514') return 'invalid_chunk';
  if (code === 'PGRST003' || status === 504 || status === 544) return 'gateway_timeout';
  if (!status) return 'network';
  return 'write_failed';
}
```

The class is stored as the note's `last_error_code` and counted in the backfill report and its
audit row. The backfill's audit row stays counts-only, as round 1 decided, so no note id is
printed or audited. The failing note can be found later from the state row alone, which needs no
content.

**First version: bounded requests.** The first fix (`64992818`, migration `20261211000008`)
staged the exact revision's chunks 16 at a time, about 0.5 MB per request. Readers serve a
note's chunks only while its state is ready at the note's current revision, so staged rows are
invisible. Staging refused a revision that was already ready, and the indexer read that refusal
as `already_ready`:

Source: supabase/migrations/20261211000008_unified_rag_index_staged_publish.sql:76-82 @ f5e1f130
```sql
  -- Never touch the rows of a revision that readers may be serving.
  IF EXISTS (
    SELECT 1 FROM public.bsb_note_index_state st
    WHERE st.source_id = p_source_id AND st.status = 'ready' AND st.indexed_revision = p_revision
  ) THEN
    RAISE EXCEPTION 'bsb_note_index_stage: already published' USING ERRCODE = 'BSB03';
  END IF;
```

Review round 1 found that this version trusted the caller too far:
- **R1-B (blocker).** A revision that was already ready was left alone, even when its stored
  set was incomplete. A note that the old single-request publish had marked ready with one chunk
  would stay that way forever.
- **R1-S1.** Two workers' batches could interleave into one mixed set.
- **R1-S2.** A repeated finalize rewrote `ready_at`.
- **R1-S5.** Finalize compared the stored rows with hashes the caller sent at finalize time,
  and stage never checked a chunk's text against its hash.
- **R1-S6.** Supersession and a failed CHECK on a staged row both came back as `23514`.

**Attempt-bound staging.** Migration `20261211000009` replaces that stage and finalize (they
never shipped) with three calls bound to one attempt:

1. **Declare.** `bsb_note_index_declare` takes a fresh token and the full manifest: the ordered
   chunk hashes, which also fix the chunk count. The declaration is for one exact (source,
   revision, version), and the manifest is stored server-side, service_role only, never served.
   A new declaration supersedes the previous one.
2. **Stage.** `bsb_note_index_stage` writes only for the live attempt with that token, and every
   row carries the token.
3. **Finalize.** `bsb_note_index_finalize` sets the ready mark only if the stored rows are exactly
   the manifest and all carry the token.

The chunker runs in TypeScript, so the manifest still comes from the service-role caller. But it
is fixed when the attempt starts, and every staged chunk is checked against it in SQL.

Declare is where R1-B is fixed. A ready revision whose stored set is exactly the manifest is
`already_ready`. Any other ready set stops being served and is deleted, in the same transaction:

Source: supabase/migrations/20261211000009_unified_rag_index_attempts.sql:198-209
```sql
  IF v_ready THEN
    IF public.bsb_note_index_set_matches(p_source_id, p_revision, p_hashes) THEN
      RETURN 'already_ready';
    END IF;
    -- R1-B: a ready set that is not this revision's full set. Stop serving it, then replace it.
    DELETE FROM public.bsb_note_chunks
     WHERE source_id = p_source_id AND source_revision = p_revision;
    UPDATE public.bsb_note_index_state
       SET status = 'stale', indexed_revision = NULL, indexed_version = NULL, ready_at = NULL,
           chunk_count = 0
     WHERE source_id = p_source_id;
    v_result := 'repair';
```

That was the safe choice between two options. Readers see the old (incomplete) set until the
declaration, then no set until the repair finalizes, and never a mix of the two. The other
option, keeping the old set served while the new one is staged, needs two sets of the same
revision side by side, and a reader query that picks one of them. The indexer reports the
outcome as `repaired`.

Stage hashes each chunk's text in SQL, as sha256 over its UTF-8 bytes, which is what the
TypeScript chunker does. It refuses any chunk whose index or hash is not the manifest's:

Source: supabase/migrations/20261211000009_unified_rag_index_attempts.sql:269-282
```sql
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_chunks) AS e
    WHERE jsonb_typeof(e->'chunk_index') IS DISTINCT FROM 'number'
       OR jsonb_typeof(e->'chunk_text') IS DISTINCT FROM 'string'
       OR (e->>'chunk_index')::numeric NOT BETWEEN 0 AND cardinality(v_att.hashes) - 1
       OR (e->>'chunk_index')::numeric <> trunc((e->>'chunk_index')::numeric)
       OR encode(sha256(convert_to(e->>'chunk_text', 'UTF8')), 'hex')
            IS DISTINCT FROM v_att.hashes[(e->>'chunk_index')::integer + 1]
       OR (e->>'content_sha256') IS DISTINCT FROM v_att.hashes[(e->>'chunk_index')::integer + 1]
  ) THEN
    RAISE EXCEPTION 'bsb_note_index_stage: chunk does not match the declared manifest'
      USING ERRCODE = 'BSB07';
  END IF;
```

Finalize runs the same set check as declare, with the token added. Its `bool_and` clause is what
turns away a set mixed from two workers' batches:

Source: supabase/migrations/20261211000009_unified_rag_index_attempts.sql:150-159
```sql
  -- coalesce: an empty set aggregates to NULL, which must read as "no match".
  SELECT coalesce(
    count(*) = cardinality(p_hashes)
      AND max(c.chunk_index) = cardinality(p_hashes) - 1
      AND array_agg(c.content_sha256 ORDER BY c.chunk_index) = p_hashes
      AND (p_attempt IS NULL OR bool_and(c.attempt_id IS NOT DISTINCT FROM p_attempt)),
    false
  )
  FROM public.bsb_note_chunks c
  WHERE c.source_id = p_source_id AND c.source_revision = p_revision
```

Two overlapping workers no longer race. The later declaration supersedes the earlier one, so the
earlier worker's next stage or finalize gets `BSB06` and ends as `attempt_superseded`, not as a
failure. A repeated finalize of the same attempt returns `already_ready` under the note's lock
and leaves `ready_at` alone. A note that is no longer eligible at that revision and version is
`BSB04` (superseded). That code replaces `23514`, so a `23514` from staging now means what it
says: a failed CHECK on a row, classified `invalid_chunk` with `BSB07`. Bookkeeping errors go
through the same classifier.

A stage interrupted midway leaves unserved rows. They are not cleaned up on the spot. The next
declaration for the note deletes them, and the daily reconcile re-enqueues every note that is not
ready. The invalidation trigger and the sweep delete them on an edit, a revocation or an expiry,
like any chunk.

**Retiring the old publish, and the deploy order.** The deployed indexer (`c52e9efd`) calls only
`bsb_note_index_publish`. The migration keeps that function but makes it raise `BSB05` and write
nothing. Migrations go first and the app deploys after, so in between, an index run on the old
code fails as a retryable write failure with no partial state, and Inngest retries it on the new
code. The reconcile picks up anything left. The `000008` stage and finalize were never deployed,
so they are dropped.

**Review round 2: the server checks sets against the source.** Round 2 found three blockers with
one root cause. Repair was driven by the caller's manifest, so whether a ready set counted as
broken was decided by whichever worker declared last:
- Stage tied a chunk to its declared hash, but never to the note. A service-role caller could
  stage any text, as long as it declared that text's hash.
- Two workers with different manifests could keep displacing each other's valid set.
- An incomplete ready set was found only if some worker happened to declare again.

Migration `20261211000010` takes the decision away from the caller. Stage now also checks that
each chunk is the note's own text at its stored offsets, for the exact (source, revision,
version) under the note's lock (`BSB08`); the sha256 recompute stays. The offsets are the hard
part. The TypeScript chunker slices in UTF-16 code units, while SQL's `substr` counts code points,
so every emoji or other astral character before a chunk shifts the two apart.
`bsb_utf16_units` inserts U+FFFF after every astral code point, so a code-point position in its
output is exactly a UTF-16 position in the original:

Source: supabase/migrations/20261211000010_unified_rag_index_source_checks.sql:78-86
```sql
  SELECT coalesce(
    p_start >= 0
      AND p_end > p_start
      AND length(public.bsb_utf16_units(p_text)) = p_end - p_start
      AND (p_start = 0 OR ascii(substr(p_units, p_start, 1)) <= 65535)
      AND substr(p_units, p_start + 1, p_end - p_start) = public.bsb_utf16_units(p_text),
    false
  )
$$;
```

The `ascii(...) <= 65535` line is what makes this exact rather than approximate. A start just
after an astral character would land on its inserted marker, which is the second half of a
surrogate pair in JavaScript. Reading forward from a boundary is deterministic, so equality then
means `source.slice(start, end) === text`. The migration header has the full argument. Text
equality is byte equality, so a composed `é` and `e` plus a combining accent never match.

The validity of a ready set is now a server function, `bsb_index_set_is_valid`. A set is valid
when its chunks are numbered 0..n-1, n is the count recorded at finalize, every chunk is the
source's slice at its offsets, and every hash is the sha256 of its text:

Source: supabase/migrations/20261211000010_unified_rag_index_source_checks.sql:122-134
```sql
  -- (source, revision, chunk_index) is unique, so n rows with indexes 0 and n-1 are 0..n-1.
  RETURN coalesce((
    SELECT count(*) = v_count
       AND min(c.chunk_index) = 0
       AND max(c.chunk_index) = v_count - 1
       AND bool_and(
         c.source_version = p_version
         AND c.content_sha256 = encode(sha256(convert_to(c.chunk_text, 'UTF8')), 'hex')
         AND public.bsb_chunk_is_source_slice(v_units, c.start_offset, c.end_offset, c.chunk_text)
       )
      FROM public.bsb_note_chunks c
     WHERE c.source_id = p_source_id AND c.source_revision = p_revision
  ), false);
```

Declare consults only that function. A valid ready set is `already_ready`, whatever manifest the
caller brings, and it is never deleted. Only an invalid set is unserved and rebuilt:

Source: supabase/migrations/20261211000010_unified_rag_index_source_checks.sql:183-187
```sql
  IF v_ready THEN
    -- The server alone decides: the caller's manifest plays no part here.
    IF public.bsb_index_set_is_valid(p_source_id, p_revision, p_version) THEN
      RETURN 'already_ready';
    END IF;
```

Invalid sets are now found without waiting for a declaration:
- **The shared candidate selector** (used by both the reconcile and the backfill) also returns a
  ready note whose stored chunk count differs from the recorded one. That is one indexed count
  per ready note.
- **The backfill's `--verify` mode** runs the full validity check over ready notes, 25 at a
  time, through `bsb_note_index_verify_ready` (service_role only). A dry run prints counts. With
  `--apply`, each invalid note goes through the normal indexer, whose declaration rebuilds it.

Three smaller fixes:
- A manifest is fixed per token: a redeclaration with the same token and a different manifest
  is `BSB09`.
- The write guards on chunks and on the ready mark raise `BSB04` instead of `23514`. An
  eligibility or expiry refusal therefore reads as superseded, and a `23514` is always a CHECK
  on the row itself (`invalid_chunk`).
- A deliberate re-index, for example after a chunker format change, has no path here by
  design. It would be a future, explicit, versioned migration.

One limit is left. The chunker runs in TypeScript, so the server cannot tell a short but
self-consistent set (true slices, a matching recorded count) from a complete one. Completeness
is enforced when the set is written, by finalize's manifest check. A set that left that path
with a consistent count, as the retired single-request publish could, stays valid until the
note is edited.

## PR4 · Route, streaming and persistence

PR4 puts the PR3 library behind the existing URL. `POST /api/ai/unified-chat` checked
`UNIFIED_RAG_PIPELINE` first: `v2` ran the new handler in `unified-chat/_v2.ts`, and anything
else ran v1 unchanged. The default was v1, so the code shipped dark until PR5's client could read
the new events and flipped it. (PR6 deleted v1 and the flag and moved the handler from `_v2.ts`
into `route.ts`; the excerpts below follow it there. See the PR6 section at the end.)

### Reading order

1. `lib/ai/rag/flags.ts`: the meeting-note kill switch (and, until PR6, the pipeline flag).
2. `app/api/ai/unified-chat/route.ts` (then `_v2.ts`): gates, then one streamed turn and its persistence.
3. `lib/ai/rag/persist.ts`: the only callers of `persist_unified_turn_answer` and
   `read_unified_turn_answers`, with code-only error logs.
4. `lib/ai/rag/reload.ts`: how a v2 answer comes back on reload.
5. `lib/performance/insights/turn.ts`: the reflection steps the insights route and v2 now share.
6. `supabase/migrations/20261212000001_unified_rag_turn_performance_pointer.sql`.

### 1. Every refusal happens before anything is created

The plan fixes the order: parse, auth, role, thread ownership, API key, rate limits. Ownership
comes before the key and the limits, so a foreign thread id gets the same `404` whatever the
server's state, and probing someone else's thread can't spend or reveal a budget:

Source: apps/web/src/app/api/ai/unified-chat/route.ts:492-503
```ts
  if (!process.env.OPENAI_API_KEY) {
    return NextResponse.json({ error: 'AI is not configured' }, { status: 503 });
  }

  // S5: the limiter fails open (an outage must not take the assistant down); each failure is
  // logged by code and counted on the turn span.
  let limiterFailedOpen = 0;
  for (const policy of [RATE_LIMITS.unifiedChat, RATE_LIMITS.unifiedChatDaily]) {
    const result = await consumeRateLimit(policy, caller.user.id);
    if (result.failedOpen) limiterFailedOpen += 1;
    if (!result.allowed) return tooManyRequestsResponse(result.retryAfterSeconds);
  }
```

A new thread is created only after the limits pass. The scope is resolved next, and the
service-role client is created after it, the order PR3's security review asked for.

### 2. One transaction stores the turn and its answer

The turn id is generated before streaming, so `meta` can announce it at once, but nothing is
written until the end. Then one call to `persist_unified_turn` stores the question, the answer,
the citations and the meeting-note refs in a single transaction. Only the service role can call
it, so the route uses the admin client, after every gate has passed, and the function itself
re-checks that the thread is the caller's and that the full meeting-note gate still holds. A
refusal rolls the whole transaction back, so a reload never shows a question with a missing
answer and there is no cleanup to forget. The route only decides whether it may ask:

Source: apps/web/src/app/api/ai/unified-chat/route.ts:222-232
```ts
  question: string,
  record: TurnRecord
): Promise<{ ok: boolean; stored: boolean; replayed: boolean }> {
  if (record.bsbRefs.length > 0 && !scope.includeBsb) {
    return { ok: false, stored: false, replayed: false };
  }
  const result = await persistTurn(admin, caller.user.id, { ...record, threadId, question });
  return result.ok
    ? { ok: true, stored: result.stored, replayed: result.replayed }
    : { ok: false, stored: false, replayed: false };
}
```

`persistTurn` retries only a lost response (a database answer is final) and logs an operation
name and the PostgreSQL error code, nothing else. A constraint
error's `details` can quote the failing row, which here would be answer prose.

### 3. A reload re-asks every question the original turn asked

A v2 answer that used meeting notes is read only behind the full caller gate, the same branded
scope retrieval uses (role, confirmed email, active account, kill switch off). Then every distinct
note the answer used gets the live Drive check, once per request and in parallel. Prose can't be
split by source, so one failed note hides the whole answer:

Source: apps/web/src/lib/ai/rag/reload.ts:367-376
```ts
    const liveNotes = answer.bsbRefs.map((ref) => notes.get(refKey(ref)) ?? null);
    if (answer.redacted || liveNotes.some((note) => note === null)) {
      result.set(turn.id, {
        content: V2_REDACTED_NOTICE,
        citations: [],
        status: turn.status,
        redacted: true,
      });
      continue;
    }
```

Knowledge citations go through the caller's RLS client with the retrieval filters, and any the
caller can no longer read are dropped. D16 also planned to rebuild snippets from the chunk text;
PR3 removed excerpts from the protocol (S4), so a reload returns titles and locators only.

### 4. Reflections stay in the insight tables

A performance turn returns `delegated` from `runRagTurn`. The handler then runs the insights
library: the insight rate limit, reflections read through RLS, names pseudonymized before the
model and restored in the stream. The answer is saved in `performance_insight_messages`, where
the 30-day erase of deleted conversations already applies. The unified turn stores only
`performance_message_id`. The migration's insert policy accepts a pointer only to one of the
caller's own assistant messages, checked under that table's own RLS, and `ON DELETE SET NULL`
clears it when the erase runs.

The insights stream stops sending frames once the client leaves, so an aborted turn never sees
`done`. The library gained an `onSettled` callback, awaited after it saves the answer, which hands
the v2 handler the message id either way.

### 5. One switch for meeting notes

`AI_BSB_GENERATION_DISABLED=true` turns `includeBsb` off in `resolveRetrievalScope` before any
status read, skips v1's BSB engine, makes `/api/bsb/chat` answer as if there were no notes, and,
since reload uses the same scope, hides stored answers that used notes. It lives in the scope
module, which PR6 keeps when it deletes v1.

### PR4 review round 1: what changed and why

The first reviews found six blockers. They share a theme: each check was correct by itself, but
a gap between two steps let the outcome drift. Two writes could half-succeed. A note could be
revoked between two live checks. Two link updates could race. Every fix closes a gap with one
statement or one transaction.

**One write, not two (B1).** The turn row and its answer used to be two calls, an RLS insert and
then a service-role RPC, with a delete if the second failed. A response lost in transit made that
cleanup actively wrong: it could delete a turn whose answer had been stored. Migration
`20261212000002` adds `persist_unified_turn`, called with the caller's own session. It takes the
owner from `auth.uid()` and does both writes in one transaction. A retry with the same turn id
returns the first result:

Source: supabase/migrations/20261212000002_unified_rag_turn_atomic_persist.sql:139-155
```sql
  -- One writer per turn id: a concurrent retry waits here and then sees the first write.
  PERFORM pg_advisory_xact_lock(hashtextextended('persist_unified_turn:' || p_turn_id::text, 0));

  SELECT t.user_id, t.thread_id, a.turn_id IS NOT NULL AS has_answer,
         a.purged_at IS NULL AS kept, a.purge_reason AS reason
    INTO v_existing
    FROM public.unified_ai_turns t
    LEFT JOIN public.unified_ai_turn_answers a ON a.turn_id = t.id
   WHERE t.id = p_turn_id;
  IF FOUND THEN
    IF v_existing.user_id <> v_uid OR v_existing.thread_id <> p_thread_id OR NOT v_existing.has_answer THEN
      RAISE EXCEPTION 'persist_unified_turn: turn id already used' USING ERRCODE = 'unique_violation';
    END IF;
    -- A retry of a write that already committed: report it, change nothing.
    RETURN QUERY SELECT v_existing.kept, v_existing.reason, true;
    RETURN;
  END IF;
```

The server retries only when no database code came back, which means the response, not the
write, was lost:

Source: apps/web/src/lib/ai/rag/persist.ts:131-136
```ts
    logDbError('persist_unified_turn', error);
    lastCode = dbErrorCode(error);
    // A database answer is final; only a lost response is worth repeating.
    if (lastCode !== 'unknown') return { ok: false, code: lastCode };
  }
  return { ok: false, code: lastCode };
```

A caller can now call the function directly. The ADR records why that is acceptable: they can
only write into their own thread, which v1's insert policy already allowed, and the meeting-note
and reflection-pointer guarantees are still enforced inside.

**The last check is one statement (B2, then R2-3).** The reload checked each note on its own, in
parallel. Note A could pass, then be revoked while note B's Google Doc read was still pending, and
the answer would still be shown. After every other await, the reload now makes one call to
`bsb_snapshot_set_verdicts` with the exact snapshots of every answer it is about to show, and
nothing is awaited after it. A refused set, a failed call or a cancelled request redacts the
answers involved, so one revoked note hides only the answers that used it. The legacy reader's
meeting-note excerpts are added to the same call, so there is still only one:

**Compare-and-set for the reflection link (B3).** Two first reflection questions in one thread
each created an Insights conversation, and the second link overwrote the first. The link is now
conditional on the pointer the request loaded, and the loser adopts the winner's conversation:

Source: apps/web/src/app/api/ai/unified-chat/route.ts:285-298
```ts
  let update = caller.supabase
    .from('unified_ai_threads')
    .update({
      performance_conversation_id: mine.id,
      period_key: mine.periodKey,
      months_back: mine.monthsBack,
    })
    .eq('id', thread.id)
    .eq('user_id', caller.user.id);
  update = thread.performance_conversation_id
    ? update.eq('performance_conversation_id', thread.performance_conversation_id)
    : update.is('performance_conversation_id', null);
  // R2-4: a thread being deleted takes no new links.
  const { data, error } = await update.is('closing_at', null).is('deleted_at', null).select('id');
```

The insights library offers this as an optional `acquireConversation` hook on
`prepareInsightTurn`, so the insights route is unchanged. Thread deletion now follows every turn's
reflection pointer, not just the linked conversation.

**Prose can't be split by source (B4).** Dropping an unreadable citation on reload hid the link,
not the content. Each answer now stores the highest knowledge access level among every source
that entered the prompt (`knowledge_access`). A reader who has since lost that level sees a
generic notice instead of the answer.

**Smaller gaps.**
- B5: the kill switch now also hides note excerpts in pre-v2 turns.
- B6: errors are reduced to class, code and status at the shared helpers (`safe-error.ts`), so no
  call site can forget.
- S1: the reload has its own budget, pages through turns and runs at most six live checks at once.
- S2: a 52-second deadline stops generation early enough to store the turn and say `timeout`:

Source: apps/web/src/app/api/ai/unified-chat/route.ts:586-600
```ts
      const deadline = setTimeout(
        () => {
          timedOut = true;
          abort.abort();
        },
        Math.max(0, TURN_DEADLINE_MS - (performance.now() - requestStartedAt))
      );
      const send = (rawEvent: StreamEvent) => {
        if (!open || clientGone || terminalSent) return;
        // The turn reports a stop as `aborted`; past the deadline the client is told why.
        const event: StreamEvent =
          timedOut && rawEvent.type === 'error' && rawEvent.code === 'aborted'
            ? streamErrorEvent('timeout')
            : rawEvent;
        if (event.type === 'error' || event.type === 'done') terminalSent = true;
```

- S3: an abort that fired before the reflection path started is checked up front. An
  already-aborted signal never fires `abort` again, so a listener alone missed it.
- S4: a trigger marks turns whose reflection answer was erased (`performance_purged_at`), so the
  reload can say so.
- S5: limiter failures still fail open, but they are now counted.

### PR4 review round 2: what changed and why

Round 2 found that two round-1 fixes still trusted something they shouldn't, and that three
others left a gap between two steps. Migration `20261212000003` and three commits close them.

**Only the server writes answers (R2-1).** Round 1 let a signed-in user call
`persist_unified_turn` directly and accepted that they could store their own wording as an
"answer" in their own thread. Reviewers didn't accept that: a stored assistant answer that a user
can author is a trust problem in its own right. The function now runs for `service_role` only.
The route calls it after every gate and passes the user id it authenticated. The function
re-checks the thread owner and, for meeting-note refs, the full admin gate (role, active account,
confirmed email). A replay also has to be the same write. The first call stores a sha256 of the
canonical payload, and a retry with a different payload is refused:

Source: supabase/migrations/20261212000003_unified_rag_turn_persist_hardening.sql:133-140
```sql
    IF v_existing.user_id <> p_user_id OR v_existing.thread_id <> p_thread_id OR NOT v_existing.has_answer THEN
      RAISE EXCEPTION 'persist_unified_turn: turn id already used' USING ERRCODE = 'unique_violation';
    END IF;
    IF v_existing.hash IS DISTINCT FROM v_hash THEN
      RAISE EXCEPTION 'persist_unified_turn: replay payload differs' USING ERRCODE = 'UTR01';
    END IF;
    -- A retry of a write that already committed: report it, change nothing.
    RETURN QUERY SELECT v_existing.kept, v_existing.reason, true;
```

`jsonb`'s text form is canonical (fixed key order and spacing), so hashing
`jsonb_build_object(...)::text` gives equal payloads an equal hash without a hand-written
serializer.

**Lock what you will update (R2-2).** The persist took `FOR SHARE` on the thread and then updated
the same row. Two turns in one thread could each hold the shared lock and wait for the other's to
upgrade: a deadlock. The function now takes `FOR UPDATE` up front.

**One final verdict, for the whole page (R2-3).** Round 1's last check asked about the union of
snapshots and, if that failed, checked each answer in more batches. Those later batches were
awaited after earlier answers' verdicts were already final, and legacy note excerpts weren't
checked at all. Reload now prepares v2 answers and legacy excerpts in parallel and then makes one
statement that returns a verdict per answer:

Source: apps/web/src/app/api/ai/unified-chat/conversations/[context]/[id]/route.ts:317-330
```ts
  const [prepared, legacyNotes] = await Promise.all([
    prepareV2(),
    legacyNoteChecks(auth, turnRows, limit),
  ]);

  // R2-3: the last async step of the response. One statement judges every answer on the page
  // that shows meeting-note content, v2 and legacy, at the same moment; a failure redacts them all.
  const checks: Array<NoteCheck> = [...prepared.checks];
  for (const [key, note] of legacyNotes) {
    if (note) checks.push({ key: legacyCheckKey(key), refs: [note.snapshot] });
  }
  const redact = await finalNoteVerdicts(getAdminClient(), checks, signal);
  if (signal.aborted) throw new Error('Unable to load conversation');
  const v2Answers = applyNoteVerdicts(prepared, redact);
```

`finalNoteVerdicts` returns every key when the call errors, is refused or is cancelled, so a
failure redacts instead of showing.

**Close, then collect (R2-4).** Thread delete used to read the linked conversations and then
delete them, so a reflection request could link a new one in between. `close_unified_thread` now
sets `closing_at` and returns the conversations in one transaction. The link's compare-and-set
requires `closing_at IS NULL`, and the persist refuses a closing thread. Postgres re-evaluates an
`UPDATE ... WHERE` against the row a concurrent transaction committed, so the race has only two
outcomes. Either the link commits first and the close returns it, or the close commits first and
the link matches no row. The real-stack test runs that race five times and checks the invariant
each time.

**Stamp what was retrieved (R2-5).** Round 1 looked up the knowledge sources' access levels after
generation. A document reclassified in between would be stamped with its new level. Retrieval now
carries the level (`match_unified_chunks_v2` joins it in), and the turn takes the maximum over
everything it shows the model. An unknown level counts as `admin`:

Source: apps/web/src/lib/ai/rag/turn.ts:212-218
```ts
function drawsOn(
  outcome: TurnOutcome,
  items: ReadonlyArray<{ kind: string; accessLevel?: string | null | undefined }>
): void {
  const levels = items.filter((item) => item.kind === 'knowledge').map((item) => item.accessLevel);
  outcome.knowledgeAccess = maxKnowledgeAccess(outcome.knowledgeAccess, knowledgeLevelOf(levels));
}
```

This also removed the last await between generation and the write, which made the remaining
code-level fix (S) simple: a finished answer whose client has already gone is stored as
`aborted`, like one cut off by the deadline.

**404 before 429 (R2-6).** The reload read the rate limit before it checked the thread, so
someone else's thread id could get a `429` instead of a `404`. Ownership is now checked first.

## PR5 · The streaming UI

PR5 rewrites the chat surface (`apps/web/src/app/(app)/ai-chat/`) so it reads the v2 stream that
PR4's route will send behind `UNIFIED_RAG_PIPELINE`. The default stays `v1` in this PR, so the
client reads both protocols: v1 `content` frames keep working, and v2 events add a status line,
a draft state, citation chips and a Sources list. The flag flip is a separate step.

### Reading order

1. `streamFrames.ts`: one union over v2 events and v1 frames. A frame is tried as a v2 event
   first. The v2 schemas are strict, so a v1 frame that shares a `type` (`done`, `error`,
   `sources`) falls through to the lenient v1 schema instead of failing.
2. `deltaBatcher.ts`: keeps incoming deltas in a buffer and delivers them once per animation
   frame. Any non-delta frame flushes the buffer first, so ordering never changes.
3. `answerStream.ts`: the reducer for a v2 answer: `applyStreamEvent`, `failDraft`, `stopAnswer`.
   This is where the draft lifecycle lives.
4. `AssistantAnswer.tsx` and `ReflectionPeriodPopover.tsx`: the rendering, and the admin-only
   control that replaced the engine selector and badge (D20).
5. `packages/ui/src/utils/remark-citations.ts` and `markdown-content.tsx`: chips and the link
   policy, shared with the rest of the app's Markdown.

### 1. A streamed answer is a draft until the server says otherwise

A v2 answer is a draft from its first delta until `citations-final`. While it is a draft the
text shows `[1]` literally, links render as plain text, and a note under the answer says the
sources and links are checked when the answer finishes. This follows from the server's design:
citations are validated at the end of the stream (PR3), so a marker seen earlier may still be
removed. Showing a chip early would let a reader click through to a source the server has not
yet confirmed.

`citations-final` then does one of two things. It keeps the text and marks which numbers are
valid, or it carries `replaceText`, which replaces the whole draft in one update. An answer with
no valid citation arrives that way as an abstention, so no frame shows a mix of the two texts.
The client also intersects the valid numbers with the sources it was actually sent, so a
number the server never listed cannot become a chip.

Three endings leave a draft behind, and each is handled:

- A terminal `error` frame clears the draft text. The user sees a fixed message and a retry.
- A stream that ends before `citations-final` (a dropped connection) is treated the same way. The
  client throws after the loop, because a draft must never read as a complete answer.
- Stop keeps what has arrived, labelled "Stopped before its sources were checked: treat this
  as an unchecked draft". Nothing is cached or saved as final.

### 2. Chips and links only from validated data

`remarkCitations` runs on Markdown text nodes only, so a `[1]` inside a code span or a fenced
block stays as typed. With `valid: null` (a draft) every marker stays literal. With a set, a
valid number becomes a chip and any other marker is removed. A marker inside a link is left
alone, so a chip is never nested in an anchor.

The first design passed `onSelect` into the plugin. That failed at render: mdast `data` is
structured-cloned, and a function cannot be cloned. The plugin now only tags the node with a
`data-citation` number, and `MarkdownContent`'s `button` override reads it and calls the click
handler. The plugin takes `{valid, labelFor}` instead of the plan's `{valid, onSelect}`.

Links follow the same default-deny rule. A link is kept only when its exact URL appears in a
source sent that turn, and it is inert until `citations-final`. v2 sources are title-only (S4),
so the allow-list comes from URLs that appear in a source's title or locator, and is usually
empty. Most links in a v2 answer are therefore plain text, on purpose.

### 3. Server-confirmed, not optimistic

The chat follows the server-confirmed branch of `optimistic-ui.md`. The conversation list is
refetched only after the stream ends, through the existing `refetchAfterSave` and generation
counter, so the criterion-14 behavior is unchanged. What is new is that a v2 reload must carry
`answerVersion: 2` and the strict source shape, so `parseMessage` refuses a malformed row rather
than showing sources it cannot vouch for.

### 4. A bug found on the way: Stop sent the question again

The browser test for Stop found a defect that predates this PR. After Stop, the same question
was sent a second time. The Stop and Send buttons occupy the same position, so React reused one
DOM node for both. The abort re-render turned Stop into `type="submit"` before the click's default
action ran, and the browser submitted the form. Two changes fix it: distinct `key`s on the two
buttons, and `preventDefault` in Stop's handler. A regression assertion in the spec counts the
requests.

### 5. What PR4 has to match

- The request body carries both the v1 fields (`context`, `conversationId`) and the v2 fields
  (`scopeHint`, `threadId`), plus `periodKey` and `monthsBack` only for an admin who chose a
  period or opened a performance link. The route's request schema must accept them.
- A reloaded v2 turn needs `answerVersion: 2`, `sources: StreamSource[]` and optionally
  `validCitations`; without the last, every source number is treated as valid.

### PR5 review round 1: what changed and why

- **`done` is the save receipt.** The server persists the turn between `citations-final` and
  `done`, so a validated answer is not yet a saved one. The client now selects the thread and
  refetches only on a `done` whose ids match the stream's `meta`. If the stream ends earlier, the
  answer stays visible as "Not saved" with a fixed message, and no read is started that could
  replace the local exchange with a history that does not contain it.
- **One protocol per response.** An empty `sources` list is valid in v1 and v2, so it used to
  flip the stream to v2. It now decides nothing; the first frame that belongs to only one
  protocol does, and frames of the other are ignored. v1 frames are checked against their real
  shapes instead of one loose object.
- **A finalized answer is frozen.** Late deltas, sources, a second `citations-final` and late v1
  text change nothing.
- **Text and link policy switch together.** Parsing is throttled only while the answer is a draft.
  Before, a validated answer could render its old throttled text under the new policy for one
  throttle interval, which could show a live link the server had just replaced.
- **Links never come from a guess.** Only a whitespace-delimited token that is a complete http(s)
  URL registers; `(https://x.test/a)` or `https://x.test/a.` register nothing. The same rule now
  covers v1 and saved answers, using the source name only.
- **Meeting notes without a citation.** A catalog reply lists notes without citing one, so the
  citation check missed it. The server's `usesBsb` flag, read from `meta`, `done` and reloaded
  turns, joins the check. Round 2 corrected how the flag is read: PR5 first stripped `usesBsb`
  from `done` before validating it, but PR4's schema requires it, so every valid save receipt was
  rejected as "Not saved". The client now parses v2 events intact with PR4's own schema.
- **An open thread keeps its period.** The server uses the period a thread started with, so the
  control shows that read-only and the request no longer sends a period for a saved thread.

### PR5 and the reload

PR4's reload endpoint accepts `limit` up to 500 and returns one withdrawal verdict for the whole
response. PR5 reads a thread in a single `limit=500` call inside the one query function that backs
the cache, so the entry holds the whole thread from one fetch generation, every revalidation
re-reads (and re-redacts) it, and a thread that holds meeting notes is still evicted as a whole.
An earlier version followed the paging cursor across up to 10 pages. It was removed because a
multi-page read can mix answers from different moments and leave a partial thread when a later
page fails. Now a non-null `nextCursor` (a thread past 500 turns) only shows a line that says the
most recent messages are shown; the cursor is never followed.

Conversations from before the unified assistant send a `conversationId` without a `threadId`,
which the v2 route rejects. They open read-only: the composer is replaced by a short reason and a
"Continue in a new chat" action that starts a new unified thread with the same source hint and
period. The route's stable `legacy_conversation_read_only` 400 turns an open thread read-only the
same way.

status read and, since reload uses the same scope, hides stored answers that used notes. (While v1
lived it also skipped v1's BSB engine and made `/api/bsb/chat` answer as if there were no notes.)
It lives in the scope module, which PR6 kept when it deleted v1.

## PR6 · Retiring the old chatbot

PR6 is a deletion, and the owner's rule made it simple to state: the old engine is much less
capable, so it goes the moment the default flips to v2, with no soak and no v1 fallback. After it,
rollback is a revert or a Vercel rollback, not a flag (D19). The work is three questions: what
can go, what must stay, and what proves nothing broke.

### Reading order

1. `app/api/ai/unified-chat/route.ts`: the one handler. The v1 body (355 lines) is gone, and
   `_v2.ts` became the route file.
2. `lib/ai/rag/flags.ts`: the flag is gone; the kill switch is the only switch left.
3. `app/api/ai/unified-chat/conversations/[context]/[id]/route.ts`: reload still reads v1 rows.
4. `tests/api/unified-ai-chat-route.test.ts` and `-history-route.test.ts`: the surviving tests.
5. `e2e/integration/ai-knowledge-chat.spec.ts`: the real-stack spec, rewritten.

### 1. What can go: follow the references, not the names

The deleted files were `api/ai/chat/route.ts` (591 lines), `api/bsb/chat/route.ts` (108),
`hooks/useAIChat.ts` (422) and `lib/ai/unified-routing.ts` (21), plus the v1 half of the unified
route. The easy mistake is to stop there. Each deleted file imported helpers that nothing else
used, so a second pass searched for importers of every export those files pulled in:

| Left behind by the deletion | Why it was dead |
|---|---|
| `withTracedSpan`, `unwrapTraceError`, `traceUuid`, `traceNumber` | Only the old knowledge route wrapped spans and unwrapped errors; v2 records errors with `recordTraceException`. |
| `chatMessageSchema` | The old route's body schema; v2 has its own Zod object. |
| `RATE_LIMITS.aiChat` | A budget for a route that no longer exists (the rate-limit unit test borrowed it as a sample, so the test now uses `unifiedChat`). |
| `UNIFIED_RAG_PIPELINE` and `unifiedRagPipeline()` | The dispatch they controlled is gone. |

A search for `gpt-4o` found nothing in the chat path to remove: PR3's model fix had already moved
every chat call onto `AI_MODELS`, and `tests/lib/ai-model-ids.test.ts` scans the source for retired
ids. Acceptance criterion 15 was met by the deletion plus that standing guard, not by an edit.

### 2. What must stay, and why

Three things look removable and are not:

- **The kill switch.** `AI_BSB_GENERATION_DISABLED` is read inside `resolveRetrievalScope`, the one
  place a turn's meeting-note access is decided:

Source: apps/web/src/lib/ai/rag/scope.ts:41-47
```ts
function scopeFromFacts(facts: ScopeFacts): RetrievalScope {
  const includeBsb =
    !isBsbGenerationDisabled() &&
    isAiAdmin(facts.role) &&
    Boolean(facts.email) &&
    Boolean(facts.emailConfirmedAt) &&
    facts.userStatus === 'active';
```

  Deleting v1 could not touch it, but the only test that exercised the switch at the route level
  was in the deleted `bsb-chat-route.test.ts`. The scope unit test remained; PR6 added a route
  test that runs the real resolver for a super admin with the switch on and checks that the turn's
  scope has `includeBsb: false`.
- **Reading old conversations.** Turns saved before PR4 have `answer_version` 1 and keep their
  text in the old columns. The reload route still rebuilds them through `composeUnifiedAnswer`
  and rechecks a note reference live through `rehydrateBsbReference`, so those two small modules
  stay and say why in their comments:

Source: apps/web/src/lib/ai/unified-answer.ts:10-14
```ts
/**
 * Rebuilds a stored v1 turn (`answer_version` 1: separate knowledge, reflection and note columns)
 * on reload. PR6 retired the v1 route that wrote them, but the rows stay readable. New turns go
 * through `lib/ai/rag/reload.ts`.
 */
```

- **`/api/performance/insights/chat`.** The plan's open question Q4 defaulted to keep: the
  Insights page (`usePerformanceInsights`) still posts to it, and the unified route reaches the
  same library directly.

### 3. The one behaviour that is lost, on purpose

The v1 route could continue a pre-unified conversation: the client sent `conversationId`, and the
route imported it into a new thread. v2 never supported that, and with no v1 there is nothing to
fall back to. The route accepts the field only so that a client that still sends it next to a
`threadId` keeps working (it is ignored then). Alone, with no thread, it is rejected before the
route authenticates, with a `400` that carries the fixed code `legacy_conversation_read_only`, so
the client can offer "Continue in a new chat":

Source: apps/web/src/app/api/ai/unified-chat/route.ts:463-466
```ts
  const input = parsed.data;
  // Legacy (pre-unified) conversations are read-only (they stay readable); with a thread id the
  // field is ignored.
  if (input.conversationId && !input.threadId) return legacyConversationReadOnly();
```

Those conversations stay readable and listed. Sending a new message into one is the PR5 client's
job to avoid (start a new thread instead, using the code). Until it does, that path fails visibly
rather than silently routing to code that no longer exists.

### 4. Two Next.js and Windows traps

- A Next route file may export only handlers and a few config names, so `v2InputSchema`, which
  `_v2.ts` exported for its tests, became a private `inputSchema` when the handler moved into
  `route.ts`. No test imported it.
- Rewriting files with a script on Windows can turn LF into CRLF. `.gitattributes` normalizes what
  Git stores, but Biome checks the working tree, so the format check failed on files whose
  committed text was fine. The fix was one `sed` pass and a lesson: check line endings after any
  scripted edit.

### What PR6 did not touch

The `match_knowledge_embeddings` function and its generated type are now unused by application
code (only an RLS test that checks its privileges calls it). Dropping a database function is a
migration, which the append-only rule and the release gates treat separately, so it is a recorded
follow-up and not part of this PR.

