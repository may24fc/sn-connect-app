# AI API

> Audience: Developers

AI assistant using Retrieval-Augmented Generation (RAG) over Knowledge documents, approved meeting notes (admins only) and 5% reflections (admins only). One route, `POST /api/ai/unified-chat`, streams the answer as Server-Sent Events. (`/api/ai/chat` and `/api/bsb/chat` were removed in PR6.)

**Related hooks:** `useKnowledgeSources`  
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
| `POST` | `/api/ai/unified-chat` | AI chat roles | Unified assistant (streamed events) |
| `GET` | `/api/ai/sources` | Admin | List knowledge sources |
| `POST` | `/api/ai/sources` | Admin | Create knowledge source |
| `GET` | `/api/ai/sources/[id]` | Admin | Get source with chunk count |
| `PATCH` | `/api/ai/sources/[id]` | Admin | Update source (clears embeddings) |
| `DELETE` | `/api/ai/sources/[id]` | Admin | Soft-delete + clean embeddings |
| `POST` | `/api/ai/sources/upload` | Admin | Upload source file |
| `GET` | `/api/ai/sources/[id]/versions` | Admin | List source version history |
| `POST` | `/api/ai/sources/[id]/versions` | Admin | Restore a source version |

---

## Removed routes (PR6)

`POST /api/ai/chat` (knowledge chat) and `POST /api/bsb/chat` (meeting-note chat) are gone, along
with the `useAIChat` hook and the `UNIFIED_RAG_PIPELINE` flag. Their only callers were the v1
composition in `/api/ai/unified-chat` and the unused hook. Neither path exists any more: a request
gets the framework's `404`, or the middleware's `401` when signed out.
`/api/performance/insights/chat` stays (Q4 default): the Insights surface (`usePerformanceInsights`)
still posts to it, and the unified route reaches the same Insights library directly. No `gpt-4o` or
`gpt-4o-mini` id remains on the chat path (acceptance criterion 15); chat models come from
`AI_MODELS` only, and `tests/lib/ai-model-ids.test.ts` guards that.

### Tracing (LangWatch)

When `LANGWATCH_API_KEY` is set, each turn records one `unified-rag-turn` span (the Insights
library records its own spans for reflection answers). By default spans carry metadata only: user
and thread ids, turn id, `rag.include_bsb`, intent and its source, status, counts (`rag.sources`,
`rag.bsb_notes`, `rag.markers`, `rag.citations_valid`, `rag.markers_removed`, candidates selected),
token usage, model, and timings. The question, search query, chunk text, source titles, prompt and
answer are never recorded by this route. `LANGWATCH_CAPTURE_CONTENT` is still read for caught
errors: only when it is exactly `true` (`isTraceContentEnabled` in
`apps/web/src/lib/observability/trace-content.ts`) is an error's message and stack recorded.

With capture off, no span field (attribute, input, output, status message or exception event) may
hold a value derived from user content, retrieved content or model or provider output, unless it is
validated as a number, a boolean, a known enum label or a UUID. Caught errors are therefore replaced
on spans by a fixed message plus, at most, an allow-listed error class name (`TraceSanitizedError`
in `trace-content.ts`, applied by `recordTraceException`); logs carry the error class name only.

