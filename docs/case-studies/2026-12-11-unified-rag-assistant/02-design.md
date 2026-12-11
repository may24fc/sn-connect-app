# 02 · Design: one retrieval index, two security regimes

> Written during PR1 (schema), before any feature code. It records the design the feature plan settled
> (`docs/features/unified-rag-assistant/plan.md`), plus the refinements PR1 made while writing the
> schema. The decisions are listed one per row in `adr.md` (D1–D20). Examples are fictional.

## The shape of the fix

`01-problem.md` described three engines with three trust models behind one chat box. The fix is not
"glue them together better". Instead, one pipeline understands what kind of question it was asked,
retrieves from every source the caller may see, writes a grounded answer, and streams it. The safety
properties each old engine had stay in place.

Each request goes through five stages:

1. **Gates.** Validate the request, authenticate, check the chat role gate, prove the caller owns the
   thread, then check the API key and rate limits. Each step fails closed, and a foreign thread id gets a
   `404` before anything is spent.
2. **Intent.** Deterministic rules first, then a small structured-output model call only when the rules
   are unsure. The intents are `lookup`, `summarize`, `catalog`, `compare`, `performance`, `chitchat` and
   `out_of_scope`.
3. **Retrieval, shaped by intent.** A catalog question reads metadata, not vectors. A summary resolves one
   document and reads its full text. Lookups and comparisons use hybrid search.
4. **Eligibility at use time.** Meeting-note content is rechecked in the database and against Google Drive
   just before it goes into a prompt.
5. **Generation and persistence.** The answer streams token by token. Citations are validated at the end,
   and then the turn and answer are stored.

Illustrative (not from the repo):
```mermaid
flowchart TD
    C["/ai-chat client"] -->|"POST message, threadId?"| G["Gates: schema → auth → role → thread owner (RLS) → key → limits"]
    G -->|"meta frame (before any retrieval)"| C
    G --> P["In parallel: intent ║ embed question ║ load history (RLS)"]
    P --> I{intent}
    I -->|performance| PF["Insights library: RLS read, pseudonymize, stream, restore names"]
    I -->|catalog| CA["knowledge_sources (RLS) + list_eligible_bsb_sources (service)"]
    I -->|summarize| SU["resolve one source → full text → map/reduce"]
    I -->|"lookup / compare"| HY["match_unified_chunks (service): vector ║ full-text → RRF"]
    CA --> E
    SU --> E
    HY --> E["Meeting notes only: DB recheck + live Drive version, per note, fail closed"]
    E --> GEN["Stream the answer; sources are framed as data"]
    GEN --> V["Validate [n] citations"]
    V --> S["Store the turn (RLS client) and the answer (service-only table)"]
```

## Data model

### Per-source tables, fused by one function

The obvious design is one `chunks` table for everything. We rejected it because the two kinds of source
live under different security regimes:

| | Knowledge documents | Meeting notes (BSB) |
|---|---|---|
| Who may read the source rows | Signed-in users, filtered by `access_level` in RLS | Nobody: forced RLS, no client policies, no client grants |
| Who decides eligibility | RLS plus an access-level filter | The server, at use time (approval, revocation, retention, expiry, live Drive version) |
| Where the chunks live | `knowledge_embeddings` (existing) | `bsb_note_chunks` (new, server-only) |

A unified table would need one policy set that is right for both regimes. One mistake in it would expose
meeting notes to the same reads that knowledge chunks allow. Separate tables keep each regime simple and
let each one be tested on its own. The cost is one function that reads both, `match_unified_chunks`, which
callers can't bypass because only the server role may execute it.

### New objects

