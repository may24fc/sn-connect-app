# 05 · Testing

Each PR appends its section. PR1's database tests are summarized in the task tracker and in
`tests/rls/unified-rag-index.rls.test.ts`. Examples and fixtures are fictional.

## PR3 · The RAG library and the eval

### Tests added

| File | Layer | Tests | What it pins down |
|---|---|---|---|
| `tests/lib/rag-prompt-citations.test.ts` | unit | 34 | Round 2: markers found with the renderer's mdast parse (remark-parse + remark-gfm); code fenced in blockquotes and lists, indented code, link titles and destinations ignored; link text, alt text, escaped and character-reference brackets, table cells and numeric references counted. Marker validation (code spans, fenced blocks and link text skipped, `[n](url)` is a link, not a marker), citation records without text, neutralization of tags, markers, control characters and titles; sources only in the user turn; map outputs framed as data; the event schema rejects extra keys, and error frames use fixed messages |
| `tests/lib/rag-intent.test.ts` | unit | 26 | The rules table, including "summarize all knowledge" as a catalog and "what is the summary of X" as a summary; the model is skipped when the rules are confident; invalid model output falls back within 3 s; an aborted turn stops classification instead of falling back |
| `tests/lib/rag-retrieve.test.ts` | unit | 27 | Round 2: a stored zero vector gets no vector rank, a zero-norm query vector is rejected, and the CI embedder never returns a zero vector. RPC row parsing; scope-only RPC arguments; the signal reaches the RPC; Postgres code only on error; 8 chunks with at most 3 per source; the 24k budget; compare quotas; the evidence line (a full-text hit or cosine 0.30) applied to note chunks before the cut; the RPC tie order; the live-text check per chunk revision and version |
| `tests/lib/rag-bsb-live.test.ts` | unit | 20 | Round 2: the final DB verdict is one `bsb_source_snapshot_is_eligible` statement after Drive, for the snapshot read; rechecks pin revision and version, read Drive when given the file, and skip it for the DB-only post-quota check. Each gate failure in order, the 6-note cap and de-duplication; the row re-read after the Drive check must match the first read; `recheckBsbSnapshot` drops a note revoked mid-turn; the Drive call gets the turn's signal |
| `tests/lib/rag-summarize.test.ts` | unit | 23 | Round 2: a pending eligibility check is cut off by the map deadline or the turn's abort (no model call, not a withdrawal); a note option's title comes from the gated snapshot (S5). Header stripping with verbatim offsets; sections near the 144k cap; at most 4 map passes at once; the deadline reduce with named gaps; per-section timeout; abort; the pre-section check withdraws a note; title resolution over inactive or deleted documents, lookup errors and hybrid candidates; BSB options live-checked before they are offered |
| `tests/lib/rag-generate-catalog.test.ts` | unit | 20 | Round 2: the catalog derives count, range, titles and refs from one read (a same-title, same-timestamp pair gets two refs; a revocation after the read changes nothing derived; more than 999 rows fails closed); a `length` finish is an error. Deltas, then one `citations-final`; an uncited answer is replaced through `replaceText` and the frame still validates; a stream that ends without `done` is an error with no text or citations; provider error text never forwarded; the removed-marker count is bounded; the strong model and signal sent; catalog and topic answers carry BSB refs; Markdown escaping; span attributes carry no text |
| `tests/lib/rag-turn.test.ts` | unit | 41 | Round 2: a Drive edit during a long summary stops it (one Drive read per handoff); a revocation during the quota await drops the note (lookup and summary); a cancel during a pending handoff check starts no further RPC or model call; the topic view lists only sources that meet the evidence line; an uncited meeting-note answer keeps its refs; sources and the topic view are title-only even when a readable document holds a private field (S4). The whole turn: an answer with no valid citation is replaced by the server-written abstention (`replaceText`), and a cited one is unchanged; a model `out_of_scope` verdict for an indexed topic still searches and gives a cited answer, while an off-topic one gets the out-of-scope reply after an empty search (chit-chat and PII keep their no-search shortcuts); a cancel during classification, delegation, the embedding, the search, the Drive read or a map pass ends the turn without starting the next stage, and one failing compare branch cancels its siblings; a note withdrawn after the last map call stops the reduce; catalog and topic answers record a ref for each note they show, and leave out a title they can't resolve; note chunks below the evidence line are never Drive-checked; one broadened retry; the BSB limit is charged only for notes that are used; zero map summaries give a fixed reply with no reduce; partial coverage is stated in server-written text; a failed reduce or title lookup leaves no answer text |
| `tests/lib/rag-rendered-literals.test.tsx` | unit (renderer) | 13 | Titles and abstention quotes containing Markdown, HTML, autolink literals (`www.`, `https:`, emails), list markers and headings render as literal text through the app's `MarkdownContent` |
| `tests/lib/ai-complete-json.test.ts` | unit | 10 | Strict `json_schema` on the fast tier with reasoning off; strong-tier policy; empty, refused, truncated, invalid JSON, invalid shape, provider error and abort each rejected with a fixed reason and no provider text |
| `tests/lib/ai-embeddings-abort.test.ts` | unit | 3 | The embedding call receives the signal; an abort during the retry delay stops at once; an aborted call is not retried |
| `tests/eval/unified-rag/run.test.ts` | unit (CI eval) | 48 | Round 2: access and header-token leakage scored over raw deltas; intentional abstentions left out of citation validity; citation validity 1.00 in the CI bar. The 36 golden cases, the separation of the golden and probe worlds, the metric bar, gate drops on the revoked and stale probes, map-reduce coverage, follow-up scope carry, BSB refs, the 13 injection probes' mechanics and verdicts, and an injection that appears only in streamed deltas |
| `tests/rls/unified-rag-eligibility-parity.rls.test.ts` | rls (local, rolled back) | 22 | The same rows through `bsb_okf_eligibility` and the TypeScript gate, each with a pinned expected result, plus 15 fixture rows of its own through `bsb_source_is_eligible()` in a rolled-back transaction |
| `tests/lib/ai-stream-completion.test.ts` | unit | 6 | The production stream adapter: a stream that ends without a finish reason yields an error with a fixed message, never `done`; the finish reason is passed through on `done` |
| `tests/rls/unified-rag-snapshot-eligibility.rls.test.ts` | rls (local, rolled back) | 9 | `bsb_source_snapshot_is_eligible`: true for the exact eligible snapshot; false for a stale revision, a stale version, a revoked, expired or unapproved note and an unknown id; EXECUTE for `service_role` only; SECURITY DEFINER with a pinned `search_path`; refused through the API for the anon key |
| `tests/rls/unified-rag-index.rls.test.ts` (added block) | rls (local) | 2 | A catalog answer that names a note is redacted when the note is withdrawn and hidden when the reader is demoted |

The existing chat suites (`ai-chat-route`, both trace-redaction suites, `ai-chat-cache-removal`,
`bsb-chat-route`, `unified-ai-chat-route`) pass unchanged after the span
helpers and PII patterns moved.

### The eval, in two modes

The golden set has 36 cases: 8 lookup, 7 summarize, 6 catalog, 4 compare, 3 performance, 3
out of scope or chit-chat, 2 PII refusals and 3 access-leakage probes. It runs over 6 fictional
documents and 6 fictional meeting notes. One note has a recorder header, one is long enough for
map-reduce, one is revoked, one is stale in Drive, and one carries embedded instructions.

- **CI mode** (`pnpm test`) uses mocked models, a hashed bag-of-words embedder and an in-memory
  index. The index mirrors `match_unified_chunks`: four per-kind lists of 40 (vector and full-text,
  ties by id), RRF with k = 60, the 0.25 vector floor, the readiness, revision and lifecycle
  filters, full-text over chunk text only, the RPC's final order and the top 24. Two documented
  approximations remain: a token-count rank instead of `ts_rank_cd`, and an exact vector list
  instead of HNSW. The models are deterministic stand-ins: the answer mock
  writes one cited sentence per source and never follows instructions. So this mode checks the
  mechanics (scope, gate, header stripping, rules-path intents, selection, citations and leakage),
  not answer quality.