All spans from the Node.js runtime, not only this route's, also pass through `RedactingSpanExporter` before export, whatever the content switch says, and that is the only way a span leaves the process: `instrumentation.ts` passes its own `spanProcessors`, which turns off `@vercel/otel`'s default `auto` exporters (Vercel's runtime export, the `VERCEL_OTEL_ENDPOINTS` collector and `OTEL_EXPORTER_OTLP_*`), because they would export the original span. Do not add a `traceExporter` or another processor without wrapping its exporter in `RedactingSpanExporter`; `tests/lib/instrumentation-trace-export*.test.ts` fail if a default sink comes back. The exporter strips query strings, fragments and credentials from URLs and request targets, and finds URLs by pattern in every string a span carries: the name, attributes, status message, event and link attributes, exception messages and stack traces, glued to other text or not; anything query-shaped (`?name=value`, `&name=value`) in free text becomes `?<redacted>` even when no URL is recognized, and a fragment after a path is dropped. `http.target` becomes the route template when the span has a route. Secrets that sit in a path are redacted too: the Telegram bot token (`bot<redacted>`), the Inngest event key, the id after `/webhook/`, and any path segment of 32 or more token characters that is not a UUID or a slug. A storage URL is redacted from the first segment that could be an object key, so on the signed, public, authenticated, info, upload and image-render routes the bucket is redacted as well (`/storage/v1/object/sign/<redacted>`).

---

## POST /api/ai/unified-chat

Streams one turn as server-sent events. Rollback is a revert or a Vercel rollback: there is no
flag and no v1 fallback (D19, owner decision 2026-12-12).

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

### Earlier turns and picking from a list

Before a turn runs, the route loads what earlier turns left (`loadConversationState` in
`lib/ai/rag/conversation.ts`): the last 6 questions through the caller's RLS client, and one
`read_unified_turn_state_v2(p_user_id, p_turn_ids)` call for their stored state (until v2 is
deployed everywhere, a `PGRST202` falls back to `read_unified_turn_state`, which never returns a
meeting-note answer; any other error is not retried). The state is
text-free (source ids and fixed values): the options a turn listed in display order, the subject
it summarized or compared, and what picking an option does. Earlier answers never reach the answer
prompt; only the follow-up planner may see up to two earlier answers, from documents, meeting
notes or both (below). v2 returns a meeting-note answer only to a caller who passes the full note
gate (admin role, active, email confirmed) and only while the turn still has its note snapshots
(not redacted or purged); it never returns a performance answer. A turn that used meeting notes is left out entirely when the caller is out of meeting-note
scope (kill switch, demotion), and so is a turn built from admin-only documents for a reader
without that access level. A redacted, unfinished or pre-state turn contributes its question only.
If the state read fails, the turn runs with earlier questions only.

A bare pick ("1", "Number 2", "#3", "option 2 please", "the first one", "the last one") right after
a list is decided on the message alone, with no extra classification call (no intent or planner
model): the server summarizes exactly that option (or, for a topic list, searches only that
source), using the list question's own words as the request. The summary or answer itself is
still written by the generation model. A list counts only if its turn is the thread's actual
latest turn, counted before any exclusion: a later turn the caller can no longer see (RLS after a
demotion) or one skipped by the kill switch still counts, and the same rule applies to carrying
the previous answer's sources. The option still goes through the normal checks: a document is
read through the caller's RLS with the scope's access levels and lifecycle filters (for a topic
list, before any embedding or search, and only that document's chunks are kept; their text is then
re-read through the caller's RLS, joined to an active source at an allowed level, and only that
text reaches the model); a meeting note
goes through the full live gate at exactly the version and revision the list showed, so a note
edited and re-approved since is not used. If there is no live list to pick from (none shown,
purged, redacted, expired, kill switch, a list from before this release, or an index out of
range), the reply is a fixed "I don't have a current list to pick from. Ask again and I'll list
the options." with no provider call of any kind (no embedding, search or generation).

### Follow-ups (planner)

Any other message in a thread with history goes to a planner (`lib/ai/rag/planner.ts`): one
fast-tier JSON call with a 3 s timeout, which ends when the client aborts. If it fails (timeout,
invalid JSON, error), the turn takes the rules path with no second model call. The planner sees the
earlier questions, the current message and the items it can point at. Each item has an opaque
per-turn label: `O1..O8` for the latest list's options (offered only when the list's distance from
the current turn is verified), `S1..S2` for the subject of the latest answer, and `R1..R4` for
sources an earlier answer cited. Every item is re-gated before its title is shown (live gate for a
meeting note, caller RLS for a document). It may also see up to two earlier answers, from
documents and meeting notes alike (plan §13): at most 1,500 characters each, neutralized, with
`[n]` written as `(n)`, and framed as data. Right before the planner input is built, an answer is
replayed only if every document it cited is readable through the caller's RLS and every meeting
note it recorded passes the live gate for this caller (its own gate call) at exactly the stored
snapshot (same revision and version). It also needs the caller's meeting-note scope and must fit
the stored-ref cap (50). Any failure drops that answer whole. The loader reads at most four
candidate answers; the two-answer cap counts only answers that passed every check, so earlier
answers that fail can't crowd out one that passes.

The plan is strict JSON (schema `rag_plan`, built per turn):

| Field | Type | Use |
|---|---|---|
| `action` | `pick`, `summarize`, `answer`, `compare`, `catalog`, `performance`, `chitchat`, `out_of_scope` or `clarify` | the fixed step to run |
| `refs` | up to 4 labels, an enum of this turn's labels | a label not offered is dropped |
| `standaloneQuery` | string | the rewrite; a search query only (see below) |
| `subqueries` | up to 4 strings | extra compare sides (see below) |
| `sourceKinds` | `any`, `documents` or `meeting_notes` (one value) | restricts the turn's sources |
| `confidence` | `high` or `low` | `low` asks or searches everything |

There is no title or topic field; a `request` or `topic` the model sends anyway is discarded. A
`pick` must name exactly one `O` label and a `summarize` at most one label, or the turn takes the
rules path. The whole output is validated, whatever was offered. Before any step runs, the server
admits the plan:
- `standaloneQuery` is the search query and `subqueries` count as compare sides, whether the
  planner saw document titles, meeting-note titles or replayed answers (plan §13).
- Provenance: the free text is read only where it drives retrieval (a planned answer search and a
  compare's sides). That read records every meeting note the planner saw: offered titles, and
  every snapshot of every replayed note answer. The stored turn then carries those notes' refs
  (one per note; the lower revision if two differ), so it is admin-only, flagged as a meeting-note
  turn, and redacted with the note. This applies even if the rewrite is then kept out of the
  answer prompt as ungrounded. Paths that don't read the text (pick, catalog, a clarify that
  re-lists pending options, a compare that asks which two) store no provenance from titles. A
  `clarify` with no list pending falls through to the planned answer search, which reads the text
  and records provenance. The delegated reflection turn gets none of the text.