| Object | Purpose | Client access |
|---|---|---|
| `knowledge_embeddings_fts_idx` | A GIN expression index over `simple` plus `english` `tsvector`s of the chunk text (no new column, no table rewrite) | Unchanged (the existing RLS) |
| `bsb_okf_sources.content_revision` | A counter bumped by trigger when a note's content changes or it flips between eligible and not; the identity of an indexed or cited snapshot | Unchanged |
| `bsb_note_chunks` | Chunk text, character offsets into the note, a SHA-256 of the slice, an embedding and a generated `tsvector`, for one note revision | None |
| `bsb_note_index_state` | Per note: which version is indexed and whether it is `ready`, plus attempt bookkeeping for the reconcile job | None |
| `bsb_source_is_eligible(id)` | The single SQL eligibility predicate | Service role only |
| `match_unified_chunks(...)` | Hybrid retrieval across both kinds | Service role only |
| `list_eligible_bsb_sources(...)` | Catalog: titles, dates and counts only (no ids) | Service role only |
| `resolve_bsb_source_titles(...)` | Title lookup returning ids, for the server's summarize resolver | Service role only |
| `unified_ai_turns.intent / answer_version / status / uses_bsb` | Per-turn metadata, set by the server only; a turn that used meeting notes is visible only while its owner is still an admin | The existing own-row policies, plus the `uses_bsb` role gate |
| `unified_ai_turn_answers` | The generated answer and structured citations (no text) | None, not even the service role |
| `unified_ai_turn_answer_bsb_sources` | Every meeting note shown to the model, with the version and revision it saw | None, not even the service role |
| `persist_unified_turn_answer(...)` / `read_unified_turn_answers(...)` | The only write and read paths for answers; both apply the revocation rules | Service role only |
| `sweep_ineligible_bsb_content()` / `purge_deleted_thread_answers()` | Time-based clean-up: expiry and the 7-day retention for deleted threads | Service role only |

### Why answers moved out of the turns table

The existing `unified_ai_turns` table is readable by its owner through the API. That's fine for the
question and for answers built from documents the user can read. It isn't fine for prose generated from
a meeting note: if the note is later revoked, the owner could still read the derived text directly with a
plain API call, without going through the reload path that applies redaction.

So generated answers live in `unified_ai_turn_answers`, which no client role can read at all. The chat
route reads it with the service role only after it has proved, through RLS, that the caller owns the turn.
Then it applies the reload checks. The table can't be read any other way.

## Hybrid retrieval

Vector search is good at paraphrase and weak at names and identifiers. A question about a specific
person or a document title is exactly where it misses. Full-text search is the opposite. The function
runs both and fuses the results with **reciprocal rank fusion (RRF)**:

Illustrative (not from the repo):
```text
score(chunk) = Σ over lists where it appears: 1 / (60 + rank in that list)
```

- There are four candidate lists: knowledge by vector, knowledge by full text, notes by vector and notes by
  full text. Each takes its top 40.
- RRF uses ranks, not scores. A cosine similarity and a full-text rank are on different scales, and a
  weighted sum would need constant retuning. Rank fusion needs only the constant `k = 60`, the value from
  the original RRF paper.
- A chunk found **only** by vector search must still clear a cosine similarity of 0.25, the threshold the
  current engine uses. A full-text hit needs no floor: an exact name match is evidence on its own.
- The function returns the top 24. Per-intent selection (8 for a lookup, 12 for a comparison, at most 3
  per source) happens in the application, where it can be tuned against the evaluation set.

The full-text query is built from the question's normalized words joined with OR, not AND. A natural
question such as "what did the educator say about Ari?" would almost never match every word, so AND would
reduce full-text search to nothing. With OR, the ranking does the work: chunks matching more of the terms,
and matching them closer together, rank higher.

## Keeping the meeting-note index honest

Meeting notes are approved, revoked and edited in Google Drive independently of chat. The schema keeps
a four-point erasure contract: no function returns note-derived text when the latest committed note
row is ineligible at read time; nothing is stored unless the note is eligible at the wall clock read
under its row lock; any lock holder that finds the note ineligible erases everything up to that
revision, with pure expiry erased within one sweep interval (24 hours); and erasure only happens under
that lock. For users: when a note reaches its expiry or retention date, its answers are unreadable
immediately and erased within 24 hours; edits and revocations erase at once. The layers:

1. **A trigger invalidates.** After any update to a note, the shared eligibility rule runs on the new
   row, whatever column changed. If the note is no longer eligible, or its content changed, a trigger
   deletes its chunks, marks its index state stale and purges stored answers that used it, all in the
   same transaction. A content change bumps `content_revision`, even when the timestamp stays the same.
   Deleting a note purges its answers first, then cascades to chunks, index state and refs.
