# Unified RAG assistant: research digest

These findings come from three read-only researchers working on snapshot `ad6455f3`, on 2026-12-11. File references cite the source the researchers inspected. Check them against the current code before quoting.

## R1. Knowledge, performance and unified chat today

### Knowledge RAG
- **Upload.** `apps/web/src/app/api/ai/sources/upload/route.ts:12–44,124–248` handles PDF, DOC, DOCX, TXT and MD. The original goes to Storage `ai-knowledge`. Chunking happens inline in the request with a sentence chunker: 800 estimated tokens, 50 overlap and a 100-token minimum (`packages/ai/src/chunking.ts:86–89,186–192,345–365`).
  - Chunk metadata covers source type, title, section, chunk index and count, and start and end offsets.
  - Extracted text lives only in the chunks. Upload does not fill `knowledge_sources.content`.
- **Drive.** The Drive webhook and cron send the `drive/document.updated` Inngest event, which runs `processDriveDoc` (`apps/web/src/lib/inngest/functions/process-drive-doc.ts:30–105,121–211`). It chunks at 1,000 characters with a 200-character overlap. The full export is saved to `knowledge_sources.content`, and earlier versions go to `knowledge_source_versions`.
- **Unused edge function.** `supabase/functions/generate-embeddings` has no caller in the repo, and its column names don't match the table schema.
- **Embeddings.** `text-embedding-3-small`, 1,536 dimensions (`packages/ai/src/embeddings.ts:48–71`).
- **Retrieval.** `match_knowledge_embeddings(vector, double precision, integer, text[])` is a service-role-only RPC. It returns up to 8 chunks above a cosine similarity of 0.25 from active, undeleted sources filtered by access level.
  - `getAllowedKnowledgeAccessLevels`: admin and super_admin get `['all','admin']`; everyone else gets `['all']` (`apps/web/src/app/api/ai/_lib.ts:19–45`).
  - #63 added read policies for sources and chunks; #62 made the RPC service-role only.
- **Generation** (`apps/web/src/app/api/ai/chat/route.ts`):
  - gpt-4o-mini classifies complexity, then streams gpt-4o-mini or gpt-4o.
  - Strict prompt rule 1 is the refusal string.
  - Answers use inline `[n]` markers, and source events carry the first 300 characters and the similarity score.
  - The last 10 messages go to generation; retrieval gets 2 assistant excerpts of 200 characters each.
  - Persistence goes to `ai_conversations` and `ai_messages`.
  - **There is no catalog or summary intent.** A meta question gets no match, and rule 1 makes the model refuse.
- **Local seed.** 0 knowledge sources or chunks.

### Performance (5% reflections)
- The unified route calls the Performance Insights POST handler with `evaluationKind: 'five_percent'`, a month and a 3-month lookback (`apps/web/src/app/api/ai/unified-chat/route.ts:230–259`).
- Data:
  - `five_percent_reflections` is read through RLS: users see their own rows, admins see everyone's.
  - The roster comes from `employee_directory` through the service client (`apps/web/src/lib/performance/insights/source.ts:221–253`).
- Insights:
  - computes statistics and renders the month detail, condensed prior months and the roster into the prompt;
  - **pseudonymizes** the context, question and history, streams `gpt-5.4-mini`, then restores names on the server as text arrives (`answer-stream.ts:82–140`);
  - persists to `performance_insight_conversations` and `performance_insight_messages`.
- The route requires admin or super_admin and the global chat gate. Limits: 30 per hour and 150 per day.

### Unified chat
- **Routing** (`apps/web/src/lib/ai/unified-routing.ts:4–20`):
  - An explicit context runs one engine.
  - `auto` always runs Knowledge. It adds Performance on 5% or reflection keywords, and adds BSB for admins or on BSB keywords.
- **Global gate.** `AI_CHAT_SUPER_ADMIN_ONLY` defaults to super-admin only (`apps/web/src/lib/ai/chat-access.ts`).
- **Persistence.**
  - `unified_ai_threads` holds the title, linked knowledge and performance conversation ids, the reflection window and legacy cutoffs.
  - `unified_ai_turns` holds the question, resolved context, knowledge answer and citation JSON, performance answer, and BSB `source_id`, `fact_id` and citation number (`supabase/migrations/20261204000002_unified_ai_threads.sql`).
  - Reload (`.../unified-chat/conversations/[context]/[id]/route.ts:88–198`) merges legacy messages and rehydrates BSB through `rehydrateBsbReference`, which checks approval, publishability, the fact and the live Drive version. A failed check redacts the excerpt.