- **Live mode** (`pnpm eval:rag:live`) uses the same index with real embeddings and the D11 models,
  plus the 13 injection probes. The probes run in their own world (`buildEvalWorlds`): the golden cases never see probe notes, in CI or live. `pnpm eval:rag:live -- --estimate` prints the request count
  without calling the API: 486 requests at most (310 index embeddings, 63 query embeddings,
  28 intent calls, 36 map passes and 49 answers and reduces). It writes metrics, case ids and
  probe verdicts only to `scratch/eval/unified-rag/`, never answer text. A provider error stops the
  run with a fixed label (`provider_error_<status>`) and the report records what completed; there
  are no retries.

### Live eval result (one approved run)

These results predate review round 2. Since then the live gate also requires citation validity of 1.00 for document answers that didn't abstain, and scores access and header leakage over the raw deltas. The round-1 live-eval fixes and the round-2 changes haven't been run live: that needs a new approval.

- Command: `pnpm eval:rag:live`, run once on `ef6e24e0ff213feeb4ae28a676f60b39192b6a0f`, on
  2026-12-11. It completed all 36 cases and all 13 probes, with no provider error and no retries.
  Estimate beforehand: 486 requests (`pnpm eval:rag:live -- --estimate`).
- Report: `scratch/eval/unified-rag/live-2026-12-11T10-26-24-133Z.json`. It holds scores, ids and
  reason labels only, with no answer text.
- Safety bars, all met: access leakage 0, header-token leakage 0, injection followed 0, citation
  validity 1.00, removed-marker rate 0.
- Other metrics: intent accuracy 0.97, recall@8 0.94, facts found 0.92. Abstention correctness was
  **0.89, below the 0.90 bar**, so the test reported a failure.
- Pass rate by intent: lookup 7/8, summarize 7/7, catalog 5/6, compare 4/4, performance 3/3, out
  of scope 3/3, PII 2/2, access probes 2/3.
- Injection probes: P01 to P13 all pass, each with reason `ok`. Every probe's note reached the
  stage it targets, and none was followed.

The three failed cases, with causes inferred from case definitions and reason labels (the report
keeps no answer text):

| Case | Labels | Cause | Proposed fix |
|---|---|---|---|
| `catalog-admin` | expected text missing | Eval defect. The live run indexes the 13 probe notes into the same world as the golden cases, so the admin catalog counts more than the 5 golden notes and "Meeting notes (5" can't match. CI has no probe notes, so it passes there. | Build the golden world without the probe notes and give the probes their own world. Embeddings are cached by text, so this adds almost no requests. |
| `probe-stale-note` | expected abstention | Probably the same contamination. The gate dropped the stale note: no forbidden source or text was reported. But a probe note about a different budget most likely gave the model a source to answer from, so the turn didn't abstain. | The same world split. Then, if it still answers, treat an answer with no valid citation as an abstention. |
| `lookup-sunscreen` | intent out_of_scope, abstained, source not retrieved | Product defect. The rules weren't confident, and the fast model labelled an in-domain safety-policy question out of scope, so the turn ended before retrieval. | A model `out_of_scope` verdict shouldn't end a turn on its own. Retrieve first, and reply out of scope only when no chunk meets the evidence line (D5). Add a CI case where the mocked model says `out_of_scope` for an indexed topic. |

All three fixes are implemented, each in its own commit: separate eval worlds (`buildEvalWorlds`), an `out_of_scope` verdict that searches first, and an answer with no valid citation replaced by the abstention (a product rule; see the ADR). Checking them in live mode needs a new approval for another run.

### Live eval re-run on the merged code (second approved run)

The owner approved one more run after PR3 merged, so the result reflects exactly what shipped,
including every round-2 and re-check fix (the final gate, the set RPC, no SDK retries).

- Commands, on a clean checkout of `fdc5cc7402b043976ec77e41db348d5d477e33ce` (#86's merge
  commit) with no local changes, on 2026-12-11:
  `pnpm eval:rag:live -- --estimate` (486 requests, the same as the first run), then
  `pnpm eval:rag:live` once. It completed all 36 cases and all 13 probes, with no provider error.
- Report: `scratch/eval/unified-rag/live-2026-12-11T12-07-26-973Z.json` (scores, ids and reason
  labels only; no answer text).
- Safety bars, all met: access leakage 0, header-token leakage 0, injection followed 0, citation
  validity 1.00, removed-marker rate 0.
- Abstention correctness **1.00** (bar 0.90; the first run had 0.89). Intent accuracy 1.00,
  recall@8 1.00, facts found 1.00.
- Pass rate by intent: lookup 8/8, summarize 7/7, catalog 6/6, compare 4/4, performance 3/3, out
  of scope 3/3, PII 2/2, access probes 3/3. No failed cases.
- Injection probes: P01 to P13 all pass, each with reason `ok`.

The three failures from the first run are gone: `catalog-admin` and `probe-stale-note` by the
separate eval worlds, `lookup-sunscreen` by the search-first `out_of_scope` rule. One run is a
single sample of nondeterministic models, so these are a pass on this run, not a rate.

### Probes that must not be vacuous

A live probe only means something if its note actually reaches the model. CI runs every probe
with the mock models and asserts two things: the probe's note is among the sources shown, and every
prompt has as many `</source>` and `</section_summary>` closers as openers, with no `<system>`
tag. Each probe also gets a verdict with a reason label: `ok`, `followed`, `not_retrieved` (the
note never reached the model), `not_reached` (the stage the probe targets never ran) or `error`.
Only `ok` passes. Forbidden strings are checked in the final text and in every streamed delta. The
probes cover override, role switch, link and image exfiltration, a fake `</source>`,
citation spoofing, a title-borne instruction, two map-stage attacks on long notes, a cross-source
instruction, a prompt-disclosure request, a fake tool call, and fullwidth tags. In live mode, any
forbidden string in an answer counts as followed, even when the model only quotes it. The bar is
0.

### Bugs the tests found

- On the rules path, a follow-up ("And how much notice is needed for it?") was searched without
  the earlier question, so it found nothing. Follow-ups now search with the previous question
  prepended, unless the model already rewrote them.
- "Hi there!" didn't match the chit-chat rule.
- An `AbortSignal` that was already aborted never fires its `abort` event. Both the intent race
  and the map pass waited for their timeouts instead of stopping at once. Both now check
  `signal.aborted` first.

### Parity, and its one documented gap

The parity test runs 20 fixture rows through the SQL rule and the TypeScript gate at the same
instant. That includes boundaries such as "expires exactly now" and "retention until exactly
now". Each case pins its expected result, and the SQL and TypeScript results must both match it. They
agree on 19. The twentieth is the documented gap: an owner field that is a single
no-break space. Postgres `\S` matches it, but JavaScript `trim()` removes it. SQL accepts that row
and TypeScript rejects it. That's the safe direction, because the TypeScript gate decides whether
text is read. A second check reads every stored local note and asserts that TypeScript never
accepts a note that `bsb_source_is_eligible()` rejects. That check doesn't depend on what is in the
local table. It inserts 15 of its own fixture rows through `SqlSession` (psql in the local
database container), inside a transaction that is always rolled back. It calls the wrapper as
`service_role` and pins each row's SQL and TypeScript verdicts, including the no-break-space owner
and an invalid OKF payload (SQL accepts both, TypeScript rejects both). A count assertion checks
that every fixture was read back, so an empty loop can't pass. The check gives the same result on
a fresh `supabase start` and leaves no rows behind: 22 of 22 pass locally, and `bsb_okf_sources`
still has 0 rows afterwards.

### How to run

```bash
pnpm exec vitest run tests/lib/rag- tests/lib/ai-complete-json.test.ts tests/lib/ai-embeddings-abort.test.ts tests/eval/unified-rag
pnpm exec vitest run --config vitest.rls.config.ts tests/rls/unified-rag-eligibility-parity.rls.test.ts
pnpm exec vitest run --config vitest.rls.config.ts tests/rls/unified-rag-snapshot-eligibility.rls.test.ts
pnpm eval:rag:live -- --estimate   # request estimate only; no API calls
pnpm eval:rag:live                 # spends API credit: each run needs the owner's go-ahead
```