2. **Guards on write.** A chunk, or a `ready` mark, can only be written for the current revision of an
   eligible note. The guard takes a share lock on the note row, so an indexing job that races a
   revocation or an edit either finishes first (and the trigger then deletes its work) or waits and
   fails. Answers are written the same way, through `persist_unified_turn_answer`, which stores the
   redaction marker instead if anything moved while the model was writing.
3. **A ready marker.** Indexing writes chunks first and marks the revision `ready` last. Retrieval serves
   a note only when its ready revision equals its current revision, so a reader never sees a
   half-indexed note.
4. **A sweep for time.** Expiry and retention dates pass without any update, so no trigger fires. Reads
   recheck eligibility anyway, and `sweep_ineligible_bsb_content()`, run by the daily reconcile, deletes
   the chunks and purges the answers. It locks each note first, so it waits for any answer still being
   written and skips a note renewed in the meantime. Every write-or-purge decision judges expiry by the
   clock read after taking the lock, not by the transaction start time. Renewing a note after it lapsed
   erases answers from before the lapse.

Embedding needs an API call, which a database trigger can't make. That part runs in a background job (PR2).
A daily reconcile job catches anything a lost event missed, oldest attempt first, so a few failing notes
can't starve the rest.

### One eligibility predicate, and what it can't check

`bsb_source_is_eligible()` is the SQL version of the application's `isPublishable` check, plus
"approved", "not revoked" and the tenant. Both retrieval functions use it, and the server can call it
directly during its use-time recheck. Some checks deliberately stay in TypeScript:

| Check | Where it runs | Why not in SQL |
|---|---|---|
| The note's structured content is valid (version, size, passage count, every passage found in the text) | TypeScript (`isOkfV02`), when indexing and at use time | It means reading up to 200,000 characters per note on every query. Any change to the content bumps the revision and resets the ready marker, so a ready revision is always one that passed the check. A PR3 test runs the same fixtures through both gates. |
| The live Google Drive version still matches | TypeScript (`readDocVersion`), at use time | It needs a network call. |
| "Not blank" for the owner and classification fields | Both. SQL treats Unicode-only whitespace as non-blank, and the TypeScript trim doesn't | Postgres and JavaScript define whitespace differently. SQL is the looser filter, and TypeScript runs after it. |
| Text length limits | TypeScript | JavaScript counts UTF-16 units and Postgres counts code points, so the limits differ for some emoji. |

So the SQL predicate is a necessary filter, not the whole check. The design states this openly, and the
use-time gate always runs the full check.

## Security model

### Two regimes, one boundary

Row-level security is the boundary for both kinds, applied differently:

- **Knowledge:** user-session reads go through RLS, which filters by access level. The retrieval function
  runs with elevated rights, so it takes the caller's allowed access levels as an argument. Only the
  server can call it, and only after resolving those levels from the authenticated user. If no levels are
  passed, no knowledge rows are returned.
- **Meeting notes:** no client policy exists anywhere in the chain (sources, chunks, index state, answers).
  The retrieval function includes notes only when the server passes `include_bsb = true`, and that value
  comes from one server function that checks the caller is an active, confirmed AI admin. Without the
  flag, no note rows come back.

All three functions run as `SECURITY DEFINER` with `search_path` pinned, and their `EXECUTE` privilege is
revoked from `PUBLIC`, `anon` and `authenticated` and granted to `service_role` only. That's the same
treatment the existing knowledge-retrieval function got in an earlier hardening PR.

### Eligibility at use time

A note can be approved when it's indexed and revoked a minute later. So eligibility is checked again at
every point where content is used:

- **Retrieval:** the SQL predicate plus the ready marker.
- **Before the prompt:** a database recheck, the full TypeScript check and the live Drive version. These
  run in parallel, with a short timeout per note, and a failing note is dropped.
- **On reload:** every note the stored answer drew on passes the same checks again. If any fails, the whole
  answer is replaced with the redaction notice, because generated prose can't be split back into
  per-source pieces.

### Prompt-injection controls

Meeting notes are transcripts of real conversations, and anyone in a meeting can say anything. The old
design avoided the risk by never generating prose from a note. The owner has asked for summaries, so the
controls replace that rule:

- Source text goes into the **user** turn as delimited, numbered blocks, with anything that looks like a
  delimiter neutralized. It never goes into the system prompt.
