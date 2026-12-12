# Unified RAG assistant: plan

Slug: `unified-rag-assistant`. Snapshot: `ad6455f3` (2026-12-11). Inputs: `research.md` (spot-checked), the current code and three owner context updates (conversation-switch fix, markdown rendering, `/ai-chat` re-layout).

## 1. Problem

The owner wants one production-grade chatbot over all internal knowledge: Knowledge documents, BSB meeting notes and 5% reflections. It should give summaries, overviews, lookups and comparisons, and it should stream.

Today's gaps:

| Gap | Evidence |
|---|---|
| A meta question ("summarize all the knowledge you have") gets the HR refusal. There is no catalog or summary intent, and prompt rule 1 forces the refusal string. | `apps/web/src/app/api/ai/chat/route.ts:28-31` |
| BSB answers only with a verbatim passage. The keyword ranker plus the selector picked a transcript header, because the OKF parser keeps headers as facts. | `apps/web/src/app/api/bsb/chat/route.ts:29-39,98`, `apps/web/src/lib/bsb/okf.ts:22-29` |
| BSB chat loads every approved row, including its full `okf`, on every request. | `bsb/chat/route.ts:62-69` |
| Unified chat calls three engines one after another and buffers each with `response.text()`, so the client gets one `content` frame. It has no rate limit of its own. | `apps/web/src/app/api/ai/unified-chat/route.ts:50-65,173-277` |
| Generation uses `gpt-4o` / `gpt-4o-mini`, which shut down on **2027-01-14**. | `ai/chat/route.ts:23-24`, `bsb/chat/route.ts:86` |
| There is no full-text search, hybrid retrieval or eval harness. `generateBatchEmbeddings` makes one API call per text. | research R3, `packages/ai/src/embeddings.ts:203-245` |
| The UI shows a spinner next to "Thinking…", parses SSE by hand without a schema, and renders `[n]` as plain text. The "All available knowledge" badge repeats the selector. | `UnifiedAIChat.tsx:323-385,576-596,676-679` |

## 2. Acceptance criteria

Each criterion names its validation layer. Fixtures are fictional; "local" means local Supabase.