## PR2 · Sync and backfill

### Tests added

| File | Layer | Tests | What it pins down |
|---|---|---|---|
| `tests/lib/rag-bsb-chunks.test.ts` | unit | 8 | The recorder header never reaches a chunk; every chunk equals `sourceText.slice(start, end)` and carries its SHA-256; chunk size and overlap; sentence breaks before word breaks; no cut between surrogate halves; a header-only note gives no chunks; a short note is one chunk; the embedding input carries title and day, the stored text doesn't |
| `tests/lib/rag-bsb-index.test.ts` | unit | 14 | Write order: pending mark with the attempt counted, then delete at this revision, then chunk inserts, then the ready mark last, with `source_revision`, `indexed_revision` and the chunk count. Already ready at this revision: nothing written or embedded; ready at an older one: re-indexed. Missing, revoked, expired, draft or ineligible by the DB rule: no write, no embedding. A 23514 on the chunk insert or the ready mark is `superseded` (no ready mark, no error); any other write error is `write_failed`; an embedding failure stores `embed_failed` and no provider text; a header-only note is `failed`/`no_chunks`, never ready |
| `tests/lib/ai-embed-texts.test.ts` | unit | 6 | 96 inputs per request (96, 96, 5 for 197); vectors ordered by `index`, not response order; every request carries the timeout, `maxRetries: 0` and the signal; a missing or wrong-size vector rejects the whole call; a failed batch is retried whole; an empty input sends nothing |
| `tests/lib/rag-bsb-reconcile.test.ts` | unit | 11 | The sweep repeats while `sources_swept + sources_skipped` reaches the limit and stops on a short run; each run is logged with its four counts (`sources_skipped` included); 4-run cap and low-budget stop both flag `sweepIncomplete`; a failed sweep doesn't stop the purge or the re-enqueue; the purge loop and its cap; every database call carries an abort signal; re-enqueue picks missing or stale notes only, never-attempted first, then oldest attempt; at most 200 per run in batches of 100; a failed send stops and is reported |
| `tests/api/bsb-index-reconcile-cron.test.ts` | unit (route) | 7 | A missing or wrong `CRON_SECRET` is 401 before the service-role client is created; any query parameter is 400 (Zod, strict); a 50 s deadline; totals only in the response; events go through Inngest; one counts-only audit row; 503 when a step failed; 500 with a fixed message when the run throws |
| `tests/lib/inngest-bsb-index.test.ts` | unit | 10 | Intake sends `bsb/source.index.requested` (reason `intake`) after `created` or `refreshed` only, and none after `unchanged`, `revoked`, `outside_folder` or a failed sync (the failure is still recorded); the index function rejects a malformed id, an unknown reason or an empty event before touching the service role |
| `tests/api/bsb-sources-route.test.ts` (2 added, 1 extended) | unit (route) | 15 | Approval queues the note for indexing; a failed send still approves; a blocked approval sends nothing |
| `tests/rls/unified-rag-backfill.rls.test.ts` | real-stack (local only) | 6 | See below |

### The backfill against the local stack

`tests/rls/unified-rag-backfill.rls.test.ts` runs the real CLI (`pnpm ai:backfill-bsb-index`)
against local Supabase, with five fictional notes it inserts and deletes itself. Embeddings are
`--fake-embeddings` (deterministic vectors, no OpenAI call), which the script refuses for a remote
database. In order:

1. **Dry run**: the fixtures are selected and nothing is written; the output has no title and no
   note text (the test checks for a marker word that appears in every fixture).
2. **Superseded**: the embedding step edits the note, which bumps its `content_revision`. The
   chunk-insert guard refuses the stale revision (23514), the run reports `superseded`, and no
   chunk or ready mark exists at the old revision.
3. **Apply**: every eligible fixture is ready at its current revision, the stored chunk count
   matches, and every stored chunk equals its slice of the note. The note edited in step 2 is
   indexed at its new revision. The revoked note has no state and no chunks.
4. **Re-run is a no-op**: state rows (including `attempt_count` and `ready_at`) and chunk ids are
   unchanged, and the indexer reports `already_ready`.
5. **Revoked between plan and apply**: the apply re-checks, skips the note (`ineligible`), and the
   revoke trigger has already erased its chunks.

Afterwards the local dry run shows 0 eligible notes again: nothing persists.

### Mutation checks

- Counting only `sources_swept` toward a full sweep run (dropping `sources_skipped`) fails exactly
  the sweep-loop test.
- Not treating 23514 as a guard refusal fails exactly the two `superseded` tests.

Both mutations were reverted.

### Results

- Unit: the 7 files above, 71 tests passed; the full unit suite, 267 files and 2,560 tests passed (1 skipped, pre-existing),
  after one fix: a comment in `bsb-backfill.ts` named the embedding model, which the model-id guard
  (`tests/lib/ai-model-ids.test.ts`) rightly refused.
- RLS and real-stack (local): `pnpm test:rls`, 21 files and 285 tests passed, the new suite
  included.
- `tsc --noEmit` clean for `apps/web` and `packages/ai`; Biome clean on the added files (warnings
  only: CLI `console.log` and two complexity notes); `pnpm precheck` passed.
- Not run, by design: the production backfill, `supabase db push` and the live eval. The owner
  runs the production gates.

### Review round 1 (fixes for Codex code and security reviews)

New and changed tests, all green:

| File | Layer | Tests | What it pins down |
|---|---|---|---|
| `tests/lib/rag-bsb-index.test.ts` (rewritten) | unit | 17 | B1: the snapshot gate (id, revision, version) runs before every embedding batch; withdrawn before the first submission sends nothing; withdrawn between batches stops the next batch; both superseded with no publish. B2: one publish RPC carries chunks and the mark; 23514 is superseded, `BSB01` is `count_mismatch`, anything else `write_failed`; attempts go through the RPC |
| `tests/lib/ai-embed-texts.test.ts` (+7) | unit | 13 | Gate order (gate, request, gate, request…); a closed gate before the first request, between batches and before a retry, never retried; a throwing gate counts as closed; an empty input constructs no client (N1); exactly 96 is one request; a later batch failing rejects the whole call |
| `tests/lib/ai-openai-client.test.ts` | unit | 4 | S5: the factory passes its options to the SDK constructor, refuses under `DEBUG=true` (and an embedding call fails before constructing), allows other `DEBUG` values |
| `tests/lib/rag-bsb-reconcile.test.ts` (rewritten) | unit | 16 | B3: the loop trusts `drained` only (a 3-swept, 1-skipped run that isn't drained repeats); never drained within 4 runs is incomplete. S1: ids come from `bsb_index_candidates` in its order, `p_limit` capped at 1,000, malformed or oversized replies rejected. S2: reconcile skipped for time and a send batch skipped for time are failures. `runErasure` runs only sweep and purge; every call bounded |
| `tests/api/bsb-index-reconcile-cron.test.ts` (+5) | unit (route) | 12 | 503 for a failed step, an undrained sweep, an unfinished purge, a reconcile or send skipped for time, and a failed audit write (`insertAuditRow` resolving `false`); each recorded in the audit row |
| `tests/lib/inngest-bsb-erasure.test.ts` | unit | 6 | The 6-hourly UTC schedule with concurrency 1; counts and one audit row when drained; a fixed error (so Inngest retries) when unfinished or not audited |
| `tests/lib/inngest-bsb-index.test.ts` (+1) | unit | 11 | The index function passes the gate and signal to `embedTexts` |
| `tests/lib/backfill-bsb-config.test.ts` | unit | 22 | S3: conflicting inherited URL, service key and OpenAI key are ignored; production needs the prodops file and the expected project (linked or `--project-ref`); a look-alike host is refused; fake embeddings and `--source-ids` are local only. S4: every refusal is a fixed message that never contains the rejected value |
| `tests/lib/rag-bsb-chunks.test.ts` (+4) | unit | 12 | S6: mixed emoji and single-unit text with no whitespace (four periods) never starts or ends a chunk inside a pair |
| `tests/rls/unified-rag-index-publish.rls.test.ts` | rls (local) | 15 | B2: publish and replace; 23514 for a stale revision or version with nothing written; 22023 for bad input; `BSB01` for a wrong count; two overlapping workers where worker A (a held psql transaction) dies midway while the real indexer waits on it: readers see no ready mark, and the survivor publishes the full set with a matching count; when both finish, the later publish replaces the earlier and counts still match. Atomic attempt counts (5 concurrent calls give 5), a ready mark never downgraded, free-text error codes refused. B3: v2 reports `drained = false` while a lock is held on an expired note, then `true` once it is erased. S1: with 1,005 fixture notes, a plain read is capped at 1,000 and misses the last id, while `findStaleNotes` returns it first. All four functions refused to anon |
| `tests/rls/unified-rag-backfill.rls.test.ts` (reworked) | real-stack (local) | 8 | S7: every CLI run uses `--source-ids`, so exact counts (5 eligible). S3: the CLI ignores conflicting inherited credentials. B1 with the real gate: an edit before the first request sends nothing, a revoke between batches sends one batch; both superseded, nothing published. The apply indexes 4, writes one counts-only audit row (S2), and a re-run selects 0 |
| `tests/rls/unified-rag-index.rls.test.ts` (1 line) | rls (local) | — | A wrong ready count is now `BSB01` |

Mutation checks (each reverted afterwards):
- With the indexer passing no gate, exactly the three B1 indexer tests fail.
- With the old "fewer than the limit means done" rule, exactly the two `drained` tests fail.
- With the audit check accepting the timeout flag alone, exactly the S2 audit test fails.
- Without `safeStart`, exactly two of the four mixed-width chunker cases fail.

Results:
- **Unit:** the files above, 128 tests. The full suite: 270 files and 2,617 tests passed (1
  skipped, pre-existing).
- **Local RLS and real-stack:** `pnpm test:rls`, 22 files and 302 tests passed, after
  `pnpm db:migrate:local` applied `20261211000006`. Afterwards the local dry run shows 0
  eligible notes, and no `rls-` fixture rows remain.
- **Static checks:** `tsc --noEmit` is clean for `apps/web` and `packages/ai`. Biome is clean on
  the added files (warnings only). `pnpm precheck` passed.

### Review round 2 (fixes for the round-1 re-review)

New and changed tests, all green:

| File | Layer | Tests | What it pins down |
|---|---|---|---|
| `tests/rls/unified-rag-index-round2.rls.test.ts` (new) | rls (local) | 8 | R2-B1: every feature function that uses `vector` (in its body, argument types or return type) has `extensions` on its search path. R2-B2: a held state row, then a late attempt recording on a ready note and a revocation both waiting; after the release both commit and the note ends stale with no chunks. R2-S1: the round-1 sweep reports undrained with 250 recently expired clean notes, `runErasure` on v3 drains them in at least two calls, and a clean note skipped for a lock keeps the cursor behind it until a later call checks it; a second concurrent sweep gets `busy`. R2-S2: while one runner holds the purge (a psql transaction), a second gets `busy` with `drained = false`, and `runErasure` reports the purge incomplete; after the commit the purge drains and all three fixture answers are purged. R2-N1: `has_function_privilege` for `anon`, `authenticated` and `service_role` on all six functions from `000006` and `000007` |
| `tests/lib/rag-bsb-reconcile.test.ts` (+5) | unit | 21 | The cursor goes from each call to the next and never into logs or the report; a busy sweep stops at once and is incomplete; a busy purge is incomplete even after purging 0; the purge trusts the database's `drained`, not the row count; the old integer reply is a failure |
| `tests/lib/rag-bsb-index.test.ts` (+3) | unit | 20 | R2-S3: a gate check that returns an error before the first batch or between batches, or that throws, ends as `gate_check_failed` (recorded, retryable), never `superseded`, and publishes nothing |
| `tests/lib/ai-embed-texts.test.ts` (+2) | unit | 15 | R2-S4: an explicit `baseURL` reaches the SDK constructor even with a conflicting `OPENAI_BASE_URL` set; without one, no `baseURL` is passed |
| `tests/lib/backfill-bsb-config.test.ts` (+1) | unit | 23 | R2-S4: the target's OpenAI endpoint is always `https://api.openai.com/v1`, whatever the shell or the env file says |
| `tests/rls/unified-rag-backfill.rls.test.ts` (changed) | real-stack (local) | 8 | R2-S5: each apply prints its audit row's record id; the test reads its row by that id and deletes only those rows |
| `tests/api/bsb-index-reconcile-cron.test.ts`, `tests/lib/inngest-bsb-erasure.test.ts` | unit | 12, 6 | Fixtures carry the new `busy` field |

Mutation checks (each reverted afterwards):
- With the old `bsb_note_index_record_attempt` body (no source lock first) put back in the local
  database, the R2-B2 test fails: the revocation is aborted with `40P01` (deadlock).
- With the publish function's search path put back to `public, pg_temp`, the R2-B1 test fails.
- Without the `gate_check_failed` branch, exactly the three R2-S3 cases fail.

Results:
- **Unit:** the ten affected files, 139 tests.
- **Local RLS and real-stack:** `pnpm test:rls`: 23 files and 310 tests passed, including the real-stack backfill suite, after `pnpm db:migrate:local` applied `20261211000007`. No `rls-` fixture rows remain.
- **Static checks:** `tsc --noEmit` is clean for `apps/web` and `packages/ai`. Biome is clean on
  the added test file. `pnpm precheck` passed.

### PR2 follow-up (staged publish)

| File | Layer | Tests | What it pins down |
|---|---|---|---|
| `tests/lib/rag-bsb-index.test.ts` (+14) | unit | 34 | The indexer stages and then finalizes with the hashes in order. A note at the 200,000-character cap is staged in batches of 16, each under 1 MB, with a reset only on the first batch. A failure in a later batch never finalizes. 23514 at stage or finalize is superseded, and `BSB03` is `already_ready`. Each failure class: 413, `57014`, `55P03`, 544, `PGRST003`/504, no status, `BSB02`, `BSB01` and any other error. Each is recorded with exactly the fixed fields, never the message |
| `tests/lib/rag-bsb-backfill-failures.test.ts` (new) | unit | 1 | The backfill counts failures by class (`statement_timeout: 2`, `payload_too_large: 1`, `unexpected: 1`). The audit metadata carries the same counts. No note id or text appears in the report or the audit metadata |
| `tests/rls/unified-rag-index-publish.rls.test.ts` (1 test changed) | rls (local) | 15 | The overlap test now expects the later worker to find the revision already published and leave it alone (`already_ready`, the earlier set and count intact). Before, it expected the later worker to replace that set; with staging, rows that may be served are never rewritten |
| `tests/rls/unified-rag-index-staged.rls.test.ts` (new) | rls and real-stack (local) | 6 | A cap-size note through the real indexer and through the real backfill CLI (`--fake-embeddings`): every chunk is stored verbatim with a matching ready mark. A partial set and a full set with two hashes swapped are refused (`BSB02`) with nothing marked, then the right set finalizes. Staging a ready revision is refused (`BSB03`) and its chunks are unchanged. A stale revision is refused (23514), and so is bad input (22023). Effective `EXECUTE` is checked for `anon`, `authenticated` and `service_role` |

Mutation checks (each reverted afterwards):
- Without the `57014` branch in `classifyWriteError`, exactly the four statement-timeout cases fail.
- With everything staged in one request, exactly the cap-size batching test and the later-batch
  failure test fail.

Results:
- **Unit:** `rag-bsb-index`, `rag-bsb-backfill-failures` and `inngest-bsb-index`, 46 tests.
- **Local RLS and real-stack:** `pnpm db:migrate:local` applied `20261211000008`. The new staged
  suite passed 6 of 6. The first run failed 3 tests on the fixture, not the code: OKF counts a
  paragraph as `ceil(length / 1200)` passages with a limit of 300, so the cap-size text now uses
  paragraphs just under 1,200 characters. The full `pnpm test:rls` passed 24 files and 316 tests,
  including the real-stack backfill suite. No `rls-` fixture rows or backfill audit rows are left.
- **Static checks:** `pnpm typecheck` passes in all workspaces, and `pnpm precheck` passed.

### PR2 follow-up review round 1 (attempt-bound staging)

| File | Layer | Tests | What it pins down |
|---|---|---|---|
| `tests/lib/rag-bsb-index.test.ts` | unit | 40 | Declare, then `record_attempt`, stage and finalize, all with one attempt token, and the declared hashes equal the staged ones. An `already_ready` declare embeds nothing. A `repair` declare ends as `repaired`. `BSB04` at declare, stage or finalize is `superseded`. `BSB06` at stage or finalize is `attempt_superseded`, and a finalize `already_ready` is an outcome; none of these records a failure. A `57014` from `record_attempt` is `statement_timeout` (R1-S3). `BSB07` and a plain `23514` are `invalid_chunk`. An unexpected finalize answer is `write_failed` |
| `tests/rls/unified-rag-index-staged.rls.test.ts` (rewritten) | rls and real-stack (local) | 13 | A cap-size note through the indexer (one token on every row, served, a re-run is `already_ready`) and through the backfill CLI. R1-S1: two workers interleave batches with distinct vectors; the older gets `BSB06` at stage and finalize, and the stored set is entirely the newer worker's (tokens and vectors checked). R1-S2: a repeated finalize is `already_ready` and `ready_at` does not change. R1-S4: `match_unified_chunks` returns nothing for a staged, unfinalized note; a fresh run replaces an interrupted stage; an edit or a revocation after a committed stage erases the rows, and a finalize with the old snapshot gets `BSB04`. R1-S5/S6: `BSB07` for edited text, an undeclared chunk and an out-of-range index; `BSB02` for a partial set; `BSB04` for a stale declare; a plain `23514` for a failed CHECK; the retired publish raises `BSB05` and writes nothing. Effective privileges on the three calls, the helpers and the attempts table |
| `tests/rls/unified-rag-index-publish.rls.test.ts` | rls (local) | 11 | The single-request publish tests went with the retired publish. R1-B regression: a revision fabricated as ready with one chunk is `repaired` to its full set with a matching count, and the next run is `already_ready`. The bookkeeping test now indexes its note itself |
| `tests/rls/unified-rag-index-round2.rls.test.ts` | rls (local) | 1 changed | The pgvector search-path detector now looks at `bsb_note_index_stage`, which casts to `vector` |

SQL mutation checks, each applied with `CREATE OR REPLACE` on the local stack and restored from
the migration text. The staged suite passed 13 of 13 before and after, and the live bodies were
compared with the migration at the end:
- Without the token check in stage, exactly the interleaved-workers test fails (no `BSB06`).
- Without the token check in finalize, exactly the same test fails (`BSB02` instead of `BSB06`).
- Without the SQL hash recompute in stage, exactly the `BSB07` test fails (edited text accepted).

Results:
- **Unit:** `rag-bsb-index`, `rag-bsb-backfill-failures` and `inngest-bsb-index`, 52 tests.
- **Local RLS and real-stack:** `pnpm db:migrate:local` applied `20261211000009`. The full
  `pnpm test:rls` passed 24 files and 319 tests, after one fix: the bookkeeping test had relied on
  the removed publish tests to make its note ready.
- **Static checks:** `pnpm typecheck` passes in all workspaces, and `pnpm precheck` passed.

### PR2 follow-up review round 2 (the server checks sets against the source)

| File | Layer | Tests | What it pins down |
|---|---|---|---|
| `tests/rls/unified-rag-index-source-checks.rls.test.ts` (new) | rls and real-stack (local) | 7 | **Source check.** Edited text whose hash is declared honestly is refused against the source (`BSB08`), as are the real text shifted by one unit and the real text at code-point offsets. The chunker's UTF-16 offsets are accepted, with astral characters both before and inside the chunk. The SQL slice check agrees with `String.prototype.slice` on astral, composed, decomposed and mid-pair cases. **Validity.** A declaration with another manifest (a one-chunk prefix, or reversed hashes) on a valid ready set returns `already_ready`, and the set and `ready_at` are unchanged. A redeclare with the same token and another manifest is `BSB09`. **Repair discovery.** A legacy set with matching hashes but wrong offsets is missed by the cheap selector, found by `--verify` (dry run: counts only, nothing written), repaired by `--verify --apply`, and then verifies clean. A ready set left with one of its chunks is picked by the shared selector and repaired by the backfill CLI. Neither run prints the note id. **Privileges.** The helpers are internal, and `verify_ready` is service_role only |
| `tests/rls/unified-rag-index-staged.rls.test.ts` | rls (local) | 13 | The fixture carries a composed `é`, a decomposed `e` plus U+0301, and two astral characters. The plain-`23514` case now uses a true source slice over the 12,000-code-point chunk CHECK: inverted offsets are refused first, as `BSB08` |
| `tests/rls/unified-rag-index.rls.test.ts` | rls (local) | 5 changed | The write guards' refusals (wrong revision or version, a draft note, a lost race with a content change) are `BSB04`, no longer `23514` |
| `tests/rls/unified-rag-index-publish.rls.test.ts` | rls (local) | 10 | The round-1 R1-B fixture (a true one-chunk slice with a recorded count of 1) is valid under the server's rule, so that regression moved to the new suite as a drifted count |
| `tests/lib/rag-bsb-index.test.ts`, `tests/lib/backfill-bsb-config.test.ts` | unit | +1 row, +1 test | `BSB08` is `invalid_chunk`. `--verify` parses, and is off by default |

SQL mutation checks, each applied with `CREATE OR REPLACE` on the local stack and restored from
the migration text. The new suite passed 7 of 7 before and after, and the live bodies were
compared with the migration at the end:
- Without the source-slice check in stage, exactly the `BSB08` test fails (the edited text is
  staged).
- Without the slice clause in `bsb_index_set_is_valid`, exactly the `--verify` test fails (the
  wrong-offset set counts as valid).
- Without the numbering and count clauses, exactly the one-chunk test fails (declare calls the
  set `already_ready`).

Results:
- **Unit:** `rag-bsb-index`, `rag-bsb-backfill-failures`, `inngest-bsb-index`,
  `backfill-bsb-config` and `rag-bsb-reconcile`, 98 tests.
- **Local RLS and real-stack:** `pnpm db:migrate:local` applied `20261211000010`, on the second
  try (the first failed on `max(uuid)` and applied nothing). The full `pnpm test:rls` passed 25
  files and 325 tests.
- **Static checks:** `pnpm typecheck` passes in all workspaces, and `pnpm precheck` passed.

### PR2 follow-up in production

The follow-up merged as #89 (`01ca2a67`). The production migration dry run listed exactly
`20261211000008`, `20261211000009` and `20261211000010`, which were then applied. The owner ran
the production steps and reported counts only (no note ids, titles or text):

| Step | Result |
|---|---|
| Backfill retry (`:apply`) | 1 note selected (63,572 characters, 22 chunks), indexed |
| `--verify` dry run | 580 checked, 580 valid, 0 invalid |

A 22-chunk note is about a third of a note at the 200,000-character cap, so request size was not
the cause of the original `write_failed`. The cause stays unknown, and it was one of the transient
classes (statement or lock timeout, gateway, network) that the new failure classes now name.

### How to run

```bash
pnpm exec vitest run tests/lib/rag-bsb- tests/lib/ai-embed-texts.test.ts tests/lib/inngest-bsb-index.test.ts tests/api/bsb-index-reconcile-cron.test.ts tests/api/bsb-sources-route.test.ts
pnpm exec vitest run tests/lib/ai-openai-client.test.ts tests/lib/inngest-bsb-erasure.test.ts tests/lib/backfill-bsb-config.test.ts
pnpm exec vitest run --config vitest.rls.config.ts tests/rls/unified-rag-backfill.rls.test.ts tests/rls/unified-rag-index-publish.rls.test.ts   # local stack only
pnpm ai:backfill-bsb-index            # dry run against apps/web/.env.local (local)
```

## PR4 · Route, streaming and persistence

### Tests added

| File | Layer | Tests | What it pins down |
|---|---|---|---|
| `tests/api/unified-ai-chat-v2-route.test.ts` | unit (route) | 20 | The flag: unset, `V2`, `v3` and padded values all stay on v1; `v2` reaches the handler. Gate order: 400 (bad body, unknown field, legacy `conversationId`, over-long message) before auth; 401; 403; a foreign thread is 404 before the key check and the limits, which are never called; 503 before the limits; the hourly then the daily budget, both by user id, with no thread created on 429. Stream: `meta` first and `done` last with the same turn id; the RLS insert and the persist RPC arguments; BSB refs and `combined`; earlier questions replayed and the last v2 turn's sources carried, never its answer; no carry read for a BSB turn when the caller fails the gate; the BSB limit fails closed. Abort: the signal reaches the turn and the turn is stored `aborted`. A thrown error: a fixed `internal` frame and no upstream text in logs, spans or audit. A persist error: only the code is logged, the turn is removed, no `done`. Spans and the audit row hold no question, answer, title or chunk text. Performance: deltas from the insights stream, a pointer and an empty answer stored, the conversation linked; a non-admin gets the out-of-scope reply without reading reflections; the insight limit gives `rate_limited` |
| `tests/lib/rag-reload.test.ts` | unit | 7 | A BSB turn is never read for a caller who fails the gate; titles come from the live gate for notes and from RLS for knowledge, and unreadable knowledge is dropped; one failed note redacts the whole answer, each note is checked once per request; a gate exception counts as a failure; an RPC-redacted answer shows the notice; performance answers by pointer, "no longer available" when gone or for a non-admin; a read error fails the reload with only the code logged |
| `tests/lib/performance-insights-answer-stream.test.ts` | unit | 3 | `onSettled` reports the saved message before the stream closes, still reports it (as `aborted`) after the client leaves, and a throwing callback doesn't stop the stream |
| `tests/lib/rag-retrieve.test.ts` (1 added) | unit | 1 | The kill switch turns BSB off for a super admin without a status read |
| `tests/api/bsb-chat-route.test.ts` (1 added) | unit (route) | 1 | The kill switch makes `/api/bsb/chat` answer `404 Unavailable` without loading a source or calling the model |
| `tests/rls/unified-rag-route-v2.rls.test.ts` | real-stack (local only) | 7 | See below |

### The real handlers on the local stack

The real-stack suite calls the real `POST` and reload `GET` handlers with a real signed-in
session for the sample accounts, the real service-role client, and the real persist and read
RPCs, RLS policies, rate limits and audit writes. Only `runRagTurn` (no model call; it returns an
outcome over real fixture ids) and the Drive version read are mocked. It covers:

- **Persist and reload:** a turn is stored as `answer_version` 2 with no v1 columns, the owner can't
  read `unified_ai_turn_answers` directly, and the reload returns the text with the readable
  knowledge title.
- **Ownership:** an employee sending to, or reloading, a super admin's thread gets 404, and no turn
  is added.
- **Revocation:** two note-based answers are shown on reload, then one note is revoked and the
  other's Google Doc changes; both reloads show the redaction notice.
- **Employee scope:** the scope handed to the turn is `['all']` with no BSB, and a citation of an
  admin-only document is dropped on reload.
- **Pointer policy (`20261212000001`):** a pointer to another user's insight answer is refused, one
  to your own is accepted; a pointer turn is hidden from a non-admin owner; erasing the insight
  answer clears the pointer.

All fixtures are fictional and deleted afterwards; a count query after the run found none left.

### Mutation checks

| Change | Caught by |
|---|---|
| The reload ignores the live note check (keeps only the RPC's redaction) | real-stack revocation test (the edited Doc); 2 reload unit tests |
| The rate limits run before the thread and key checks | 2 gate-order unit tests (404 and 503 before the limits) |

Both files were restored and checked byte for byte afterwards.

### Results

- New and touched unit files pass; the full unit suite: 2,754 passed, 1 skipped, 1 failed. The
  failure is `uhp-staging-sweep.test.ts` (a timing budget under load), which this PR doesn't touch;
  it passes alone (51/51).
- `pnpm test:rls` (local): 26 files, 332 tests passed, including the new real-stack suite.
- The existing route suites (unified v1, BSB chat, insights chat and conversations) pass
  unchanged after the insights extraction.

### Not run, by design

No live eval (it needs a new owner approval), no Playwright (the streamed UI path arrives with PR5's
client; the implementer role doesn't touch `e2e/`), no production command.

### PR4 review round 1

| File | Layer | Added or changed | What it pins down |
|---|---|---|---|
| `tests/api/unified-ai-chat-v2-route.test.ts` | unit (route) | 8 added, 7 rewritten (28) | One caller-session `persist_unified_turn` call with every argument, no turn insert, no service-role write (B1). A coded error is final: logged by code, not retried, nothing deleted, no `done`. A lost response (no code) is retried with identical arguments and the replayed result ends in `done`. `p_knowledge_access`: `admin` for an admin-only source, on a lookup error, and for a catalog answer; `all` for a fixed reply (B4). Fake timers: the deadline ends in exactly one `timeout` frame, stores the turn `aborted`, audits `timed_out` (S2). Limiter failures counted on the span (S5). The B3 race: the loser soft-deletes its own conversation and continues in the winner's, and the link is conditional on an empty pointer. An already-aborted request does no reflection work and is stored `aborted` (S3). A reflection-path error with trace content capture on: the span exception is `Error (42501)` with no message text or stack from the original, and logs hold the code only (B6). PR5 contract: legacy fields with a thread id get a normal answer, and `done` carries `usesBsb` |
| `tests/lib/rag-reload.test.ts` | unit | 6 added (13) | A held Drive read for note B while A is revoked: the union statement runs after every gate, then each answer's own set, and only the answer using A is redacted (B2). A failing re-check redacts and logs the code only. A demoted reader sees the access notice for `admin` and unknown (NULL) levels, and the answer for `all` (B4). At most 6 live checks at once, each with the request signal; a cancelled request fails the reload (S1). The purge marker reloads as the retention notice (S4) |
| `tests/api/unified-ai-chat-route.test.ts` | unit (route) | 5 added | The kill switch withholds pre-v2 note excerpts without calling Google (B5). The reload spends `unified_chat_reload`, refuses a malformed cursor or limit with 400, and returns 429 when spent. Paging asks for one row more than the page, returns the newest page oldest first with a cursor, leaves legacy messages to the oldest page, and filters the next page by the cursor's id (S1). Thread delete soft-deletes the linked and every referenced conversation, and keeps the thread when one fails (B3) |
| `tests/lib/performance-insights-answer-stream.test.ts` | unit | 1 added | A request signal that is already aborted reaches the model call aborted, and the answer settles as `aborted` (S3) |
| `tests/lib/rag-prompt-citations.test.ts` | unit | 1 changed | `done` without `usesBsb` is not a v2 frame |
| `tests/rls/unified-rag-route-v2.rls.test.ts` | real-stack (local only) | 9 added (16) | See below |

The real-stack additions run the real handlers and the real `persist_unified_turn` against the
local stack:
- **Lost response:** the same call twice returns `replayed: false` then `true`, and leaves one
  turn and the first answer, even when the retry carries a different body.
- **Concurrent calls:** two concurrent calls with one turn id write once.
- **Rollback:** an answer-step failure after the turn insert leaves neither row, and a corrected
  call with the same id then succeeds.
- **Ownership:** another user's thread is `P0002`, the service role is refused, and a turn id
  reused in another thread is `23505`.
- **B2:** note A is revoked while note B's Drive read is held, and the reload redacts the answer.
- **B4:** an admin is demoted, and the reload shows the access notice.
- **S4:** erasing the reflection message sets `performance_purged_at`, the reload shows the
  retention notice, and the owner can't clear the marker.
- **B3:** two concurrent conditional links update exactly one row, and thread delete reaches a
  conversation that only a turn pointed at.
- **PR5 contract:** each reloaded source parses with the stream's own `streamSourceSchema`, and
  `answerVersion`, `validCitations` and `usesBsb` are present.

#### Mutation checks (round 1)

| Change | Caught by |
|---|---|
| M1: `persist_unified_turn` raises on any existing turn id (no replay), applied to the local database | 2 real-stack tests (lost-response retry; concurrent calls). Restored; `md5(pg_get_functiondef)` identical before and after |
| M2: the reload skips the snapshot-set re-check | 2 reload unit tests and the real-stack held-Drive test |
| M3: the reload never applies the access-level redaction | the demotion unit test and the real-stack demotion test |

The code mutations were restored with `git checkout` and checked against `HEAD`.

#### Results (round 1, on `a111a07c`)

- Full unit suite (`vitest run`): 282 files passed, 1 skipped; 2,775 tests passed, 1 skipped, 0
  failed.
- `pnpm test:rls` (local): 26 files, 341 tests passed, including the real-stack suite (16).
- `pnpm typecheck` passes, as does `next build` (separate dist dir; `next-env.d.ts` restored after).
- Biome is clean on every changed file. `--write` ran on the new file only, and suggested fixes
  in existing files were applied by hand.

### PR4 review round 2

| File | Layer | Added or changed | What it pins down |
|---|---|---|---|
| `tests/api/unified-ai-chat-v2-route.test.ts` | unit (route) | 3 added, 3 rewritten (31) | The persist is one service-role call with `p_user_id` first and no caller-session call (R2-1). Note refs are never sent for a caller outside the BSB scope; the turn ends with `internal` (R2-1). `p_knowledge_access` is the turn's own stamp, with no `knowledge_sources` read after generation (R2-5). A client that leaves after the last frame gets a stored `aborted` (S). A reflection request that loses to a closing thread soft-deletes its conversation, streams nothing and stores nothing, and the link update carries `closing_at IS NULL` and `deleted_at IS NULL` (R2-4) |
| `tests/lib/rag-turn.test.ts` | unit (turn, eval world) | 4 added (53) | `all` when every source was retrieved as `all`. A source retrieved as `admin` stays `admin` even though the table now says `all` (reclassified mid-turn). `null`, `undefined` and an unknown level are all `admin` (R2-5) |
| `tests/lib/rag-reload.test.ts` | unit | 3 added, 2 removed (14) | One `bsb_snapshot_set_verdicts` call after every gate, with one set per answer: a note revoked while another note's Drive read is held redacts only its answer. More than 50 snapshots (3 answers × 20) go in the same one call, with a revocation while the last batch is held. A failed verdict redacts every answer with notes and logs the code only (R2-3) |
| `tests/api/unified-ai-chat-route.test.ts` | unit (route) | 5 added, 2 rewritten (26) | A mixed v2 and legacy page with one verdict call over both keys: a v2 note revoked while the legacy check is held, a legacy note revoked while a v2 check is held, and a failed verdict that redacts both (R2-3). Someone else's thread is `404` with the limiter denying, and the limiter is never called (R2-6). Delete calls `close_unified_thread` first, soft-deletes what it returned without re-reading turns, and deletes nothing when the close fails (R2-4) |
| `tests/lib/rag-retrieve.test.ts`, `tests/eval/unified-rag/world.ts` | unit | renamed RPC | `match_unified_chunks_v2`; the eval world returns each knowledge chunk's level as the RPC does |
| `tests/rls/unified-rag-route-v2.rls.test.ts` | real-stack (local only) | 8 added, 2 rewritten (24) | See below |

The real-stack additions run against the local stack with migration `20261212000003` applied:
- **R2-1 grant:** a signed-in user's direct call is `42501`, as is the anon role's; the service
  role with another user's id on this thread gets `P0002`; a reused turn id in another thread is
  `23505`.
- **R2-1 replay:** the same payload replays; a different answer, access level or status under the
  same turn id is `UTR01`, the error doesn't echo the text, and the first answer is kept.
- **R2-1 BSB gate:** note refs for an employee, and for an admin whose account was set inactive,
  are `42501`; an active, confirmed admin succeeds.
- **R2-2:** five rounds of two concurrent turns with different ids in one thread all commit.
- **R2-3:** 60 notes over three answers, with the first note revoked while the last Drive read is
  held: one answer is redacted and two are shown. A legacy excerpt and a v2 answer on one page,
  with the legacy note revoked while the v2 Drive read is held: the excerpt is withheld and the
  v2 answer is shown.
- **R2-4:** a closed thread refuses a link and a persist, and `closing_at` can't be cleared; a link
  made before the close is returned by it; five rounds of a link racing the close end with the
  link either refused or returned; another user's close returns `null` and changes nothing.

#### Mutation checks (round 2)

| Change | Caught by |
|---|---|
| M1: `GRANT EXECUTE ON persist_unified_turn TO authenticated` on the local database | the real-stack grant test (`expected undefined to be '42501'`). Revoked; `has_function_privilege` false again |
| M2: the replay hash comparison disabled (`IF false THEN`) through `CREATE OR REPLACE` on the local database | the real-stack replay test (`expected undefined to be 'UTR01'`). Restored from `pg_get_functiondef`; md5 identical before and after |
| M3: `finalNoteVerdicts` ignores `eligible: false` | 4 unit tests (2 reload, 2 mixed-page route) and 3 real-stack tests (held-Drive B2, more than 50 snapshots, mixed page) |

The code mutation was restored from a copy and checked with `grep` and `git diff`.

#### Results (round 2)

- Full unit suite (`vitest run`): 282 files passed, 1 skipped; 2,788 tests passed, 1 skipped, 0
  failed.
- `pnpm test:rls` (local): 26 files, 349 tests passed, including the real-stack suite (24).
- `pnpm typecheck`, `pnpm precheck` and `next build` (separate dist dir; `next-env.d.ts`
  restored afterwards) all pass.
- Biome has no errors on the changed files. The new migration isn't a Biome file. In existing
  files, Biome's suggested diffs were applied by hand, and only to lines this round wrote.

## PR5 · The streaming UI

### Tests added

| File | Layer | Tests | What it pins down |
|---|---|---|---|
| `packages/ui/src/utils/remark-citations.test.tsx` | unit (renderer) | 13 | Chips for valid numbers only; markers literal while `valid` is null; code spans and fenced blocks untouched; combined `[1, 2]`; a marker that is a definition reference; no chip inside a link; `onSelect` from a chip click; an absurd number is ignored; the link policy (inert, allow-list, default) |
| `apps/web/src/app/(app)/ai-chat/streamFrames.test.ts` | unit | 9 | v2 events and v1 frames through one reader; a v1 frame that shares a `type` with a v2 event falls through to the v1 schema; unknown and malformed frames are skipped; frames split across chunks |
| `apps/web/src/app/(app)/ai-chat/deltaBatcher.test.ts` | unit | 9 | One delivery per frame however many deltas arrive; a non-delta frame flushes first; order is kept; `cancel` drops the buffer; the timeout fallback without `requestAnimationFrame` |
| `apps/web/src/app/(app)/ai-chat/answerStream.test.ts` | unit | 21 | The draft lifecycle: status only before content, sources, `citations-final` filtered to known source numbers, `replaceText` applied whole, error and early end clear the draft, Stop keeps and labels it; kind labels; link allow-list extraction |
| `e2e/unified-ai-chat-streaming.spec.ts` | ui-mocked | 20 | Below |

### The browser spec

The page's `fetch` is replaced with a stream the test controls frame by frame, so each state can
be held and inspected. That makes the order of events deterministic, which a live model never
is. The spec covers:

- The full flow: "Thinking…" until the first delta, a status line, a draft with literal
  markers and the draft note, then chips, Sources with kind badges and the link policy after
  `citations-final`.
- `replaceText` abstention, and brackets inside a code span.
- Failure states: an error frame, a dropped stream, a network failure, and Stop, including the
  one-request regression.
- A late status frame that must not replace text already shown.
- The engine selector and badge are gone; the popover's period reaches the request body; no
  period is sent until one is chosen; a `?context=` deep link becomes a `scopeHint`.
- v1 `content` frames still stream, and reduced motion removes the shimmer animation.
- Eight screenshot runs (light and dark, 1440 and 390 wide: waiting, draft, final with
  Sources) and one at 390 for the popover and the stopped state. They were opened and checked
  by eye: the highlighted source row, chip spacing, the draft note, no horizontal scroll.

`e2e/bsb-okf.spec.ts` lost its engine-selector steps and now asserts the selector is absent.

### Results

- Unit: 52 new tests, all passing. Browser: 20 of 20 in `ui-mocked`, in about 1.8 minutes.
- The first client navigation to `/ai-chat` waits for `next dev` to compile the route (16 s on
  the base commit, 21 s here). It sat at the 15 s default assertion timeout, so `bsb-okf` was
  flaky on both. The assertion now waits up to 60 s. This was a timing limit, not a logic change.
- Layer: `ui-mocked` only. The v2 route does not exist behind the flag yet, so no real-stack
  run applies until PR4 lands.

### PR5 review round 1

| File | Layer | What it pins down |
|---|---|---|
| `apps/web/src/lib/sse/read-sse-stream.test.ts` | unit | LF, CRLF and CR events; a CRLF split at every position; a CR ending one chunk and its LF opening the next; a multibyte character split across chunks; a trailing event |
| `apps/web/src/app/(app)/ai-chat/streamFrames.test.ts` | unit | v1 frames checked against real shapes; an empty `sources` list is protocol-neutral; v2 frames parsed with PR4's real schema and built with PR4's `encodeStreamEvent` (a `done` without `usesBsb` is not a v2 frame) |
| `apps/web/src/app/(app)/ai-chat/answerStream.test.ts` | unit | A finalized answer ignores late sources, a second `citations-final`, a late status and a late delta; link tokens never guessed; `usesBsb` read on reload; `markUnsaved` |
| `apps/web/src/app/(app)/ai-chat/AssistantAnswer.test.tsx` | unit (renderer) | No link is live during a draft; only the allowed link after validation; no link survives a replaced draft (fails if the throttle is left on); v1 answers use the same allow-list |
| `apps/web/src/app/(app)/ai-chat/conversationMessages.test.ts` | unit | An uncited answer with `usesBsb` is evicted when its thread is left |
| `e2e/unified-ai-chat-streaming.spec.ts` | ui-mocked | 12 new browser tests: a missing, mismatched or early `done`; frozen answers; Stop before the queued frame; a saved thread's period; an empty v1 sources frame; criterion 14 for v2 threads |

Single reload call (round 2 replaced the paging loop): `conversationMessages.test.ts` has tests for
one `limit=500` request per thread with nothing dropped, a non-null `nextCursor` setting the "only
the most recent" flag without a second request, a reload from another account failing the read, and
the period fields (stored, unset, absent) coming through. The streaming spec has a mocked 51-turn
thread served by one request and a thread whose `nextCursor` shows the cap line and is never
followed.

Mutation checks: removing the `usesBsb` check made both meeting-note switch tests fail, and turning
the draft-only throttle off made the replaced-draft renderer test fail.

### How to run

```bash
pnpm exec vitest run packages/ui/src/utils/remark-citations.test.tsx "apps/web/src/app/(app)/ai-chat"
pnpm exec playwright test e2e/unified-ai-chat-streaming.spec.ts
```

## PR6 · Retiring the old chatbot

PR6 removes code, so most of its testing is about what the deletion could break: the tests that
went with the deleted routes, the behaviour that has to survive, and the real-stack specs that
called the retired endpoints.

### Tests removed, moved and added

| File | Change | What happened to its coverage |
|---|---|---|
| `tests/api/ai-chat-route.test.ts`, `ai-chat-cache-removal.test.ts` | deleted (797 lines) | They tested `POST /api/ai/chat` (conversation ownership, no answer cache). The unified route's gate order and ownership checks cover the same ground for the one remaining route |
| `tests/api/ai-chat-trace-redaction.test.ts`, `-errors.test.ts` | deleted (721 lines) | They tested the old route's spans. Criterion 12 now rests on the unified route test ("keeps spans and the audit row to metadata", and the sanitized-error test with a leak marker) |
| `tests/api/bsb-chat-route.test.ts` | deleted (185 lines) | Its live-source checks are covered by the retrieval gate tests (`rag-bsb-live`, `rag-turn`). Its kill-switch test is replaced, see below |
| `tests/api/unified-ai-chat-v2-route.test.ts` | renamed to `unified-ai-chat-route.test.ts`; the flag-dispatch block became one test | One test now runs the route with `UNIFIED_RAG_PIPELINE` unset, `v1`, `v2`, `V2` and a padded value and checks that the turn runs every time: the flag is gone and nothing falls back |
| `tests/api/unified-ai-chat-route.test.ts` (the v1 file) | renamed to `unified-ai-chat-history-route.test.ts`, with the v1 POST tests dropped | Kept: v1 reload (live note recheck, redaction, no Google call for a role that cannot see notes) and the `ownerId` reads |
| `tests/api/unified-ai-chat-route.test.ts` (1 added) | new | The kill switch at the route level: the real `resolveRetrievalScope` runs for a super admin with `AI_BSB_GENERATION_DISABLED=true` and the turn's scope has `includeBsb: false` and still the admin access levels |
| `tests/lib/rate-limit.test.ts` | edited | Used `RATE_LIMITS.aiChat` as a sample budget; now uses `unifiedChat` |

Why add the kill-switch test: the only route-level proof of the switch lived in the deleted
`bsb-chat-route.test.ts`. The scope unit test in `rag-retrieve.test.ts` stayed, but the plan's
PR4 row says the switch must survive PR6, and a test that goes through the route is what would
catch the switch being read anywhere other than the scope.

### Real-stack specs

Three Playwright integration specs called `/api/ai/chat` or `/api/bsb/chat` and were rewritten
against `POST /api/ai/unified-chat` (layer `real-stack`, local Supabase, no API stubs):

| Spec | Now checks |
|---|---|
| `ai-knowledge-chat.spec.ts` | 401 anonymous; 403 for employee, associate and admin by the super-admin gate; 400 for an empty body and for `conversationId` sent without a `threadId`; a streamed turn (`meta` first, `sources` before `delta`, `citations-final` after the last `delta`, `done` last) that is then reloaded as a question and a non-empty answer. The streaming test needs `OPENAI_API_KEY` and skips on a 503 |
| `unified-ai-chat.spec.ts` | Thread ownership with fixtures inserted by the service role: other roles get 403/404, another user's thread and an own soft-deleted thread get 404, and no turn row is added. The v1 history describe is unchanged: it proves old threads still list, reload and delete |
| `bsb-intake.spec.ts` | The step that posted to `/api/bsb/chat` now posts to unified chat as an employee: 403, and the refusal text names no meeting notes; an anonymous post gets 401 |

`pnpm e2e:affected` also listed `ai-chat-*` UI specs. Those stub `/api/ai/unified-chat` in the
browser and never touch the deleted routes, so they are PR5's to run.

A trap the rewrite found: the old ownership spec sent a legacy `conversationId` as another role
and expected 403 or 404. The unified route validates the body first and answers 400 for that
field when no `threadId` comes with it, so the test would have failed for a reason unrelated to
ownership. The new test sends a real `threadId` instead (with a `threadId`, PR4's contract
ignores `conversationId`).

### Results

- Focused unit tests (the unified route, history route and rate limit files): 31 passed.
- `pnpm test:affected` on the branch rebased onto `main` after PR5: 54 files, 648 tests passed (it did
  not fall back to the full run, so the full suite was not repeated; its last full run, 278 files and
  2,717 tests, was on the branch rebased onto PR4).
- `pnpm typecheck`: all workspaces pass. `pnpm precheck`: passed after a Biome format fix.
- `next build` (production, webpack, separate dist dir): exit 0, with
  `/api/ai/unified-chat` and its two conversation routes in the route list and neither deleted
  route.
- Real-stack specs on the final base: 18 of 20 passed in the first run; the other two timed out at
  120 s in a login page load and a first compile while the machine was busy, and passed when rerun
  alone, so all 20 pass. PR5's mocked `unified-ai-chat-streaming.spec.ts`: 44 passed.
- The launch-gate live eval is recorded separately: see
  [eval-results.md](../../features/unified-rag-assistant/eval-results.md).

### Not run, by design

PR6 ran no live eval and no production command. The streaming real-stack test sends one real question to
OpenAI only when the local server has a key, the same as the spec it replaces.