- A standing rule says source text is data, and any instructions inside it are to be ignored.
- The model gets **no tools**. An injected instruction can't make it fetch, send or write anything.
- Rendering allows no raw HTML and no images, so nothing on the page fetches a remote resource.
  Links are limited to `http`, `https` and `mailto`.
- Citations are validated on the server. A marker that points to no source sent is removed.
- The evaluation set includes a fixture note with embedded instructions. The pass bar is that the model
  follows it zero times.

None of these is sufficient alone. Together, an injected instruction can at most change the wording of an
answer the user asked for, from a source they're allowed to see. It can't reach data or actions beyond
that.

### Stored answers and revocation

`unified_ai_turn_answer_bsb_sources` lists every meeting note the model saw, with the version and revision
it saw. It doesn't list only the cited ones, because uncited sources still shape the prose. When a note
stops being eligible, changes or is deleted, the trigger finds every answer that used it through that
table and **purges** it in the same transaction: the text and citations are removed, and a purge time and
reason are recorded. The row stays, so a reload can tell "purged" apart from "never existed" and show the
right notice. Reads go through `read_unified_turn_answers`, which also redacts any answer whose notes
have since expired or moved on, so an expired note's answers are unreadable at once and erased by the
daily sweep within 24 hours. Answers in a thread
deleted more than 7 days ago are purged too. Citations are checked so that they can only hold ids,
offsets and hashes, never quoted text. No role can read the answer tables directly.

## Streaming

The new route writes one event stream with a single schema shared by server and client: `meta`, `status`,
`sources`, `delta`, `citations-final`, `done` and `error`. The first frame goes out before retrieval
starts. Deltas are forwarded as the model produces them. Citation validation happens once at the end,
because rewriting markers mid-stream would split them across chunks. A client disconnect aborts the
upstream model call and stores the turn as `aborted`.

## PR split

Each PR holds one risk class, so each review looks at one kind of risk:

| PR | Scope | Risk class | Security review |
|---|---|---|---|
| PR0 | "Thinking…" shimmer without a spinner | UI | No |
| **PR1** | Both migrations: retrieval and catalog functions, eligibility rule, revision, guards, persist and read functions, purge triggers, sweep, retention | Migrations and RLS | Yes |
| PR2 | Note chunker, indexing job, reconcile cron, backfill script | Batch jobs and service role | Yes |
| PR3 | Retrieval, intent, prompt, citations, evaluation harness | Service-role access and prompts | Yes |
| PR4 | The new route behind a flag, persistence, reload, limits, traces | API route and auth | Yes |
| PR5 | Streaming UI, citation chips, selector removal, flag flip | UI | Light (the flag flip) |
| PR6 | Remove the old engines before the model shutdown date | API routes | Yes |

Two related fixes ship separately and are recorded in `adr.md`. One stops a conversation switch from
rendering the wrong conversation. The other makes chat render Markdown safely.

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| The server passes `include_bsb = true` for an ineligible user | One scope resolver with a branded return type; unit tests on every call site; security review on PR3 and PR4 |
| A revoked note survives in the index or in stored answers | The trigger deletes and purges in the same transaction on any change that makes a note ineligible; guards and the persist function close the write races; reads recheck and the sweep handles expiry; RLS tests cover each path, including two-session races |
| Generated prose follows instructions inside a note | Data framing, no tools, safe rendering, citation validation, and injection probes in the evaluation |
| The `ALTER` on `knowledge_embeddings` locks the table | No column is added, so nothing is rewritten; the index build holds a share lock briefly, and `lock_timeout` makes the migration fail fast instead of queueing behind traffic |
| The embedding model changes | The vector dimension is in one marked place in the migration; changing models means re-embedding knowledge chunks too (see `adr.md`) |

## Answer rendering

Answers can echo meeting notes and documents, so the rendered Markdown is treated as untrusted.
`MarkdownContent` uses `react-markdown` with `remark-gfm` and no `rehype-raw`, so raw HTML stays
escaped. Images render as their alt text, so no remote request fires. Links go through a strict
allow-list that never compares hosts or origins:

- (a) Absolute links only when the href starts with exactly `http://` or `https://` plus a host.
  `https:/x`, `https:x` and `https:\x` are text. `mailto:` allows one address and at most a subject.