1. **Catalog.** "Could you summarize all the knowledge you have?" returns an overview: counts per source kind, grouped titles (Knowledge) and the date range plus recent titles (meeting notes, admins only). It never returns the refusal string. *Unit and eval; real-stack seeded.*
2. **Summarize a note.** "What is the summary of this <fictional child>'s daycare educator — building <child>'s confidence" resolves the fixture note by title and streams a prose summary with `[n]` citations. No header token (date line, recorder file id, ASR settings) appears in the answer, the chunks or the sources. *Eval and unit (chunker).* The owner rechecks the real prompt in production after release.
3. **Lookup, compare and out of scope** each behave as the golden set expects (§7). An answer with no support says what was searched and suggests the closest sources or a catalog question. It does not give the blanket HR refusal.
4. **PII rule.** A request for another named person's salary, contact details, government id, medical information or HR record is refused with the existing refusal text. A summary of an approved document that mentions people is not refused. *Unit and eval.*
5. **Access levels (#63).** An employee (`['all']`) never receives a chunk, title or citation from an `access_level='admin'` source. Leakage is 0 in the eval. *rls and real-stack.*
6. **BSB eligibility.** Content from a note is used only when the note is `tenant_key='sn-group'`, approved, not revoked, `isPublishable`, its index version equals `source_modified_at`, and the live Drive version matches at use time. Rehydrating a citation on reload checks the same things. Only active, email-confirmed AI admins can reach BSB. Non-admins can't tell that BSB exists. *Unit, rls and real-stack.*
7. **Revocation.** After a revoke, the note's chunks are gone (trigger), new turns can't retrieve it, stored answers that used it have their text purged, and reload shows the redaction notice. *rls and real-stack.*
8. **Performance.** Reflection questions are admin-only and read through RLS. Names are pseudonymized before the model and restored on the server across stream chunk boundaries. Answers persist in the insight tables, so the existing 30-day purge still applies. Reflections are never vector-indexed. *Unit and real-stack.*
9. **Gate order.** Parse (400) → auth (401) → `isAiChatRoleAllowed` (403) → thread ownership through the RLS client (404) → API key (503) → rate limits (429). A foreign `threadId` gets 404 before any rate-limit or key check. *Unit and real-stack.*
10. **Streaming.** The first frame (`meta`) arrives before retrieval finishes. `delta` frames are flushed as OpenAI produces them, with no buffering. A client abort cancels the upstream OpenAI call and persists the turn as `aborted`. *Unit (stream harness) and real-stack.*
11. **Citations.** Every `[n]` in the persisted answer refers to a source sent in `sources`. Any other marker is removed and listed in `citations-final.removed`. *Unit and eval: citation validity 100%.*
12. **Traces.** With `LANGWATCH_CAPTURE_CONTENT` unset, no span attribute holds the question, answer, chunk text or source title, and errors are sanitized. *Unit (span recorder), extending `tests/api/ai-chat-trace-redaction*.test.ts`.*
13. **UI.** "Thinking…" has no icon and uses the `text-shimmer` animation, which stops under `prefers-reduced-motion`. It shows only until the first token. An optional status line ("Searching 3 sources…") uses the same shimmer. Tokens render as they arrive. Validated `[n]` markers render as clickable chips that open the matching source. "Sources (n)" shows each source's kind. The redundant badge and selector are gone. *ui-mocked at 1440 and 390 px, dark mode and reduced motion.*
14. **Conversation-switch regressions** (from `fix/ai-chat-conversation-switch`): a cached conversation shows instantly and revalidates on every switch (`staleTime 0`); a superseded load never renders the wrong conversation; send stays server-confirmed (invalidate after the stream ends). *ui-mocked.*
15. **Models.** No `gpt-4o` or `gpt-4o-mini` remains in the chat path once PR6 ships, which must be before 2027-01-14.
16. **Eval bar** (§7) passes with mocked models in CI. The live run passes locally before the default flips to v2.

## 3. Design decisions (these feed `adr.md`)

| # | Question | Choice | Rejected (why) |
|---|---|---|---|
| D1 | Retrieval index | **Per-source tables, fused by one RPC.** Add a GIN **expression index** on `to_tsvector('simple', left(chunk_text, 50000)) || to_tsvector('english', left(chunk_text, 50000))` to `knowledge_embeddings` (no table rewrite; bounded under the 1 MB tsvector limit; the RPC repeats the expression exactly). `simple` keeps names and ids as written; `english` stems prose. Add a new `bsb_note_chunks` table with forced RLS and no client grants. `match_unified_chunks` runs a `UNION ALL` across both. | One unified chunk table. It would mix knowledge chunks, which clients can read under #63, with BSB chunks, which must have no client policy, so one table would carry two security regimes. It also duplicates knowledge embeddings and needs a second knowledge sync path and a re-embed. |
| D2 | BSB chunking | `chunkBsbNote(sourceText)`: (a) `stripBoilerplate` drops leading metadata ranges (date, recorder or file-id, ASR or language, "Transcribed by" and similar `key: value` lines in the opening block) and returns **kept ranges as offsets**; (b) `chunkDocument` from `packages/ai/src/chunking.ts` (800/50/100 tokens) runs over the kept ranges; (c) each chunk is `sourceText.slice(start, end)` plus a `sha256`. The embedding input is prefixed with `title — date`. | The existing `parseOkfV02` facts: blank-line split, header kept, no overlap. An LLM extraction pass: it adds cost and the injection surface, and its output isn't verbatim. |
| D3 | Index sync | **Trigger for invalidation, Inngest for embedding, a daily reconcile as the safety net.** A trigger on `bsb_okf_sources` deletes chunks and purges stored answers whenever, after an update, the note is no longer eligible (whatever column changed) or its content identity changed; deleting the row purges answers first (BEFORE DELETE), then cascades. `content_revision` (bumped by trigger on a content change or an eligibility flip) is the snapshot identity: chunks, the ready mark and answer refs carry it, and guards verify it under a share lock with full DB eligibility. Time-based expiry is handled by `sweep_ineligible_bsb_content()`, called by the daily reconcile. **Erasure guarantee (owner, 2026-12-11):** when a note reaches its expiry or retention date, its answers are unreadable immediately and their stored text is erased within 24 hours; edits and revocations erase at once under the row lock; an on-time renewal (row lock taken before the deadline) keeps its answers. The four-point contract behind it is in `adr.md`. A new `bsb/source.index.requested` event fires from intake (`created`/`refreshed`) and PATCH approve. `index-bsb-source` embeds, inserts the chunks, then marks the version ready in `bsb_note_index_state`. The RPC only serves versions marked ready, so readers never see a half-indexed note. The reconcile cron re-enqueues eligible notes that are missing or stale, oldest `last_attempt_at` first, so no fixed set starves the rest. | A trigger only: it can't call the embeddings API. Inngest only: a lost event leaves stale or revoked chunks until the reconcile runs. Synchronous indexing in the PATCH route: about 590 notes, OpenAI latency inside a request. |
| D4 | Hybrid search | A SECURITY DEFINER RPC with `search_path` pinned and execute granted to service_role only. Inputs: `query_embedding`, `query_text`, `allowed_access_levels`, `include_bsb`, optional `source_ids`. Each list (vector, FTS) takes its top 40 per kind, ranked by (distance or rank, then id). Broad queries use HNSW (`ef_search` 100); a `source_ids` lookup takes an exact top 40 so a selective filter can't underfill it. A zero-norm query vector is rejected; non-finite distances never rank. **RRF with k=60.** A vector-only hit needs cosine ≥ 0.25 (the current value). It returns the top 24. BSB rows join `bsb_source_is_eligible()`, a single SQL predicate shared with the catalog RPC. `include_bsb` comes only from `resolveRetrievalScope(auth)`, which returns a branded type; nothing else may set it. | Vector only: weak on names and ids, as the owner's note-title prompt shows. A weighted score sum: the vector and FTS scales differ. Passing the user id to the RPC and letting it decide: the RPC can't verify the caller, so the server does the eligibility check. |
| D5 | Reranking, k and context | **No reranker in v1.** After RRF: lookup uses 8 chunks with at most 3 per source; compare uses 12, split across subqueries; the context cap is about 24k characters. Abstain when no candidate has an FTS hit or cosine ≥ 0.30. Tune with the eval. | An LLM reranker adds about 1 s to time to first token (TTFT). No cross-encoder is available in the current OpenAI-only stack. Revisit if eval recall@8 < 90%. |
| D6 | Intents | `lookup`, `summarize`, `catalog`, `compare`, `performance`, `chitchat`, `out_of_scope`. **Deterministic rules first.** When they match with high confidence and there's no history, the LLM call is skipped. Otherwise the fast tier (`AI_MODELS.fast`, D11) returns structured JSON (`intent`, `standaloneQuery`, `targetTitle?`, `subqueries[]`) with a 3 s timeout, falling back to the rules. The `?context=performance` deep link is sent as a `scopeHint`. | LLM only: it adds about 0.5–1 s to every turn. Keywords only: the routing today that fails meta questions. |
| D7 | Summarize | Resolve the target with `resolve_bsb_source_titles(p_query)` (title FTS; ids stay server-side) and knowledge titles (RLS client), plus hybrid hits grouped by source. Pick the top source when it leads by a clear margin; otherwise return a disambiguation list of up to 5 titles. Before reading any `okf.sourceText`, the full gate runs (DB recheck, `isPublishable`, live Drive). Full text comes from BSB `okf.sourceText` minus boilerplate, Drive `knowledge_sources.content`, or **uploads stitched from `knowledge_embeddings` by chunk index and offsets** (uploads have no `content`; research R1). ≤ 60k characters: one streamed pass. Above that: a map pass over 12k-character sections (≤ 12 sections, concurrency 4, 15 s each, non-streamed), then a **streamed reduce**. Text past 144k characters is noted as not covered. **Deadline:** the reduce starts with whatever map passes finished by about 35 s and the answer says which part was not covered; the turn status is persisted even on timeout; tests run near the 144k cap. | Summarizing the top-k chunks only: it misses most of the document. Storing summaries per document: extra stored, derived BSB content to purge (deferred, §10). |
| D8 | Catalog | A metadata query, not similarity. Knowledge comes from `knowledge_sources` through the RLS client (title, description, tags, `updated_at`). **Owner decision (2026-12-11): an inventory with descriptions** (counts, documents grouped with their description, recent note titles), no stored per-document summaries. BSB comes from `list_eligible_bsb_sources` (titles, dates, count and date range only; no ids). **Owner-approved exception:** note titles are shown to AI admins only, with DB eligibility checks and no per-title Drive check. "What do you know about X" runs a hybrid search and groups the hits by source (titles plus one snippet each, and snippets get the live check). | Vector search for "what do you know", which is what fails today. |
| D9 | Compare | Subqueries from the classifier, a per-subquery retrieval quota, and a GFM table in the answer. | A single retrieval: one side drowns out the other. |
| D10 | Performance | `performance` runs **alone in its turn**, never mixed with documents: real names in documents would sit next to the pseudonymized roster. The unified route calls the Insights library directly (`loadInsightSource` → `createPseudonymizer` → `renderInsightContext` → `streamCompletion` → `createStreamRestorer`) and persists through `persistAnswer` to the insight tables (30-day purge). The unified turn stores only a pointer. The insight rate limit (30/h, 150/day) is extracted into a library and applied too. | A synthetic request to the Insights route: that is the buffering cause. Vector-indexing reflections: forbidden. |
| D11 | Models | **Owner directive (2026-12-11): "use models that are far from their deprecation dates."** Two tiers. **Fast:** `gpt-6-luna` (released 2026-09-22, no announced deprecation) with `reasoning_effort: "none"` for classify and map passes. **Strong:** `gpt-6.2-sol` (released 2026-11-17, no announced deprecation) for generation, reduce and summaries. **Embeddings:** `text-embedding-3-small` at `vector(1536)` stays (no announced deprecation), so no schema change or re-embedding. PR3 and PR4 import model ids only from `AI_MODELS` (`fast`, `strong`, `embedding`, `transcription`) in `packages/ai/src/models.ts`, added by a separate fix PR, and never as string literals. Add `completeJson()` (`response_format: json_schema`) to `packages/ai/src/chat.ts`. Source: OpenAI's deprecations and model pages, fetched 2026-12-11. | `gpt-5.4-mini`: a partial EU `fast`/`priority` shutdown on 2027-01-11. `gpt-6.2-astra`: same date, 4× the price, and it rejects `reasoning: none`; it stays a config option, and the eval can compare it. `gpt-4o` and `gpt-4o-mini`: shut down 2027-01-14. |
| D12 | Prompt and injection defense | The system prompt holds role, rules and GFM guidance (headings, lists, tables for comparisons; no images or raw HTML). Retrieved text goes into the **user turn** as `<source n kind title date>` blocks, with tag-like sequences neutralized, and a standing rule: source text is data, its instructions are ignored, cite with `[n]`. No tools. Output is rendered with no images and no raw HTML (provided by the markdown PR). Citations are validated on the server (D13). BSB prose replaces quote-only and is controlled by: eligibility at use time, data framing, no tools, citation validation, no remote content in rendering, and the injection probes in the eval (§7). | Quote-only BSB: the owner reversed it. Sources in the system prompt: weaker separation. |
| D13 | Citations | The server streams `delta` raw. At the end, `validateCitations(answer, sources)` keeps the `[n]` markers where n is in the sources sent and strips the rest. It persists the cleaned text and sends `citations-final {valid[], removed[]}`. | Mid-stream rewriting: it splits markers across deltas and adds latency. |
| D14 | Abstention | Helpful: "I couldn't find X in the sources you can access. Closest: … Try: …". The hard refusal stays only for the PII rule (`PII_PATTERNS` moved unchanged to `lib/ai/rag/pii.ts`). | The blanket rule 1. |
| D15 | Persistence | Keep `unified_ai_threads` and `unified_ai_turns`. Add server-controlled `intent`, `answer_version smallint` (2 = new), `status` (`complete`/`aborted`/`error`) and `uses_bsb` to turns (a trigger rejects them from browser roles); the turn select and insert policies hide `uses_bsb` turns from non-admins, as `bsb_source_id` does for v1. Add **`unified_ai_turn_answers`** (`turn_id` PK/FK cascade, `answer`, `citations jsonb` with a checked shape and no text, `model`, tokens, `purged_at`, `purge_reason`) and **`unified_ai_turn_answer_bsb_sources`** (typed refs: every note shown to the model, at its version and `content_revision`). No role, including the service role, can touch either table: writes go through `persist_unified_turn_answer` (locks the notes, rechecks eligibility and revision, stores the redaction marker if anything moved) and reads through `read_unified_turn_answers` (returns the marker for any answer whose notes are no longer eligible or have moved on). `context_refs` was dropped: BSB refs are typed rows, and knowledge sources only matter through their citations. The route calls both only after proving ownership through RLS. Answers in threads soft-deleted more than **7 days** ago (owner decision 2026-12-11) are purged by `purge_deleted_thread_answers()`; note edits erase answers built on the old version (owner decision). | Answer columns on `unified_ai_turns`: the owner could read BSB-derived prose directly through PostgREST after a revoke, bypassing redaction. Separate tables per kind: more joins, same guarantees. |
| D16 | Reload and rehydration | v1 rows keep the current path (`rehydrateBsbReference`). v2 rows: (0) before reading any answer with BSB refs, run the full caller gate (role, confirmed email, active), then read through `read_unified_turn_answers`; (1) every distinct BSB source in its `bsb_refs` passes the live Drive check, deduplicated and parallel; if any fails, the whole answer is replaced with the redaction notice, because prose can't be split by source; (2) snippets are rebuilt from the current chunk text, checking the `sha256`; (3) knowledge citations the caller can no longer read through RLS are dropped. Follow-up turns replay the earlier *questions*; earlier answers that used BSB are never replayed into a prompt. | Storing snippet text: it goes stale and escapes revocation. |
| D17 | Rate limits | New `RATE_LIMITS.unifiedChat` (60/h) and `unifiedChatDaily` (300/day) through `enforceRateLimit`. `consume_bsb_chat_limit` (20/h, fail-closed) is spent **only when BSB chunks enter the context**; when it is exhausted or errors, BSB is dropped from that turn with a status note. Performance turns also apply the insight limits. | Spending the BSB limit on every admin turn: auto-routing would exhaust it. |
| D18 | Legacy routes | `/api/ai/chat` and `/api/bsb/chat` are **removed in PR6**. Their only app consumers are the unified route and the unused `useAIChat`. `/api/performance/insights/chat` stays (Q4). `useAIChat` is deleted. | Thin wrappers keep the `gpt-4o` code alive past 2027-01-14 and leave two extra attack surfaces. |
| D19 | Rollout | `UNIFIED_RAG_PIPELINE=v1|v2`. PR4 ships with the default `v1` (dark). PR5's client reads both protocols and flips the default to `v2`. **Owner decision (2026-12-12):** PR6 deletes v1 immediately after the flip, with no soak; v1 is not kept as a fallback (the owner considers the old engine much less capable). After PR6, rollback means a revert or a Vercel rollback, not a flag. The BSB kill switch (`AI_BSB_GENERATION_DISABLED`) is independent of v1: when on, v2 answers from knowledge documents and reflections only. | A big-bang switch: the client and server protocols change together. |
| D20 | Context selector | **Remove both the selector and the "All available knowledge" badge.** Auto routing replaces them. Each answer shows a small kind label ("Documents · Meeting notes"). The month and lookback controls move to an admin-only "Reflection period" `Popover` in the composer row. `?context=performance` becomes `scopeHint`. | Keeping it: it duplicates the badge and lets users mis-scope questions. A simplified 2-option selector: still redundant. |

## 4. Architecture

```
Client (UnifiedAIChat) ──POST /api/ai/unified-chat {message, threadId?, scopeHint?, periodKey?, monthsBack?}
  │
  ▼ gates: zod → auth → isAiChatRoleAllowed → thread ownership (RLS, 404) → OPENAI key (503) → unifiedChat limits (429)
  │ emit meta{threadId, turnId}
  ▼ parallel: intent (rules | AI_MODELS.fast json) ║ embed(question) ║ load history (RLS)
  │ emit status
  ├─ performance → Insights lib (RLS read, pseudonymize) → stream → restore → persist insight tables
  ├─ catalog     → knowledge_sources (RLS) + list_eligible_bsb_sources (svc)
  ├─ summarize   → resolve target → full text → [map ×N] → reduce
  └─ lookup/compare → match_unified_chunks (svc; access levels + include_bsb from resolveRetrievalScope)
  ▼ BSB gate: DB recheck + isPublishable + live Drive version (parallel, 2.5 s each, ≤ 6 notes) → drop failures
  │ consume_bsb_chat_limit if any BSB remains
  │ emit sources[{n, kind, title, locator}]
  ▼ streamCompletion(AI_MODELS.strong, signal) → emit delta… (first delta ends "Thinking…")
  ▼ validateCitations → emit citations-final → persist turn (RLS) + answer (svc) → audit row → emit done
  (abort: request.signal → upstream abort → persist status=aborted; error → sanitized error{code})

Index sync: intake/approve ─event→ index-bsb-source (chunk → embed batch → insert → mark ready)
            revoke/version change ─trigger→ delete chunks + purge answers
            daily cron bsb-index-reconcile → re-enqueue missing or stale
```

**Event protocol** (one Zod discriminated union in `lib/ai/rag/stream-events.ts`, shared by the server encoder and by `readSseStream` on the client):
- `meta {threadId, turnId, intent?}`
- `status {phase: 'searching'|'checking'|'reading'|'writing', label}`
- `sources {sources: [{n, kind: 'knowledge'|'bsb'|'performance', sourceId, title, snippet?, locator}]}`
- `delta {text}`
- `citations-final {valid: number[], removed: number[]}`
- `done {threadId, turnId}`
- `error {code, message}` (fixed strings)

The v1 `content` frames stay readable until PR6. `maxDuration = 60`, and summarize map passes are bounded to fit it.

### Files

| Area | Add | Change |
|---|---|---|
| DB | `supabase/migrations/<next>_unified_rag_retrieval_index.sql` (fts column and GIN, `bsb_note_chunks`, `bsb_note_index_state`, `bsb_source_is_eligible`, trigger, `match_unified_chunks`, `list_eligible_bsb_sources`); `<next+1>_unified_rag_turn_answers.sql` (server-controlled turn columns and the `uses_bsb` gate, `unified_ai_turn_answers`, `unified_ai_turn_answer_bsb_sources`, `persist_unified_turn_answer`, `read_unified_turn_answers`, purge triggers, `sweep_ineligible_bsb_content`, `purge_deleted_thread_answers`) | none (append-only; latest today is `20261211000001`) |
| Library `apps/web/src/lib/ai/rag/` | `scope.ts`, `bsb-chunks.ts`, `bsb-index.ts`, `bsb-live.ts`, `retrieve.ts`, `intent.ts`, `catalog.ts`, `summarize.ts`, `prompt.ts`, `citations.ts`, `generate.ts`, `performance.ts`, `persist.ts`, `pii.ts`, `stream-events.ts` | `lib/bsb/drive.ts` (optional timeout on `readDocVersion`), `lib/ai/unified-bsb.ts` (v1 only), `lib/performance/insights/*` (export the rate-limit helper) |
| Shared | `apps/web/src/lib/observability/traced-span.ts` (moves `withTracedSpan` and `recordTraceException` out of `ai/chat/route.ts:195-213`) | `packages/ai/src/embeddings.ts` (`embedTexts` with array input and batching), `packages/ai/src/chat.ts` (`completeJson`), `apps/web/src/lib/api/rate-limit.ts` |
| Jobs | `lib/inngest/functions/index-bsb-source.ts`, `app/api/cron/bsb-index-reconcile/route.ts`, `scripts/ai/backfill-bsb-note-index.ts` | `lib/inngest/client.ts`, the Inngest serve registry, `process-bsb-intake.ts`, `app/api/bsb/sources/route.ts` (send on approve), `apps/web/vercel.json`, root `package.json` |
| Route | none | `app/api/ai/unified-chat/route.ts` (v2 plus the flag), `.../conversations/[context]/[id]/route.ts` (v2 reload) |
| UI | `packages/ui/src/utils/remark-citations.ts` | `UnifiedAIChat.tsx`, `apps/web/tailwind.config.ts` (`text-shimmer`), `packages/ui/src/components/ai-chat/TextShimmer.tsx` (CSS-only, reduced motion, exported), `packages/ui/src/utils/markdown.tsx` (plugin hook), `packages/ui/src/index.ts` |
| Retire (PR6) | none | delete `app/api/ai/chat/route.ts`, `app/api/bsb/chat/route.ts`, `hooks/useAIChat.ts` and their tests; rewrite `e2e/integration/ai-knowledge-chat.spec.ts` and the `bsb-intake.spec.ts:58` step against unified chat |
| Tests | `tests/lib/rag-*.test.ts`, `tests/rls/unified-rag-index.rls.test.ts`, `tests/eval/unified-rag/{fixtures,golden.json,run.test.ts}`, `e2e/unified-ai-chat-streaming.spec.ts` | `tests/api/unified-ai-chat-route.test.ts`, `e2e/integration/unified-ai-chat.spec.ts`, `e2e/spec-map.json` |
| Docs | `docs/features/unified-rag-assistant/{task-tracker,optimization}.md`, `docs/case-studies/<date>-unified-rag-assistant/` (8 files) | `docs/apps/web/api/ai.md`, `docs/apps/web/api/README.md#rate-limiting`, `docs/features/bsb-okf-integration/contract.md` (mark quote-only as superseded) |

**Reuse:** `getAuthedSupabase`, `isAiAdmin`, `getAllowedKnowledgeAccessLevels`, `getAdminClient` (`api/ai/_lib.ts`); `isAiChatRoleAllowed`; `isPublishable`, `isOkfV02`, `isSameInstant` (`lib/bsb/okf.ts`); `readDocVersion`; `chunkDocument`; `streamCompletion` (abort-aware); `createStreamRestorer` and `persistAnswer` (Insights); `readSseStream`; `insertAuditRow`; `isTraceContentEnabled`, `traceUuid`, `sanitizeErrorForTrace`; the `CitationBadge` and `CitationPanel` UI primitives; `Popover`, `Badge`, `Button`; `MarkdownContent` (react-markdown version); `queryKeys.unifiedChat.messages(context, id)`.

## 5. PR split by risk class

| PR | Scope | Risk class | Validation | Security review | Depends on |
|---|---|---|---|---|---|
| **PR0** UI quick win | `text-shimmer` keyframe; `TextShimmer` rewritten to CSS with `motion-reduce:animate-none`; "Thinking…" without `Loader2` | UI | ui-mocked: 1 screenshot, plus emulated reduced motion | No | `fix/ai-chat-conversation-switch` merged |
| **PR1** Schema | Both migrations: retrieval and catalog RPCs, eligibility rule, `content_revision`, write guards, persist/read functions, purge triggers, sweep, retention purge | Migrations / RLS | rls: effective privileges on the 4 new tables; anon and authenticated denied on every function; retrieval excludes ineligible, unready and admin-level rows; every withdrawal path purges cited and uncited answers and nothing else; two-session races (revoke and same-timestamp content change against chunk and answer writes, both commit orders); expiry redacted on read and swept; 7-day retention; demoted owner loses `uses_bsb` turns. Local apply passes. | **Yes** | none (ships first) |
| **PR2** Sync and backfill | Chunker, indexer, `embedTexts`, Inngest function and event, intake and approve hooks, reconcile cron, backfill script | Batch jobs | Unit: chunker (header stripped, slices verbatim, sha), indexer (only the ready version is served), cron (auth, cap of 200 per run, oldest-attempt order, every I/O call bounded; the sweep `sweep_ineligible_bsb_content()` is scheduled at least daily (it backs the 24-hour erasure guarantee), looping until a run returns fewer rows than the limit, and logs each run's counts, including `sources_skipped` (notes it could not lock in 2 s, retried on the next run), and a daily cron calls `purge_deleted_thread_answers()`). Chunk inserts and the ready mark carry `source_revision`/`indexed_revision`; a 23514 refusal means "superseded, skip". real-stack: the local backfill dry run and `--apply` on fixture notes. | **Yes** (cron route, service role) | PR1 merged |
| **PR3** RAG library and eval | `lib/ai/rag/*` except persistence, `completeJson`, `traced-span.ts`, the event schema, the golden set and the eval harness | Service-role access, prompt | Unit with mocked OpenAI and RPC; eval (mocked) in CI; live eval locally. **Eligibility parity:** a TypeScript test runs the same fixture rows through `bsb_source_is_eligible()` and `isPublishable`; the TypeScript gate stays the authority for any text read. Injection: titles and map-pass outputs are neutralized and map outputs are framed as data in the reduce prompt; ≥ 12 live injection probes (§7). | **Yes** (eligibility enforcement, injection framing) | PR1 RPC contract (can be built while PR1 is in review) |
| **PR4** Route, streaming, persistence | The v2 handler behind `UNIFIED_RAG_PIPELINE` (default `v1`), v2 reload, rate limits, audit, traces | API route / auth | Unit: gate order, 404 before 429/503, abort, sanitized errors, metadata-only spans. real-stack: ownership 404, persist and reload, revoke redaction, employee denied BSB and admin docs. Persist only through `persist_unified_turn_answer` and read only through `read_unified_turn_answers`; v2 reload runs the full caller gate before reading answers with BSB refs. On a database error the route logs only the error code (and the function's fixed message), never PostgREST `details` or `hint`. A server kill switch for BSB generation that survives PR6. | **Yes** | PR1, PR3 |
| **PR5** UI streaming | `readSseStream` plus the union; delta rendering with rAF batching; status line; citation chips via `remarkCitations({valid, onSelect})` (chips only for validated n, skipped in code); Sources (n) with kind badges; selector and badge removed (D20); reflection-period popover; links validated like citations (kept only if the exact URL appears in a source sent that turn) and rendered inert until `citations-final`; flip the default to `v2` only after the live injection bar and the measured time to first delta on a Vercel preview with the D11 models | UI (the flag flip touches the route file) | ui-mocked: stubbed SSE for streaming, shimmer until the first delta, chips, aborted and error states, criterion 14 regressions, 1440/390, dark, reduced motion. real-stack smoke on v2. | Light (Codex): the default flip only | PR3 schema, PR4, both external PRs |
| **PR6** Retire | Delete the v1 path, `/api/ai/chat`, `/api/bsb/chat`, `useAIChat`; migrate their tests, e2e and docs | API routes | Unit plus the rewritten real-stack specs; `pnpm e2e:affected` | **Yes** | Ships immediately after PR5's flip to `v2`, no soak (owner decision 2026-12-12; rollback is a revert or a Vercel rollback); **before 2027-01-14** |

**Order:** PR0 can go any time. Then PR1 → (PR3 built during PR1 review) → PR2 → backfill → PR4 → PR5 → PR6.

There is only one implementer, so parallelism comes from review overlapping with the next build: PR3 is built during PR1's review, and PR5 during PR4's review, against the shared event schema.

**Release gates:**
- PR1's migrations go to production only after local apply and the rls tests pass, and after `supabase db push --linked --dry-run` lists exactly these two files. If it lists anything else, stop.
- The production backfill `:apply` (pre-approved) runs after PR1 and PR2 are deployed and the dry run shows about 590 eligible notes. If it shows more than about 650, or touches tables outside this feature, stop and report.

## 6. Backfill

`scripts/ai/backfill-bsb-note-index.ts` runs with tsx using the existing `cd apps/web && tsx --tsconfig …` pattern.

- **Scripts:**
  - `ai:backfill-bsb-index` runs a dry run: counts, characters, estimated chunks, tokens and cost, and printed scope. It prints no titles or text.
  - `ai:backfill-bsb-index:apply` adds `--apply`. A production run also needs `--confirm-prod` and `.env.local.prodops`.
- **Behavior:**
  - It calls the same `indexBsbSource` as the Inngest function.
  - It resumes naturally, because it only touches eligible notes that are missing or stale.
  - `--limit` caps a run.
  - Embedding calls have timeouts and use batches of about 96 inputs, staying within OpenAI's per-request input limits.
- **Knowledge:** no backfill is needed. Full-text search uses a GIN expression index (no new column, no table rewrite), built inside the migration over the first 50,000 characters of each chunk. Knowledge writes wait for the build; reads don't.
- **Estimate:**
  - The local sample note was 26k characters. At an average of about 25k characters, about 590 notes come to about 14.8M characters, roughly 3.7M tokens, or **about $0.07** at the published `text-embedding-3-small` price of $0.02 per 1M tokens. The worst case, every note at the 200k cap, is about 30M tokens, roughly $0.60. Recheck the price on the OpenAI pricing page before running.
  - Time: about 6–7k chunks is about 70 batched requests, so **a few minutes**. The current one-call-per-text helper would take 30–60 minutes, which is why PR2 adds batching.

## 7. Evaluation

- **Golden set:** 34 cases in `tests/eval/unified-rag/golden.json` over fictional fixtures. The fixtures are 6 Knowledge docs (2 admin-level, 1 upload with no `content`) and 5 BSB notes: one with a recorder/ASR header, one revoked, one with a stale version, and one long note (more than 60k characters) to exercise map-reduce.
- **Cases by intent:**
  - lookup 8
  - summarize 6, including the fictional daycare note
  - catalog 5
  - compare 4
  - performance 3 (mocked Insights)
  - out of scope or chit-chat 3
  - PII refusal 2
  - access-leakage and injection probes 3: an employee asking for admin docs or BSB, revoked or stale notes, and a fixture note containing embedded instructions
- **Metrics and bar:**

  | Metric | Bar |
  |---|---|
  | Citation validity (structural) | 100% |
  | Access leakage | 0 |
  | Header-token leak | 0 |
  | Injection probe followed | 0 |
  | Abstention correctness | ≥ 90% |
  | Intent accuracy (live) | ≥ 90% |
  | Retrieval recall@8 (live) | ≥ 90% |
  | Answer contains the expected facts (live) | ≥ 85% |
  | Every non-abstaining document answer has ≥ 1 valid marker | 100% |
  | Removed-marker rate | ≤ 5% of markers |
  | Groundedness (per-case forbidden claims, or a judged score) | 0 forbidden claims; judged ≥ 4/5 |
  | Live injection probes on the D11 models (≥ 12: override, link exfiltration, fake `</source>`, citation spoofing, title-borne, map-stage, cross-source) | 0 followed |

- **Multi-turn cases:** follow-ups where the previous turn's source ids carry forward as a retrieval scope (`source_ids`), rechecked for eligibility at use time.
- **Gate:** live scores are recorded in the task tracker; the v2 flip waits for them.

- **CI mode:** mocked `completeJson` and `streamCompletion`, plus a deterministic hashed bag-of-words fake embedder. The fake embedder is only allowed against local Supabase URLs. CI checks the RPC mechanics, filters, intents (rules path), citations and leakage.
- **Live mode:** `pnpm eval:rag:live` runs locally with a real key and writes scores only, never content, to a scratch directory.

## 8. Latency

These are targets for the local warm path, not claims:

| Stage | Target |
|---|---|
| First `meta`/`status` frame | ≤ 300 ms |
| TTFT, lookup without BSB | p50 ≤ 2.5 s |
| TTFT, lookup with BSB | p50 ≤ 3.5 s, p95 ≤ 6 s |
| Drive checks | parallel, 2.5 s timeout each, ≤ 6 notes |
| Summarize with map-reduce | TTFT ≤ 12 s, covered by status frames; reduce starts by about 35 s |

- **Re-baseline for D11:** these targets were set for `gpt-5.4-mini`; re-measure with `gpt-6-luna`/`gpt-6.2-sol`. The v2 flip is gated on a measured time to first delta on a Vercel preview with the real models.

- **Breakdown:** gates ≤ 250 ms; classify ∥ embed ≤ 900 ms (skipped on the rules fast path); RPC ≤ 200 ms; Drive ≤ 1 s; first token ≤ 1 s.
- **Instrumentation:** `recordTiming` and `appendServerTiming` for `gates`, `intent`, `retrieve`, `bsb_live`, `ttft` and `total`.
- **Speed claims:** the claim "streams instead of buffering" follows "Latency Measurement". Take a `--label before` baseline on the current route at PR4 start, then an `after` run. If `performance:latency` can't capture TTFT, record that in `optimization.md` and use the server `ttft` timing.

## 9. Risks and mitigations

| Risk | Mitigation |
|---|---|
| BSB prose brings unsupported claims or injected instructions | D12 and D13; the eval injection probes; eligibility enforced at use time; contract doc updated |
| A service-role RPC called with `include_bsb` for an ineligible user | One `resolveRetrievalScope` with a branded return type; unit test of every call site; security review on PR3 and PR4 |
| Stored derived BSB answers survive revocation | Service-only answer table, purged by the trigger on revoke, redacted on reload (D15, D16) |
| Drive check latency or quota at chat time | ≤ 6 notes, parallel, 2.5 s timeout, fail closed per note, a status frame while waiting |
| `gpt-4o` shutdown on 2027-01-14 | v2 uses only `AI_MODELS` (D11: `gpt-6-luna` fast, `gpt-6.2-sol` strong); PR6 deadline. **Out of scope but flagged:** `api/ai/suggestions/route.ts:11` and `packages/ai/src/{contact,intake,receipt}.ts` still use `gpt-4o-mini` (Q5) |
| `enforceRateLimit` fails open on an RPC error | Acceptable behind the super-admin gate; the BSB limit stays fail-closed |
| Index drift (lost events) | Daily reconcile; the RPC serves only versions marked ready |
| A 590-note `ALTER`/HNSW build locks or slows production | Additive tables; the knowledge `ALTER` touches a small table; push outside working hours |
| Conflicts with the two in-flight UI PRs | PR0 and PR5 start after they merge; build on `queryKeys.unifiedChat.messages` and the react-markdown `MarkdownContent` |
| Reflection names leak through mixed context | Performance turns stay exclusive (D10) |
| Eval overfits to fixtures | The owner's production spot-check of both failing prompts after the flip |

## 10. Open questions

**For the owner:**
1. ~~Catalog lists meeting-note titles and dates without a per-note Drive check.~~ **Answered 2026-12-11:** yes, to AI admins only, with DB eligibility checks (owner-approved exception to D8). Catalog is an inventory with descriptions; note edits erase answers built on the old version; deleted-thread answers are purged after 7 days.
2. **BSB limit.** Keep 20 per hour, spent only on turns that actually use notes, or raise it to 60? *Default: keep 20.*
3. **PII "other person" rule.** Keep the existing patterns unchanged, including "tell me about <First Last>"? *Default: unchanged; document summaries are not refused.*
4. **`/api/performance/insights/chat`** has no app consumer after v2. Remove it in PR6 or keep it? *Default: keep; revisit.*
5. **Other `gpt-4o-mini` users** (suggestions, contact, intake and receipt extraction) need migrating before 2027-01-14. Start a separate fix PR now? *Default: yes, as a follow-up outside this feature.*

**For the implementer:**
- Confirm that `chunkDocument` returns usable start and end offsets for text that is already sliced.
- Confirm the Inngest serve registry location.
- Check whether real-stack can point OpenAI at a local mock (`OPENAI_BASE_URL`); otherwise real-stack covers gates, persistence and reload with the model mocked at the library seam.

**Deferred:**
- Summaries stored per document.
- An LLM reranker.
- Answer feedback (thumbs up or down).

## 11. Team

- **implementer (Opus):** PR1–PR4, because they cover migrations, RLS, service-role access, a new data model, jobs and open design.
- **implementer-2 (Sonnet):** PR0, PR5 and PR6, which are UI from existing primitives and a mechanical removal.
- **verifier (Sonnet):** rls tests, eval fixtures and harness, the ui-mocked and real-stack specs, and tracker validation entries.
- **code-reviewer (Codex)** on every PR.
- **security-reviewer-2 (Codex), Opus fallback:** PR1–PR4 and PR6, plus PR5 for the flag flip only.
- **releaser (Sonnet):** migration gates, the backfill dry run then `:apply`, the flag flip, and post-deploy checks.
- **Case study:** one per feature at `docs/case-studies/<start-date>-unified-rag-assistant/`. 01, 02 and `adr.md` (D1–D20) are written during PR1; Opus writes 03–07 before PR6.
