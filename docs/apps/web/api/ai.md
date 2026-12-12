# AI API

> Audience: Developers

AI-powered HR assistant using Retrieval-Augmented Generation (RAG). Combines a vector knowledge base with Claude for contextual, policy-aware responses streamed via Server-Sent Events.

**Related hooks:** `useAIChat`, `useKnowledgeSources`  
**Database tables:** `knowledge_sources`, `knowledge_embeddings`  
**Storage bucket:** `ai-knowledge`

---

## Models

Every OpenAI model id is defined once, in `AI_MODELS` (`packages/ai/src/models.ts`, exported from `@hr-portal/ai`). OpenAI retires models on a schedule, so ids are chosen to be far from any announced deprecation date. The file's header records when they were last checked against <https://platform.openai.com/docs/deprecations>.

| Key | Model | Use | Request shape |
| --- | --- | --- | --- |
| `fast` | `gpt-6-luna` | Classification, extraction, suggestions, short answers | `reasoning_effort: "none"`; custom `temperature` allowed |
| `strong` | `gpt-6.2-sol` | Long answers, summaries, synthesis | `reasoning_effort: "low"`; no `temperature` (the API rejects it) |
| `embedding` | `text-embedding-3-small` | Embeddings | `dimensions: 1536` |
| `transcription` | `gpt-transcribe` | Speech-to-text | default JSON response, transcript in `text` |

**Rules**

- Ids come only from `AI_MODELS`. Never write an id as a string literal in app, package, script, Edge Function or workflow code.
- Chat Completions requests go through `createChatCompletion`, and `modelRequestParams(model, { temperature })` builds `reasoning_effort` and `temperature` so a model never gets a combination it rejects. `createChatCompletion` widens the SDK's `reasoning_effort` type (which lacks `"none"`) in one place. `modelRequestParams` throws if asked to turn reasoning off for `strong`, which the API rejects (it accepts `low`, `medium`, `high`, `xhigh`). The backfill script `scripts/backfill/backfill-invoice-php-amounts.mjs` applies the same rules to its `OPENAI_MODEL` override.
- `max_completion_tokens` counts reasoning tokens. `fast` runs with reasoning off, so its short caps (router 60, BSB selector 80, suggestions 350) hold. Caps for `strong` leave headroom above the expected answer: 4096 for chat and resume evaluation, 3500 for Ask AI insights, 3600 for evaluation summaries.
- Scripts (`.mjs`), Supabase Edge Functions (Deno) and n8n workflow JSON cannot import the package. Each keeps one local constant (or, in n8n, the `model` field) that equals `AI_MODELS` and points back to `models.ts`. n8n changes reach the live instance only when the workflow is re-imported.
- Failed transcriptions are never saved as a transcript. `transcribe-recording` validates the JSON `text` field (`supabase/functions/transcribe-recording/transcription.ts`), logs only a fixed code and HTTP status on failure, never a provider body or parser message, and records the failure before anything is summarized or stored. The stand-up summary is the one Claude call: `SUMMARY_MODEL` in `transcribe-recording/providers.ts` (the production wiring that `index.ts` imports) is `claude-haiku-5-5` (no dated variant). Its request sends `output_config: { effort: "low" }` and `max_tokens: 2048` (adaptive thinking tokens count toward the cap), never `temperature`, `top_p`, `top_k` or an assistant prefill (each returns 400), and the parser joins every `text` block (thinking blocks are skipped; it does not read `content[0]`). It accepts text only when `stop_reason` is `end_turn`: `refusal` is stored as `refused`, any `max_tokens` is `truncated` and its partial text is discarded (a cut-off reply is never stored), and `pause_turn`, `tool_use` or a missing stop reason is `unexpected_stop`. A failed summary (`summary.ts`) is not fatal: the transcript is kept, `summary` is left `NULL`, and the audit row carries `summary_error_type` and `summary_error_code`, plus `summary_http_status` only when the failure had an HTTP response (HTTP errors and invalid JSON, not transport errors, missing keys or stop-reason failures).