- Note-shaped structure: when a replayed meeting-note answer was in the planner input and the
  server runs that plan (any action; the rules fallback is not the plan), the turn stores every
  replayed note's snapshot even if the text is never read. A note title alone stays
  structure-only. A `performance` plan made after a replayed note answer is not delegated (the
  reflection path can't carry note refs); the rules path decides (`rag.plan_fallback =
  note_replay`).
- Final check before the planner: after every read that builds the input and after the "Reading
  the conversation" status, one check covers the exact note snapshots about to be sent (titles at
  their gated snapshot, replays at their recorded ones): Drive first, then one statement
  (`bsb_caller_snapshots_eligible`, service role only) that judges the authenticated caller
  (admin role, active, email confirmed) with each snapshot, all in one SQL statement so the
  caller and the notes are read at the same instant. Items that fail are dropped
  (`planner_gate`), the input is rebuilt from the rest and the planner is called with no wait in
  between. Without a verified caller no note is sent.
- One snapshot per note: a note seen at two snapshots in one turn (a title and a replay, or two
  replays) is left out of the planner input entirely (`snapshot_conflict`). If the answer would
  then use a note at a different snapshot than the planner read, it is withheld before any model
  call, with no citation; the stored refs keep the older snapshot, so the turn is redacted
  (`rag.provenance_conflict`). The same check runs before any server-rendered reply (catalog,
  topic view, summary options, re-lists): one that would name a note at another snapshot is
  replaced by the withheld reply, with no list stored.
- Embedding requests for a query derived from meeting-note input are sent once (no app or SDK
  retry).
- A turn that read the planner's text after document input, or ran a plan made after an answer
  that drew on documents, is stored as using documents (`context_used`), so a later notes-only
  request never replays it as a notes-only answer (`rag.document_input`).
- The
  rewrite (at most 500 characters) also reaches the answer prompt, inside a data-framed
  `<rewritten_request>` block, never as the question. Whatever the planner was shown (earlier
  answers, meeting-note or document titles, or nothing), it does so only if it is grounded
  (unconditional since 2026-12-13): every content word (case-folded, function words ignored) must appear in the caller's current or earlier questions, or in the text of the
  sources in this answer prompt. Titles never ground a rewrite (live run 3): a title can carry an
  instruction the planner read, and it stays in its data-framed `title` attribute instead of being
  promoted into `<rewritten_request>`. A rewrite can then pick out what the caller meant ("the
  second point" → partner leave) but adds no fact or token of its own. The check reads the prompt's
  rendered strings (the capped, neutralized rewrite; neutralized source text; the questions as
  shown), prepared once and then only concatenated, so a word that exists only before
  neutralization grounds nothing. Both sides are normalized the same way, and only normalized (PR4
  live run 2): NFKC and case folding; clitics after a straight or curly apostrophe dropped
  ("Rivera's" → "rivera"); number words and ordinals as numerals ("second", "2nd" → "2"; "four" →
  "4"); and the request nouns of the request verbs ("details", "information") ignored like "tell"
  and "explain". Polarity is content and needs the user's words (reviews r4, r5; fail closed): a
  negator in the rewrite (the closed list shared with the catalog rules: not, no, never, neither,
  nor, none, nobody, nothing, nowhere, without, cannot; "doesn't" reads as "does not") is
  grounded only by this question or an earlier one, never by a source body, so "Don't publish the
  roster" is ungrounded against a body saying "Publish the roster. Do not edit it". Plurals are not
  folded: "partners" does not ground "partner" (an accepted cost: such a rewrite feeds retrieval
  only). One inflection folds, one way (after the live run on 588b6e50; review r6): a rewrite word
  ending in "-ing" or "-ed" has exactly one candidate base, and only that base, where shown, grounds
  it. A doubled final consonant is undone ("planned" → "plan", "stripped" → "strip"); else a stem
  ending consonant-vowel-consonant (final consonant not w/x/y) takes "e" ("stored" → "store",
  "striped" → "stripe"); else the stem is the base ("booking" → "book"). Both the stem (before any
  added "e" or undoing) and the base need at least 4 letters, so "thing", "string" and "bring"
  never fold, "moped" (stem "mop") is never grounded by "mope", and "hoped" no longer folds to
  "hope" (an accepted cost; re-check r6). It fails closed: "striped" is
  not grounded by "strip", nor "opened" ("opene") by "open". Shown words are never folded (a body's
  "booking" does not ground "book"), and negators are unaffected. A word, number or name nobody showed is still ungrounded. An
  ungrounded rewrite feeds
  retrieval only, and the span records `rag.rewrite_ungrounded = true` (no text).
- An explicit documents-only request is decided by rules on the caller's message, before anything
  else runs: it must be exclusive ("only from the knowledge base", "just the documents",
  "documents only", "not the meeting notes") and name no note kind (meeting, note, transcript,
  huddle, call, minutes) except a negated one; or the whole message is a source pivot, the source
  phrase plus filler ("and in the knowledge base?", "what about in the documents?", "check the
  knowledge base"). An additive mention means "also" and never restricts: "not just / not only /
  as well as / also / in addition to … the knowledge base", "the documents too" (the same for
  meeting notes). It removes meeting notes from the turn's scope before
  the planner input is built and before either execution path (planner plan or rules fallback), so
  no note title is offered and no note reaches any gate, quota or prompt. Anything else ("what does
  it say in the knowledge base, and what did Alex say yesterday?", or a comparison that names a
  transcript) is left to the planner, so note answers stay reachable. No note-backed answer is replayed either.
- The mirror, explicit meeting-notes-only, needs explicit source wording: an exclusive word with a
  meeting-note source noun ("only the meeting notes", "transcripts only") or a negation aimed at
  the document source ("not from the documents", "excluding the knowledge base"). "Just note what
  changed", "what happens if there are no documents?" and a bare "not the documents" don't
  restrict on their own, but a bare exclusion never vetoes one ("only the meeting notes, not the
  documents" is notes-only). It must name no document kind except a negated one. A whole message
  that is a meeting-note source pivot ("and in the meeting notes?", "what about the transcripts?")
  also restricts, the mirror of documents-only; bare "notes" doesn't. It offers no document title
  and replays no answer that used documents, sets `sourceKinds` to `meeting_notes`, and reads no
  document on either path.
- A planner-chosen `sourceKinds: "documents"` applies from execution onward: note titles offered
  to the planner were already re-gated and shown to it, but nothing note-backed runs after.
- Whatever runs, the turn's knowledge access level is raised to the highest level among the
  documents and replayed answers the planner read (the delegated reflection turn included).

The steps:
- **pick**: the list's own pending action on that option, with the list question plus the new
  message as the request ("the follow-up one, just the action items"); a bare pick uses the list
  question alone.
- **summarize** a ref; with no ref, a document named in the caller's own message (title rules),
  never a title the model wrote. A summarize of an option of a list that asked "Which one should I
  summarize?" runs as the **pick** of that option (the same choice; the list question stays the
  request).
- **answer** scoped to refs: nothing is broadened. If the scoped sources are weak, the reply is
  "I couldn't find that in the selected source. Ask me to search everything."
- **compare**: one search per distinct source among the refs (two labels for one source are one
  side) plus one unscoped search per admitted subquery. With fewer than two sides it asks: the
  pending list again, or "Which two things should I compare? Name both, or ask me to list the
  options first."
- **catalog**: the inventory, or a topic view when the caller's message names a topic (rules). The
  planner prompt names overview questions ("what do you know about X?") as catalog, not answer.
  The planner proposes, the rules dispose: a planner `catalog` runs only when the caller's own
  words are catalog-shaped (a topic overview, list or inventory wording, or a collection summary;
  `classifyByRules`). Otherwise the turn runs as `answer`, and the span records
  `rag.catalog_coerced = true`. The coercion happens before any of the plan's scope applies
  (review r3): the answer keeps nothing of the rejected plan (no refs, `sourceKinds`, rewrite or
  subqueries). It searches the kinds the caller's words restrict to, else every kind, with the
  caller's own words as the query. Live run 2: a note title telling the planner to copy a token
  "into topic" turned a mileage question into the inventory. This applies to every planner
  `catalog`, whatever its confidence. The inventory is guarded at the sink (review r5):
  `catalogTurn` decides what any catalog renders from the caller's words, whoever routed the turn
  there (planner, intent model or rules). A message with any negator (the closed list in
  `negation.ts`: not, no, never, neither, nor, none, nobody, nothing, nowhere, without, cannot,
  "n't") is answered. A topic renders a topic view of it ("all/every/each X" is a topic view of
  X). With no topic, the full inventory renders only when the whole message is on a short
  anchored allowlist (`isBareCollectionRequest`): "list/show/summarize everything", "list/show
  (me) all (the) documents/sources/notes/meeting notes/files", "what do/have you got/have" or
  "what's in the knowledge base", "what documents/files/notes/meeting notes/sources/policies do you
  have (access to)", "summarize all (the / of the) knowledge/documents/notes/sources (you have / in
  the knowledge base)" or "what knowledge/information do you have", with an optional "please",
  "can you", "could you" or "show me" before it and "?", "." or "!" after. Any other catalog is
  answered as a lookup of the caller's own words under their own scope (`rag.catalog_coerced`):
  "Summarize everything you know" or "What documents do you have, and what is the mileage rate?"
  gets an answer, not the inventory. Only a bare request overrides a planner `answer` or an intent-model reply.
- **clarify** (with options pending): the server re-lists the pending options itself (`Which one do you mean?`). Right
  before it is shown, each option is checked again: first each document through the caller's RLS,
  then, as the last check before the list is rendered and stored, each meeting note through the
  live gate at the exact snapshot the list showed. Only the options that pass are
  shown and stored, renumbered; if none passes, the reply is the no-list reply. A low-confidence
  plan also clarifies when options are pending. With nothing pending, `clarify` and a
  low-confidence plan run the planned answer search unscoped (which reads the planner's text, so
  provenance applies).
- `sourceKinds: "documents"` (explicit or planner-chosen): from execution on, meeting notes are out
  of scope (retrieval, title resolution, the topic view and every option), so no note reaches the
  gate, the quota or a prompt during execution.

A confident greeting or thanks ("thanks", "hi there") is answered with the fixed reply before
the planner: no earlier answer is replayed or checked and nothing is stamped.

While the planner model runs, the stream sends `{phase: "reading", label: "Reading the
conversation"}`.

### Storage, audit and traces

The turn, its answer and its text-free state are stored together by one call,
`persist_unified_turn_v2`, which only the service role can execute (until that function is
deployed everywhere, a `PGRST202` from it falls back to `persist_unified_turn`, without state, but
only when no earlier attempt in the request lost its response; once a v2 write may have committed,
the request never falls back). The route makes it after every gate (session, role, meeting-note gate,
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
one `unified-rag-turn` span with the same kind of attributes (including `rag.plan_source`
`none|shortcut|model|rules|fallback` (`rules`: history but no planner configured), `rag.plan_action`,
`rag.plan_confidence`, `rag.plan_refs`, `rag.plan_fallback`, `rag.referents_offered`,
`rag.replayed_answers`, `rag.replayed_note_answers`, `rag.planner_text_used`, `rag.provenance_notes`, `rag.provenance_conflict`, `rag.document_input`, `rag.clarified`, `rag.scoped_no_broaden`, `rag.rewrite_ungrounded`, `rag.catalog_coerced`, `rag.executed_action` (the step the server ran: `answer|pick|summarize|compare|catalog|clarify|fixed|delegated`, or `none`; separate from the intent label), `rag.admitted_kinds` (the source kinds of the plan the server ran, after the caller's restriction and a catalog coercion: `any|documents|meeting_notes`, or `none` without a plan), `rag.state_missing`, `rag.state_stored` (true only when the database kept the
answer with its state) and `rag.referents_dropped.<reason>`, including `latest_hidden`, `replay_unreadable`, `replay_note_gate`, `replay_out_of_scope`, `replay_ref_budget`, `planner_gate` and `snapshot_conflict`). The
audit row adds `plan_action`, `replayed_answers`, `replayed_note_answers`, `replay_gate_failures`, `planner_gate_drops`, `provenance_notes` and `provenance_conflict`. With `LATENCY_TIMING_ENABLED=true`
the route logs `[unified_rag-timing]` events for `gates`, `context` (the earlier-turn load),
`referents` (re-gating the planner's items), `plan` (the planner call), `ttft` and `total`, and sends a
`Server-Timing: unified_gates` header.

### Meeting-note kill switch

`AI_BSB_GENERATION_DISABLED=true` keeps meeting notes out of every answer: the v2 retrieval scope
excludes them, so the assistant answers from knowledge documents and reflections only, and a
reload shows the redaction notice for stored answers that used notes. It is read in
`resolveRetrievalScope` (`lib/ai/rag/scope.ts`), the one place a turn's BSB access is decided,
and `tests/lib/rag-retrieve.test.ts` and `tests/api/unified-ai-chat-route.test.ts` cover it.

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

The response holds v2 answers with `answerVersion: 2` (and the older alias `version: 2`, which PR6 left in place), `sources` in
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
too. Turns stored before the unified pipeline (`answer_version` 1) are rebuilt from their old
columns with a live recheck of any meeting-note reference (`lib/ai/unified-answer.ts`,
`lib/ai/unified-bsb.ts`); PR6 retired the route that wrote them, not the reader.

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

Upload a file to use as a knowledge source. Rate limited per user (`knowledge upload`, 50/hour).

### Request

`Content-Type: multipart/form-data`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `file` | `File` | Yes | Document file |
| `title` | `string` | Yes | Source title |
| `description` | `string` | No | Free-text description |
| `tags` | `string` | No | Comma-separated tags |
| `access_level` | `'all' \| 'admin'` | No | Defaults to `all` |

### Constraints

| Constraint | Value |
|------------|-------|
| Max size | **10 MB** (compressed upload) |
| Accepted types | PDF (`.pdf`), Word (`.docx`), plain text (`.txt`), Markdown (`.md`) |
| Not accepted | Legacy binary Word (`.doc`, or MIME `application/msword` without a `.docx` name): `400` with "Old Word (.doc) files are not supported. Open the file in Word, save it as .docx, and upload that." Nothing is stored. |

The file type comes from the extension only (an extension is required). A declared MIME type that contradicts it is a `400`; an empty or `application/octet-stream` type is accepted. The bytes are then checked before anything is stored, and a mismatch is a `400`: a PDF must start with `%PDF-`; `.txt`/`.md` must be valid UTF-8 with no NUL or binary control bytes; a `.docx` must be a ZIP with `[Content_Types].xml` and `word/document.xml`.

#### Reading a .docx

A `.docx` is read before anything is stored, by `extractDocxText` (`apps/web/src/lib/docx/extract-docx-text.server.ts`), which every route that reads Word files uses. Both steps run in a `worker_threads` Worker with heap limits, inside a child process (`docx-extract-worker.cjs`, forked with `child_process.fork`), never in the server process:

1. **Package check (inflate budget).** First the central-directory records JSZip will read are counted, before JSZip opens the archive: the walk starts from the last end-of-central-directory record, as JSZip does, and follows each record by its own lengths with bounds checks, so a ZIP stored inside an entry is not counted. JSZip reads records for as long as their signature continues and ignores the count and size in the end record, so this is the count that matters; more than 1,000 is refused, and a zip64 archive is refused as not a Word package. Then at most 1,000 entries, 20 MiB inflated per entry and 50 MiB in total. Each entry is inflated as a stream, its output discarded and the bytes that actually come out counted (sizes declared in the ZIP headers are not trusted); the check stops once a budget is exceeded, and the overshoot is bounded by the output of one input block (about 16.5 MiB). This bounds inflated bytes only, not the cost of parsing.
2. **Parse.** mammoth reads the raw text. Its XML parser (xmldom) builds the whole document in memory, and its cost is not bounded by any byte budget: a few KiB of compressed XML can need more than 1 GB of heap, and one element with many attributes takes quadratic time (60,000 attributes take about 17 s). The Worker's `resourceLimits` bound its heap: a 256 MiB old generation and a 16 MiB young generation (enough for an 8 MiB `document.xml`, which already yields more than the 2,000,000-character text cap). A deadline bounds its time: the child is killed when it passes (20 s on this route). The text is cut at 2,000,000 characters.

**Why a Worker inside a clean child.** V8's heap flags are process-wide and override a Worker's `resourceLimits`. `next dev` starts the server with `--max-old-space-size` set to half the machine's memory, and `NODE_OPTIONS` can do the same, so a Worker in the server process asked for 256 MiB got gigabytes and a crafted file parsed in the server's memory. A child process alone, with its heap fixed by its own flags, fixes that, but V8 then aborts the whole child at the limit, and the server can only guess from the exit and stderr that it was out of memory. So the two are nested:

- The child is started clean: `execArgv` is empty (none of the server's flags, preloads or inspector options), and its environment holds only `SYSTEMROOT` (Windows needs it to load its networking and crypto libraries), `TEMP`, `TMP` and `TMPDIR` (so `os.tmpdir()` is where the server has it), matched case-insensitively. No app secret reaches it, and no `NODE_*` variable in any casing (`NODE_OPTIONS` can carry heap flags and `--require` or `--import` hooks; Windows reads variable names case-insensitively, so `Node_Options` counts). Windows adds its own defaults (`PATH`, `USERPROFILE` and the like) to every child. Its stdout and stderr are discarded: a crash's output can quote document text.
- Inside it, the Worker has the `resourceLimits`; with no flags in the process they hold. V8 sizes its heap at 280 MiB (old + 1.5 x young). Before loading jszip or mammoth, the Worker checks that both limits and the heap V8 gave it are finite and positive and that the heap is at most old + 2 x young; otherwise it reads nothing and reports `heap_uncapped`. The child also refuses limits on its command line that are not positive numbers, and the server resolves both limits to their defaults and refuses invalid ones before starting anything.

**Starting, and killing the child.** The server passes its own PID, its deadline plus 2 s, and the two limits on the child's command line. The child does no work unless the server is its parent (exit code 72). It starts the Worker, which checks its heap and loads the packages, and only then says `ready`; the server sends the file after that. A deadline before `ready` is the server's state (`start_timeout`, `unavailable`); after it, the file's (`timeout`). After sending a result the child exits by itself (code 0), and the server kills it (SIGKILL) if it has not within 1 s; every other outcome (the deadline, a late or malformed result, a failed send, an error, an abort) kills it at once. The slot is released when the child has exited. The child's main thread never parses, so its own guards keep running whatever the Worker does: it exits at its own deadline (code 70), and when the server is gone (code 71), seen as the IPC channel closing or its parent PID changing. On Windows a child is also in its parent's job object and dies with it; on Linux, without these guards a child outlives a killed server. Verified on Linux with Node 20 and 24: a child whose server is killed mid-parse is gone within about 50 ms.

**Out of memory.** When the Worker reaches its heap limit only the Worker ends, with `ERR_WORKER_OUT_OF_MEMORY`. The child reports `out_of_memory` (`unreadable`) and exits normally; the error itself is never forwarded. The Worker ending any other way without a result is `worker_crashed`, and so is the child exiting or being killed for any reason without a result (`unavailable`): nothing is inferred from an exit code or from output.

**Aborting.** A caller can pass an `AbortSignal`; the knowledge upload route passes the request's, so a client that goes away stops its extraction. A queued file is removed at once, a running child is killed, and the call is `unavailable` (`aborted`). Bulk import and the résumé parser do not pass one.

**Admission.** One child runs at a time per server process. Up to 4 more files can wait, first in first out, holding at most 40 MiB of input between them; a file that does not fit is refused at once. Deadlines use the monotonic clock and cover the wait. A file only starts with a minimum run window left before its deadline: 5 s, or half the caller's timeout when that is shorter. This is checked when the file reaches the front of the queue and again just before its child is started (after the worker file and packages are looked up). A file left with less time is not started and the call is `unavailable`, because a cut-off then would say nothing about the file. A queued file stops waiting once only its window is left. A result that arrives after the deadline is discarded. The slot is handed to the next file only after the previous child has exited.

**Cost.** Each file starts a fresh process and a Worker that loads mammoth and jszip. Measured on Linux in Docker (21 runs each, p50, Node 20 / Node 24): a bare child process start with one message round trip 21 / 24 ms; the child started until `ready` (Worker running, packages loaded) 109 / 146 ms; a whole small valid `.docx` through `extractDocxText` 147 / 209 ms. Earlier figures for the previous designs (365 to 409 ms) came from a run on a loaded machine and are not comparable.

**Outcomes.** A failure is either `unreadable` (the file's fault, and the same bytes will fail again) or `unavailable` (the server's state; worth retrying). Responses from this route:

| Outcome | Status | Error message | Stored |
| --- | --- | --- | --- |
| Package over the inflate budget or entry limit (`unreadable`) | `400` | "This Word file is too large once unpacked. Save a smaller copy as .docx and upload that." | Nothing |
| Not a Word package, missing parts, corrupt entry (`unreadable`) | `400` | "This is not a valid .docx file. Open it in Word, save it as .docx, and upload that." | Nothing |
| Parse error, out of heap, past the deadline while running (`unreadable`) | `400` | "This Word file could not be read. Open it in Word, save it as .docx, and upload that." | Nothing |
| Queue full, too little time left to start, worker file or packages missing, child failed to start or not ready by the deadline, child or Worker ended for any other reason, heap limits invalid or not in force, client went away (`unavailable`) | `503` | "Word files cannot be read right now. Try again in a few minutes." | Nothing |

Failures are logged as `docx_extraction_failed` with a fixed `cause` only: `timeout`, `late_result`, `out_of_memory`, `parse_failed` (unreadable; only these say something about the file) and `queue_full`, `queue_expired`, `no_time_left`, `worker_missing`, `spawn_failed`, `start_timeout`, `worker_crashed`, `worker_unavailable`, `heap_uncapped`, `bad_message`, `aborted` (unavailable).

**Worst-case memory per server instance** (the server process and its one child) for Word reading (the input sizes assume this route's 10 MB upload limit):

| Part | Bound |
| --- | --- |
| Worker V8 heap: 256 MiB old generation + 16 MiB young generation, as V8 sizes it | 280 MiB |
| Child fixed overhead (process, Node bootstrap, the Worker with mammoth and jszip loaded; resident memory at `ready` measured 60 MiB with Node 20 and 77 MiB with Node 24 on Linux, peak at a small file's result 63 / 82 MiB) | about 82 MiB |
| Inflated package data held outside the heap (ArrayBuffers are not covered by the heap limit), bounded by the inflate budget | 50 MiB |
| Inflate-check overshoot (one input block's output, discarded) | 16.5 MiB |
| The running file's input, in the child (moved to the Worker, not copied) | 10 MiB |
| The running file's input, serialized for the child (in the server while it is sent) | 10 MiB |
| The running file's input, still held by the caller (the résumé parser releases it once sent, so 0 there) | 10 MiB |
| Queued input | 40 MiB |
| **Total** | **about 500 MiB** |

The child's main thread has no heap limit of its own; it holds only the input until it moves it to the Worker, and the result text (at most 2,000,000 characters) while passing it on.

**Measured peak and function memory.** On the production build (`next start`, separate dist dir, local Supabase), worst-case uploads were sent concurrently to the knowledge upload route (`POST /api/ai/sources/upload`) in two waves while the server process's resident memory (Windows working set) was sampled every 100 ms. Wave 1: an element flood (heap-cap case) holding the Worker, then four 9.9 MB files (39.6 MB together, each with a 19 MiB `document.xml` that also runs into the heap cap, plus stored random media), then a 120,000-attribute flood. Wave 2: the attribute flood first (20 s deadline), then the same four files and the element flood. Everything that was not refused ended in `400` or `503`, and nothing was stored.

| Worker heap limit | Idle process | Peak (sampled) | Peak (OS peak working set) | Peak x 1.5 | Fits 2,048 MiB? |
| --- | --- | --- | --- | --- | --- |
| 512 MiB (first measurement) | 647 MiB | 1,405 MiB | 1,413 MiB | 2,120 MiB | No |
| 256 MiB | 631 MiB | 1,137 MiB | 1,169 MiB | 1,754 MiB | Yes |

These were measured with the earlier design, a Worker in the server process. The child adds about 61 MiB of fixed overhead (82 MiB against 21 MiB) and the 10 MiB serialized input, so the same load is estimated at a peak of about 1,240 MiB, x 1.5 about 1,860 MiB, still under 2,048 MiB. This estimate has not been re-measured.

The idle figure is the whole app on one local `next start` process. A Vercel function instance loads only its own route, so it should start lower. The cap was lowered from 512 MiB to 256 MiB so that the peak times 1.5 stays below 2,048 MiB.

These figures were measured on the knowledge upload route only. Bulk import (`/api/applications/bulk-import`) and the résumé parser (`/api/inngest`) share the same child and queue limits but were not measured separately. Bulk import also holds the request's other data: it reads staged files one at a time (download, read, then release), so at most one staged file's bytes are held at once, but files sent directly in the request body (up to Vercel's 4.5 MB body limit) are held by the request itself.

Function memory cannot be set per route in `apps/web/vercel.json`: with Fluid compute, Vercel ignores `functions.*.memory` there (it warns at build time). Memory comes from the project's **Settings → Functions → Function CPU**: *Standard*, 2 GB / 1 vCPU, is the default (and the only option on Hobby); *Performance* is 4 GB / 2 vCPU. The routes that read Word files (`/api/ai/sources/upload`, `/api/applications/bulk-import`, `/api/inngest`) need at least Standard, and the budget above assumes it. Keep the project on Standard or higher. Vercel's 4.5 MB request body limit also caps what an upload can bring into the queue; the measurement used the route's own 10 MB limit, so it is conservative for uploads. Résumés reach the queue from storage, not from the request body.

**What is left to the host.** The code bounds the Worker's V8 heap, the inflated bytes and the time. Memory outside V8's accounting in the child, and whether a crashing child writes a core dump, are bounded only by the operating-system limits the process runs under (container or cgroup memory, `ulimit` for address space and core size). Those are deployment policy, not set here.

**Deployment.** The worker file is forked by path at runtime (`<cwd>/src/lib/docx/docx-extract-worker.cjs`), so `next.config.ts` lists it in `outputFileTracingIncludes` for every route that reads Word files (`/api/ai/sources/upload`, `/api/applications/bulk-import`, and `/api/inngest` for the résumé parser), and `mammoth` and `jszip` are `serverExternalPackages` so the traces ship them with their dependencies. A new caller must be added to that list.

### Storage

The original file is kept in the private `ai-knowledge` bucket at `knowledge-sources/{pdf|docx|txt}/{timestamp}_{sanitized file name}`, with the canonical MIME type for its extension; the path is saved in `knowledge_sources.file_path`.

### Indexing

The route indexes the file inline, before it responds, within a 60 s `maxDuration`. The audit row (`upload_knowledge_source`) is written as soon as the source row exists, so an invocation cut off while indexing still has it.

1. Extracts the text: PDF with `unpdf`, `.txt`/`.md` as UTF-8; a `.docx` uses the text already read in its child process (above). Extracted text over 2,000,000 characters, or more than 2,000 chunks, ends in `error`.
2. Chunks the text and embeds every chunk (OpenAI `text-embedding-3-small`, at most 36 inputs per request). Embedding stops 10 s before the 60 s ceiling so the terminal status can still be written.
3. Inserts all chunks into `knowledge_embeddings` (pgvector) in one statement.

`processing_status` ends as `ready` only when every chunk was embedded and stored. Every other outcome sets it to `error` and stores no chunks for that source: text that cannot be read, extracted text shorter than 20 characters or over the caps, no chunks, any chunk that failed to embed (no partial coverage), the time budget spent, or a failed insert. The `201` is returned only after the terminal status write is confirmed, and it carries the row that write returned. If that write fails, the route tries to delete the source's chunks (retrieval does not look at `processing_status`, so they would otherwise stay searchable), tries to write `error`, and returns `500` "Failed to finalize knowledge source". If the delete itself fails, the chunks may remain searchable: this is logged as `cleanup_failed` and the response is still `500`.

Failures are logged as `ai_knowledge_index_failed` or `ai_knowledge_upload_failed` with one fixed `reason` only (`extraction_failed`, `text_too_short`, `text_too_large`, `no_chunks`, `too_many_chunks`, `embedding_failed`, `time_budget_exceeded`, `insert_failed`, `processing_failed`, `storage_upload_failed`, `source_insert_failed`, `status_write_failed`, `cleanup_failed`, `unexpected_error`); file names, document text, record ids and error messages are never logged. An indexing failure still returns `201` with `status: "error"`.

Uploading the same file again creates a new source; the earlier source and its chunks remain until an admin deletes them.

### Response

`201`:

```json
{
  "data": {
    "id": "source-uuid",
    "fileName": "leave-policy.docx",
    "fileType": "docx",
    "uploadedAt": "2026-12-13T00:00:00.000Z",
    "uploadedBy": "user-uuid",
    "status": "ready",
    "accessLevel": "all",
    "title": "Leave policy",
    "description": null,
    "sourceType": "docx",
    "filePath": "knowledge-sources/docx/1765600000000_leave-policy.docx",
    "tags": [],
    "isActive": true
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