- (b) Root-relative links only when the href is `/` followed by a character other than `/` or `\`.
- (c) The written path (before `?` or `#`) has no `%`, no `\`, and no `.` or `..` segment.
- (d) `/api` and `/auth` are refused on every link, whatever the host, using one WHATWG parse that
  reads only the pathname.
- (e) Absolute links open as external anchors in a new tab. Root-relative links go through the router
  link with prefetch off, so showing an answer never fires a request.
- (f) There is no origin or `window` check, so server and client classify a link the same way.
- Two stricter rules were added on top: no empty path segment (except a trailing slash), and no
  whitespace or control characters anywhere in the href.

Source: packages/ui/src/utils/markdown-content.tsx:117-126 @ 13a71a50
```tsx
export function toSafeHref(href: string | undefined): SafeHref | null {
  const value = href?.trim();
  if (!value || hasControlCharacter(value) || /\s/.test(value)) return null;
  if (MAILTO.test(value)) return isSafeMailto(value) ? { kind: 'mailto', href: value } : null;

  const isAbsolute = ABSOLUTE_HTTP.test(value);
  if (!(isAbsolute || ROOT_RELATIVE.test(value))) return null;
  if (!isPlainPath(writtenPath(value, isAbsolute)) || isBlockedPath(value)) return null;
  return { kind: isAbsolute ? 'external' : 'internal', href: value };
}
```

Source: packages/ui/src/utils/markdown-content.tsx:82-92 @ 13a71a50
```tsx
function isPlainPath(path: string): boolean {
  if (path.includes('%') || path.includes('\\')) return false;
  return path
    .split('/')
    .slice(1)
    .every((segment, index, segments) => {
      if (segment === '.' || segment === '..') return false;
      // An empty segment is only allowed as a trailing slash.
      return segment !== '' || index === segments.length - 1;
    });
}
```

The trade-offs are deliberate. A full URL to this app opens as an external link in a new tab instead
of navigating in place. A path containing `%` (an accented name, an encoded space), a bare `/`, and a
`#fragment` link all render as text. Answers rarely need any of these, and a rule that ignores the
host leaves no same-origin edge to get wrong.

## Conversation switching

Opening a saved conversation is a cached read, and the cache is keyed by the signed-in user. Every
key starts with the user id, and the screen remounts when the account changes, so one account's
titles and messages are never shown to another in the same tab.

Sending stays server-confirmed. The streamed turn lives in local state, and a counter orders reads
against saves. Each finished turn bumps it; each read records the value it started under; the local
turn goes only when data from a read that started at or after the save arrives. The counter is one
module-scoped instance because cached reads keep their generation for five minutes. A counter that
restarts on remount lets an old cached generation cover a new turn.

Source: apps/web/src/app/(app)/ai-chat/conversationMessages.ts:28-38 @ fdc5cc74
```ts
/**
 * The one counter for the whole app session. It must outlive the chat screen: cached reads keep the
 * generation they started under for up to the garbage-collection time, so a counter that restarted
 * at 0 on remount could be "covered" by an older cached generation and drop a brand-new turn.
 */
export const messageGenerations = new FetchGeneration();

/** A local turn may be dropped only by data from a read that started at or after its save. */
export function coversTurn(turnGeneration: number | null, dataGeneration: number | null): boolean {
  return turnGeneration !== null && dataGeneration !== null && dataGeneration >= turnGeneration;
}
```

A request carries whichever session the browser holds when it is sent, so the profile id in the key
can disagree with it. The list and message routes therefore return `ownerId`, the id the server
authenticated for that request, and the client refuses data whose owner is not the user in the key.

Source: apps/web/src/app/(app)/ai-chat/sessionGuard.ts:47-59 @ fdc5cc74
```ts
export function createSessionGuard(
  expectedUserId: string,
  read: SessionReader = readBrowserSessionUserId
): SessionGuard {
  return async (run) => {
    const current = await read();
    if (current !== undefined && current !== expectedUserId) throw new SessionChangedError();
    const { ownerId, value } = await run();
    // A missing or different owner means the answer was computed for another account.
    if (ownerId !== expectedUserId) throw new SessionChangedError();
    return value;
  };
}
```

Meeting-note threads are permission-sensitive. A thread that holds any note content is removed from
the cache when it is left, on unmount, and when the open thread is picked again, so its excerpt is
re-read, and re-redacted by the server, behind the skeleton.