**What the guard checks** (`tests/lib/ai-model-ids.test.ts`)

- It reads files git tracks (plus new, non-ignored ones) under `apps/`, `packages/`, `scripts/`, `supabase/functions/`, `n8n/` and `.github/workflows/` with a code or config extension: `.ts .tsx .mts .cts .js .jsx .mjs .cjs .json .yml .yaml .toml`.
- It does not read `supabase/migrations/` (append-only history), `docs/` or any `.md` file, `node_modules/`, build output (`.next*`, `dist/`, `build/`, `coverage/`, `.turbo/`), `tests/`, or ignored files. Add an extension to the test when a new executable file type appears.
- Ids are matched as `gpt-<version or known family>…`, `text-embedding-<version>…`, `whisper-<n>…`, `tts-<n>…` and quoted o-series ids, so look-alikes such as `data-testid="gpt-status"` are ignored.
- Two lists: retired ids (`RETIRED_IDS` for OpenAI, from the deprecations page; `RETIRED_ANTHROPIC_IDS` from the owner's list; each also covers its dated snapshots) and `POLICY_EXCLUDED` (`gpt-5.4*`, `gpt-5.2*`: not retired. OpenAI's announced cutoff is narrow, only EU data residency with `fast`/`priority` service from 2027-01-11, while the repo excludes these families everywhere as a deliberate, broader policy; `claude-haiku-4-5*`: previous generation, use `claude-haiku-5-5`). Claude ids are checked only against these lists, and a test sends a summary request through the production wiring (`generateSummary`, the function `index.ts` hands to the pipeline) with `fetch` injected and asserts the outbound `model` is `claude-haiku-5-5`, so changing the model fails it. Detection is built from the lists, so every listed id is found quoted, bare, or as a plain `model: o3-mini` YAML or env value, in `.ts`/`.mjs`/`.json`/`.yml`/`.sh` and the other scanned extensions. Ids computed at runtime and values set through the environment (`OPENAI_MODEL`, `EMBEDDING_MODEL`) are out of scope; check them when rotating.

**Rotating a model when OpenAI announces a deprecation**

1. Change the id in `packages/ai/src/models.ts` and update the "last checked" date in its header.
2. Add the retired id to `RETIRED_IDS` in `tests/lib/ai-model-ids.test.ts` (with its shutdown date, and the date you read the deprecations page) and update every local constant listed in `ALLOWED_CONSTANTS` there (scripts, Edge Functions, n8n workflows).
3. Check the new model's supported parameters (`temperature`, `reasoning_effort`, token caps) and adjust `modelRequestParams` if they differ.
4. Run `pnpm exec vitest run tests/lib/ai-model-ids.test.ts`. It fails on a deprecated id anywhere in tracked source, on a model id written outside `models.ts` and the allow-listed constants, and on a constant that differs from `AI_MODELS`.

---

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/ai/chat` | Any | Chat with AI assistant (streaming) |
| `POST` | `/api/ai/unified-chat` | AI chat roles | Unified assistant (v1 by default; v2 behind `UNIFIED_RAG_PIPELINE`) |
| `GET` | `/api/ai/sources` | Admin | List knowledge sources |
| `POST` | `/api/ai/sources` | Admin | Create knowledge source |
| `GET` | `/api/ai/sources/[id]` | Admin | Get source with chunk count |
| `PATCH` | `/api/ai/sources/[id]` | Admin | Update source (clears embeddings) |
| `DELETE` | `/api/ai/sources/[id]` | Admin | Soft-delete + clean embeddings |
| `POST` | `/api/ai/sources/upload` | Admin | Upload source file |
| `GET` | `/api/ai/sources/[id]/versions` | Admin | List source version history |
| `POST` | `/api/ai/sources/[id]/versions` | Admin | Restore a source version |

---

## POST /api/ai/chat

Send a message to the AI assistant. Uses RAG to retrieve relevant HR policy context, then streams a Claude response via SSE.

### Request

```json
{
  "message": "What is the leave policy for probationary employees?",
  "conversationHistory": [
    { "role": "user", "content": "previous message" },
    { "role": "assistant", "content": "previous response" }
  ]
}
```

### RAG Pipeline

```
User message
  ↓