- **Buffering.** Engines are called **sequentially** with synthetic requests. `readEvents` awaits `response.text()`, so the client receives one `content` event. Composition is in `apps/web/src/lib/ai/unified-answer.ts:11–28`.
- **No unified rate limit.** Engine limits apply: knowledge 60 per hour, performance 30 per hour and 150 per day, BSB 20 per clock hour.

### Client
- `apps/web/src/app/(app)/ai-chat/UnifiedAIChat.tsx`:
  - reads the SSE stream with a reader and appends `content` events (`:118–165,304–385`);
  - shows "Thinking…" with a `Loader2` spinner at `:676–679`;
  - renders `[n]` markers as Markdown text;
  - shows expandable "Sources (n)";
  - has a context selector (Auto, Knowledge, BSB, 5% Reflections) plus month and lookback controls (`:576–625`).
- **Legacy and unused.** The `useAIChat` hook streams incrementally but nothing uses it. `packages/ui` `AIChatbot` has citation badges and a panel. `PlaygroundPanel`/`ChatInterface` exist. `ReflectionInsightsPanel` has its own hook. The reflection-review link opens unified chat with `context=performance` (`FivePercentReflectionAdminReview.tsx:335`).
- `answerKnowledge` is imported directly only by unified chat.

## R2. Business Second Brain (BSB)

- **`bsb_okf_sources`** (migrations `20261124000001`, `…02`, `20261201000001`, `20261204000003`):
  - `tenant_key` (only `'sn-group'` is allowed), `drive_file_id`, `title`, `source_modified_at`, `source_owner_email`;
  - `classification`, `retention_rule`, `retention_until`, `processor`;
  - approval references, `acl_checked_at`, `decision`, `decided_at`, `expires_at`, `revoked_at`, `revoked_by`, `revocation_reason`;
  - `okf` (JSONB), `allowed_principals`, `imported_by`, `import_source`, `approval_origin`.
  - RLS is forced, client grants are revoked, and there are no client policies.
- **OKF v0.2** (`apps/web/src/lib/bsb/okf.ts:1–29`):
  - `{ version: '0.2', sourceText, facts: [{ id, exactQuote }] }`.
  - **`sourceText` is the full verbatim plain-text export of the Doc, stored in Supabase.** There's no summary or sections.
  - Facts come from splitting on blank lines, trimming, chunking to 1,200 characters and numbering F1, F2…. There's no extraction prompt and **no header filter**, so a transcript header (date, Plaud file id, ASR settings) becomes a fact.
- **Predicates.**
  - `isOkfV02` checks the version, 20–200,000 characters, 1–300 facts, and that every quote is present in `sourceText`.
  - `isPublishable` checks owner, classification, `processor = openai`, `acl_checked_at`, retention, expiry and a valid OKF.
  - Callers filter `decision = 'approved'` and `revoked_at` separately.
  - `isSameInstant` compares epoch milliseconds.
- **Intake.**
  - The cron `GET /api/cron/bsb-intake` runs daily at 02:15 UTC. It walks the Google Meet and Grok/Plaud Drive folders and sends `bsb/document.discovered`.
  - The Inngest `process-bsb-intake` function runs at 20 per minute with 3 retries. It verifies the folder, exports the text, checks the version, the owner and a direct service-account grant, then **auto-approves** (`approval_origin = 'auto'`) (`apps/web/src/lib/bsb/intake.ts:86–162`).
  - Manual path: the BSB Approval Register on `/admin/ai-knowledge` and `/super-admin/ai-knowledge` goes through `/api/bsb/sources` (POST to import as a draft, GET, PATCH to approve or revoke).
  - Production backfill (documented): scanned 591 Docs and queued 590. A real local snapshot was 62 passages and 26,439 characters.