OpenAI AI_MODELS.embedding → 1536-dim vector
  ↓
Supabase RPC: match_knowledge_embeddings(query_embedding, match_threshold: 0.5, match_count: 5)
  ↓
Top-5 relevant chunks assembled as context
  ↓
AI_MODELS.fast (low complexity) or AI_MODELS.strong (high complexity) with system prompt + context → streaming response
```

### System Prompt

The AI is instructed to:
- Be a helpful HR assistant for Control Hub
- Reference company policies when answering
- State clearly when information is not in the knowledge base
- Provide responses in clear, professional language

### Streaming Response

`Content-Type: text/event-stream`

```
data: {"type":"text_delta","text":"The leave policy"}
data: {"type":"text_delta","text":" for probationary"}
data: {"type":"text_delta","text":" employees states..."}
data: {"type":"message_stop"}
```

### Audit Logging

Each chat interaction is logged to `audit_logs` with:
- `action`: `ai_chat`
- `details`: `{ messageLength, hasContext, contextChunks }`

### Tracing (LangWatch)

When `LANGWATCH_API_KEY` is set, the route records the `ai-chat-request`, `supabase-pgvector-retrieval` and `openai-rag-generation` spans. By default they carry metadata only: user and thread ids, role, access levels, model, token usage, complexity, outcome, `ai.chat.question_chars`, `rag.query_chars`, `rag.query_includes_history`, `ai.chat.prompt_message_count`, `ai.chat.prompt_chars`, `ai.chat.answer_chars`, and each retrieved match's `sourceId`, `chunkIndex` and `similarity`. The question, search query, chunk text, source titles, prompt and answer are recorded only when the server env `LANGWATCH_CAPTURE_CONTENT` is exactly `true` (`isTraceContentEnabled` in `apps/web/src/lib/observability/trace-content.ts`).

With content on, admin-only chunk text is readable by anyone with access to the LangWatch project, whatever their role in the app. Any new span added to this route must use the same switch. With capture off, no span field (attribute, input, output, status message or exception event) may hold a value derived from user content, retrieved content or model or provider output, unless it is validated as a number, a boolean, a known enum label or a UUID. Caught errors are therefore replaced on spans by a fixed message plus, at most, an allow-listed error class name (`TraceSanitizedError` in `trace-content.ts`); the route's logs and responses still use the original error.

All spans from the Node.js runtime, not only this route's, also pass through `RedactingSpanExporter` before export, whatever the content switch says, and that is the only way a span leaves the process: `instrumentation.ts` passes its own `spanProcessors`, which turns off `@vercel/otel`'s default `auto` exporters (Vercel's runtime export, the `VERCEL_OTEL_ENDPOINTS` collector and `OTEL_EXPORTER_OTLP_*`), because they would export the original span. Do not add a `traceExporter` or another processor without wrapping its exporter in `RedactingSpanExporter`; `tests/lib/instrumentation-trace-export*.test.ts` fail if a default sink comes back. The exporter strips query strings, fragments and credentials from URLs and request targets, and finds URLs by pattern in every string a span carries: the name, attributes, status message, event and link attributes, exception messages and stack traces, glued to other text or not; anything query-shaped (`?name=value`, `&name=value`) in free text becomes `?<redacted>` even when no URL is recognized, and a fragment after a path is dropped. `http.target` becomes the route template when the span has a route. Secrets that sit in a path are redacted too: the Telegram bot token (`bot<redacted>`), the Inngest event key, the id after `/webhook/`, and any path segment of 32 or more token characters that is not a UUID or a slug. A storage URL is redacted from the first segment that could be an object key, so on the signed, public, authenticated, info, upload and image-render routes the bucket is redacted as well (`/storage/v1/object/sign/<redacted>`).

---

## POST /api/ai/unified-chat (v2)

The v2 handler runs only when the server sets `UNIFIED_RAG_PIPELINE=v2`; any other value, or none,
keeps v1 (D19). v2 streams one turn as server-sent events.

### Request

```json
{
  "message": "string (1-2000 chars)",
  "threadId": "uuid (optional; omitted starts a new thread)",
  "scopeHint": "performance (optional)",
  "periodKey": "YYYY-MM (optional, reflection questions)",
  "monthsBack": 0
}
```

The v1 `context` field is accepted until PR5 removes the selector; only `performance` has an
effect (it becomes `scopeHint`). Optional fields may be `null`. `conversationId` is ignored when
`threadId` is present (the PR5 client sends both). On its own (continuing a pre-unified
Knowledge or Reflections conversation) v2 returns `400` with a fixed, stable code the client can
recognize, before any other gate:

```json
{ "error": "This conversation is read-only. Continue in a new chat.", "code": "legacy_conversation_read_only" }
```

The client shows those conversations read-only with a "Continue in a new chat" action; there is no
server-side migration. Other invalid bodies, including unknown fields, return `400` with
`{ "error": "Invalid chat request" }` and no code.

### Gates, in order

| Status | When |
|--------|------|
| `400` | Body fails validation |
| `401` | No session |
| `403` | Role not allowed by the AI chat release gate |
| `404` | `threadId` is not the caller's live thread (checked through RLS, before the key and the limits) |
| `503` | `OPENAI_API_KEY` missing |
| `429` | `unifiedChat` (60 / hour) or `unifiedChatDaily` (300 / day) exhausted |

A new thread is created only after every gate passes.

### Stream

Each frame is `data: <json>`; the schema is `lib/ai/rag/stream-events.ts`.

| Event | Shape |
|-------|-------|
| `meta` | `{threadId, turnId}`, always first |
| `status` | `{phase, label}` |
| `sources` | `{sources: [{n, kind, sourceId, title, locator}]}` (titles only, no source text) |
| `delta` | `{text}` |
| `citations-final` | `{valid, removed, replaceText?}` |
| `done` | `{threadId, turnId, usesBsb}`, only after the turn and answer were committed; `turnId` is the `meta` one; `usesBsb` is true when meeting-note content reached the answer, cited or not (catalog titles included) |
| `error` | `{code, message}`; codes `rate_limited`, `unavailable`, `timeout`, `aborted`, `internal`, each with a fixed message |

A client abort cancels the model call and stores the turn as `aborted`; so does a client that
leaves after the last frame but before the write. A turn still generating
52 s after the request started (the route's `maxDuration` is 60 s) is stopped, stored as
`aborted`, and ends with one `timeout` error frame. Reflection questions run
through the performance insights library (admins only; pseudonymized; the answer is stored in the
insight tables and the unified turn keeps a pointer, `performance_message_id`).

### Storage, audit and traces

The turn and its answer are stored together by one call, `persist_unified_turn`, which only the
service role can execute. The route makes it after every gate (session, role, meeting-note gate,
kill switch, thread ownership) and passes the user id it authenticated; the database re-checks that
the thread is that user's live, open thread and, before storing meeting-note references, that the
user is still an active, email-confirmed admin. The call is idempotent on the turn id announced in
`meta`: a response lost in transit is retried with the same payload and the database returns the
first write's result, while the same turn id with a different payload is refused (`UTR01`). Any
failure rolls back both rows and the stream ends with `internal`. The answer's knowledge access
level is taken from the levels its sources had when they were retrieved (unknown counts as
admin-only). Nothing is deleted on failure. Errors are logged by class
plus SQLSTATE or HTTP status only, never message text, even with trace content capture on; span
exceptions carry the same fields. If the request limiter fails, the turn is allowed and the span
counts it (`rag.rate_limit_failed_open`). Each turn writes one
`unified_ai_query` audit row (counts, enum labels and timings; no question, answer or titles) and
one `unified-rag-turn` span with the same kind of attributes. With `LATENCY_TIMING_ENABLED=true`
the route logs `[unified_rag-timing]` events for `gates`, `ttft` and `total`, and sends a
`Server-Timing: unified_gates` header.

### Meeting-note kill switch

`AI_BSB_GENERATION_DISABLED=true` keeps meeting notes out of every answer: the v2 retrieval scope
excludes them, v1 skips its BSB engine, `/api/bsb/chat` returns `404` as if there were no notes,
and a reload shows the redaction notice for stored v2 answers that used notes. It is independent
of the pipeline flag and stays after PR6 removes v1.

### Reload

`GET /api/ai/unified-chat/conversations/unified/[id]?limit=500` returns the thread's newest turns
(`limit` 1-500, default 50). The PR5 client reloads a thread in one request with `limit=500`: one
final verdict (below) covers every answer in one response, which separately fetched pages can't
share, and one request spends the reload budget once. `data.nextCursor` is non-null when older
turns exist (more than `limit`); it is the `before` value for the next, older page, and `null` on
the oldest page. Pre-unified messages come with the oldest page only. A malformed `limit` or `before` returns `400`; a thread that isn't the caller's
returns `404` before the budget is spent. Reloads have their own budget, `unifiedChatReload`
(300 / hour, `429` when spent). Live note checks run once per distinct note snapshot, at most 6
at a time for the whole response (v2 and pre-v2 checks share the cap), and stop when the client
disconnects.

`data.conversation.reflectionPeriod` is the thread's stored reflection period,
`{ periodKey, monthsBack }`, or `null` while it is unset (no reflection question has set it yet;
the next one will). A stored period without a stored `months_back` reads as 3 months, the value a
turn uses. The thread list (`GET /api/ai/unified-chat/conversations`) returns the same
`reflectionPeriod` on each unified thread. The UI shows it read-only.

The response holds v2 answers with `answerVersion: 2` (and `version: 2` until PR6), `sources` in
exactly the stream's `{n, kind, sourceId, title, locator}` shape (no URL), `validCitations` (the
citation numbers still shown), `usesBsb`,
`status`, and citations as `{n, kind, sourceId, title, locator}`. A v2 answer that used meeting
notes is read only for an active, email-confirmed AI admin (with the kill switch off), and only if
every note it used still passes the live Google Doc check and the final verdict allows it;
otherwise the whole answer is replaced by the redaction notice. The final verdict is one database
statement, made after every other check of the response, that judges each answer showing note
content (v2 answers and pre-v2 note excerpts alike) against its exact note snapshots; if it fails,
every such answer is redacted. An answer built from admin-only knowledge documents is replaced
by "This answer used sources that are no longer available to you." for a reader who is no longer
an admin. Knowledge citations the caller can no longer read are dropped. A reflection answer is
read through RLS by its pointer; after the insight conversation's 30-day erase the reload says it
is no longer available. While the kill switch is on, note excerpts in pre-v2 turns are withheld
too.

`DELETE` on a unified thread first closes it (`close_unified_thread`): from then on it takes no new
reflection link and no new turn, and the same transaction returns every reflection conversation
linked to it or pointed at by its turns. Each is soft-deleted, so the 30-day erase covers all of
them, and then the thread. A reflection question still in flight ends with an error and deletes the
conversation it had created.

---

## Knowledge Sources

### Source Types

| Type | Description |
|------|-------------|
| `policy` | Company policies |
| `handbook` | Employee handbooks |
| `faq` | Frequently asked questions |
| `procedure` | Standard operating procedures |
| `guideline` | Guidelines and best practices |
| `other` | Uncategorized |

---

### GET /api/ai/sources (Admin)

List knowledge sources with filtering and pagination.

**Query Parameters:**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `search` | `string` | — | Search title or content |
| `sourceType` | `string` | — | Filter by source type |
| `isActive` | `boolean` | — | Filter active/inactive |
| `sortBy` | `string` | `created_at` | Sort column |
| `sortOrder` | `asc\|desc` | `desc` | |
| `page` | `number` | `1` | |
| `pageSize` | `number` | `20` | |

```json
{
  "data": [
    {
      "id": "uuid",
      "title": "Leave Policy 2026",
      "content": "Full policy text...",
      "source_type": "policy",
      "source_url": null,
      "file_path": "ai-knowledge/leave-policy.pdf",
      "is_active": true,
      "metadata": {},
      "created_by": "uuid",
      "created_at": "2026-01-15T00:00:00Z"
    }
  ],
  "pagination": { "page": 1, "pageSize": 20, "total": 12, "totalPages": 1 }
}
```

### POST /api/ai/sources (Admin)

Create a knowledge source.

```json
{
  "title": "Leave Policy 2026",
  "content": "Full policy text here...",
  "sourceType": "policy",
  "sourceUrl": null,
  "filePath": null,
  "isActive": true,
  "metadata": {}
}
```

Action is audit-logged.

### GET /api/ai/sources/[id] (Admin)

Get source detail including chunk count from `knowledge_embeddings`.

```json
{
  "data": {
    "id": "uuid",
    "title": "Leave Policy 2026",
    "content": "...",
    "source_type": "policy",
    "is_active": true,
    "chunk_count": 15,
    "created_at": "2026-01-15T00:00:00Z"
  }
}
```

### PATCH /api/ai/sources/[id] (Admin)

Update a knowledge source. **When content changes, existing embeddings are deleted** to force re-embedding.

```json
{
  "title": "Leave Policy 2026 (Updated)",
  "content": "Updated policy text...",
  "isActive": true
}
```

After update, the `generate-embeddings` Edge Function should be triggered to re-chunk and re-embed the content.

### DELETE /api/ai/sources/[id] (Admin)

Soft-delete the source and clean up associated `knowledge_embeddings` records (hard-deleted).

---

## POST /api/ai/sources/upload (Admin)

Upload a file to use as a knowledge source.

### Request

`Content-Type: multipart/form-data`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `file` | `File` | Yes | Document file |

### Constraints

| Constraint | Value |
|------------|-------|
| Max size | **10 MB** |
| Allowed MIME | `application/pdf`, `application/msword`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`, `text/plain`, `text/markdown` |