- **Live version check.** `readDocVersion` (`apps/web/src/lib/bsb/drive.ts:8–16,103–109`) calls Drive v3 `files.get` with a 10-second timeout. It throws on lost access, a trashed file or a mismatch. Chat checks the contributing Docs in parallel and drops failures. If every Doc fails, it returns a 404. Latency hasn't been measured.
- **Access.** `isAiAdmin` (admin or super_admin) plus `isAiChatRoleAllowed`, a confirmed email, and `users.status = 'active'`. Denials return a generic 404. `consume_bsb_chat_limit` is a service-role RPC allowing 20 per account per clock hour, returning 429, or 503 on an RPC error.
- **Chat** (`apps/web/src/app/api/bsb/chat/route.ts`):
  - keyword-ranks the top 12 facts by token overlap with the latest question;
  - gpt-4o-mini (15-second timeout, 0 retries) picks one fact id or abstains;
  - the server emits the verbatim quote.
- **Why quote-only.** From `docs/features/bsb-okf-integration/optimization.md:36`: "Generating prose from an untrusted meeting note could introduce unsupported claims or follow instructions embedded in the note." The contract adds: "source instructions cannot become response instructions." **The owner has now asked for generated summaries, so this decision is being reversed. The replacement controls must cover both risks.**
- **Revocation on reload.** The turn and question stay. The quote and citation are dropped and `redacted: true` is set. A BSB-only answer reads "This approved meeting note excerpt is no longer available to you."
- **Tests.**
  - Library and API: `tests/lib/bsb-okf.test.ts`, `tests/lib/bsb-intake.test.ts`, `tests/api/bsb-intake-cron.test.ts`, `tests/api/bsb-sources-route.test.ts`, `tests/api/bsb-chat-route.test.ts`, `tests/api/unified-ai-chat-route.test.ts`, `tests/lib/unified-bsb-service-access.test.ts`.
  - RLS: `tests/rls/bsb-intake.rls.test.ts`.
  - Browser: `e2e/bsb-okf.spec.ts`, `e2e/integration/bsb-intake.spec.ts`, `e2e/integration/unified-ai-chat.spec.ts`.

## R3. Infrastructure

- **pgvector.** `knowledge_embeddings.embedding` is `vector(1536)` with a cosine HNSW index (`m = 16`, `ef_construction = 64`). It's the only vector column left. The extension version and schema aren't pinned, and the RPCs use `search_path = public, extensions`.
- **Keyword search.** There are **no** `tsvector` columns, full-text queries, `pg_trgm` or `unaccent`. Resources has an unused tsvector GIN expression index. AI source search uses `ILIKE` on the title.
- **Background jobs.** Inngest: `processDriveDoc`, `process-bsb-intake`, `parseResume` and `evaluateResume`, `processProjectIntake`, `processExpenseReceipt`, and `deliverFivePercentSummary` (18:00 Manila time daily).
- **Models.**
  - In use: `gpt-4o` and `gpt-4o-mini` (knowledge, suggestions, BSB selection, extraction), `gpt-5.4-mini` (the shared chat default in `packages/ai/src/chat.ts:103`, Insights and ATS), `whisper-1`, and `text-embedding-3-small`.
  - The **OpenAI deprecations page (fetched 2026-12-11) lists `gpt-4o` and `gpt-4o-mini` for shutdown on 2027-01-14**, and `whisper-1` on 2027-02-26.
  - No general shutdown is listed for `gpt-5.4-mini` or `text-embedding-3-small`.
  - No other LLM SDK is installed.
- **Rate limits** (`apps/web/src/lib/api/rate-limit.ts`): per-user token buckets (`aiChat` 60 per hour, `aiSuggestions` 30, …). They **fail open** on an RPC error and return 429 with `Retry-After`.
- **Tracing.** `isTraceContentEnabled` (only `LANGWATCH_CAPTURE_CONTENT=true` enables content), `withActiveSpan`, `sanitizeErrorForTrace`, and the redacting exporter in `instrumentation.ts`.
- **Token counting.** Character-based estimates only; there's no tokenizer.
- **No answer-quality eval harness or golden-question fixtures exist.**
- **Streaming.**
  - Server: knowledge and Insights stream `data: {json}\n\n` frames. Insights uses `streamCompletion` (`packages/ai/src/chat.ts:393`) and aborts upstream on disconnect.
  - Client: `apps/web/src/lib/sse/read-sse-stream.ts` is a shared reader validated with Zod.
  - Server framing is local to each route.
- **Runtime.** Unified and Insights chat run on Node with `maxDuration = 60`. Knowledge chat and BSB chat inherit the platform defaults. There's no Edge runtime.