### Storage

Files are stored in the `ai-knowledge` bucket as: `{userId}_{timestamp}_{filename}`

### Embedding Pipeline

After upload, the `generate-embeddings` Supabase Edge Function is triggered via a fire-and-forget fetch:

1. Extracts text content from the uploaded file
2. Chunks text into segments
3. Generates embeddings via OpenAI `text-embedding-3-small`
4. Stores chunks + embeddings in `knowledge_embeddings` table (pgvector)

### Response

```json
{
  "data": {
    "id": "source-uuid",
    "title": "uploaded-file.pdf",
    "source_type": "policy",
    "file_path": "ai-knowledge/user_123_file.pdf",
    "is_active": true
  }
}
```

---

## GET /api/ai/sources/[id]/versions

List the version history for a knowledge source. Uses the `get_knowledge_source_versions` database function.

### Authentication

Requires `admin` or `super_admin` role.

### Response

```json
{
  "data": [
    {
      "version_id": "uuid",
      "source_id": "source-uuid",
      "title": "Employee Handbook",
      "content": "...",
      "version_number": 3,
      "changed_at": "2026-03-07T10:00:00Z",
      "changed_by": "user-uuid"
    }
  ]
}
```

---

## POST /api/ai/sources/[id]/versions

Restore a knowledge source to a specific previous version. Uses the `restore_knowledge_source_version` database function.

### Authentication

Requires `admin` or `super_admin` role.

### Request Body

```json
{
  "versionId": "version-uuid"
}
```

### Response

Returns the restored source record.

---

*Last updated: 2026-03-08*
