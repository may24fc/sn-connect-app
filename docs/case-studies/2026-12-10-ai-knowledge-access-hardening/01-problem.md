# 01 — The problem: an AI assistant whose knowledge layer trusted the caller

> **Note on provenance.** This document and `02-design.md` were reconstructed after
> implementation. The rule that a case study starts with a written problem and design
> was introduced mid-feature, so these two files describe the reasoning as it was
> applied in PRs #62 and #63, recovered from the code, the commits and the review
> history. They are not a plan written before the work.

## TL;DR

The Control Hub AI Assistant answers staff questions from an internal knowledge base.
Some documents are marked **admin-only**. The app filtered those documents correctly,
but the database underneath did not: any signed-in user could read admin-only
documents directly, and even signed-out callers could run the retrieval and
version-history functions. The chat feature was safe only because a temporary flag kept
it to super-admins. Before that flag could come off, the database had to enforce the
same rules as the app.

Two migrations fixed it:

- **Fix A** (PR #62, merged and live): the AI database functions became callable only by
  the server.
- **Fix B** (PR #63, migration applied to production 2026-12-10): table and storage policies enforce the
  document's access level.

## Who uses this, and for what

The Control Hub (`apps/web`, port 3001) is the internal portal for staff. Its AI
Assistant is an internal HR and policy assistant. The system prompt says so directly:

> `You are Control Hub, an internal AI HR assistant for the company.`
> (`apps/web/src/app/api/ai/chat/route.ts:22`)

The business process looks like this:

1. An **admin or super-admin** uploads a knowledge source (PDF, DOCX, TXT, a URL or
   manual text) on the AI Knowledge page (`/admin/ai-knowledge`,
   `/super-admin/ai-knowledge`). Each source has an `access_level` of `all` or `admin`
   (`supabase/migrations/20260311000001_add_knowledge_sources_columns.sql:23,31`).
   A fictional example: an admin uploads "Sample Leave Policy" as `all` and "Sample
   Compensation Bands" as `admin`.
2. The server splits the text into chunks, embeds each chunk as a 1536-dimension vector
   with OpenAI `text-embedding-3-small`, and stores the chunks in
   `knowledge_embeddings` (pgvector).
3. A staff member, for example the fictional "Employee Jane Doe", asks a question. The
   server embeds the question, checks a semantic **answer cache**, retrieves the closest
   chunks the user may see, and asks an OpenAI chat model to answer **only** from those
   chunks, with numbered citations. This pattern is **RAG** (retrieval-augmented
   generation): the model is grounded in retrieved documents rather than its own memory.
4. Jane should get an answer grounded in "Sample Leave Policy" and must never see text
   from "Sample Compensation Bands".

### The super-admin gate

Chat is currently limited to super-admins by a temporary release flag.
`isAiChatRoleAllowed` (`apps/web/src/lib/ai/chat-access.ts:1-4`) allows a request only
when the role is `super_admin`, unless `AI_CHAT_SUPER_ADMIN_ONLY` is set to the exact
string `'false'`. The flag is on by default, so it fails closed. The layout reads the same
flag at `apps/web/src/app/(app)/layout.tsx:26`.

The product goal is to remove the flag so that employees and associates can use the
assistant. That raises the question this case study answers: **when Jane can use the
assistant, what can she reach that she should not?**

The flag only gates the Next.js routes. The database sits behind **PostgREST**,
Supabase's auto-generated REST API over Postgres. Any browser holding the public anon
key, plus (optionally) a signed-in user's JWT, can call `/rest/v1/<table>` and
`/rest/v1/rpc/<function>` directly, without going through the app. So the flag protected
the chat UI, not the data.

## Jargon used in this document

- **RLS (row-level security):** Postgres policies that filter which rows a database role
  can read or write. In this repo RLS is the security boundary (see `CLAUDE.md`).
- **Database roles on Supabase:** `anon` (signed-out requests), `authenticated`
  (requests with a user JWT), and `service_role` (the server's secret key, which has the
  `BYPASSRLS` attribute and ignores policies).
- **Service-role client:** the Supabase client built with the secret key
  (`createSupabaseAdminClient`, wrapped by `getAdminClient` in
  `apps/web/src/app/api/ai/_lib.ts:48-50`). It must only run on the server, after an
  explicit role check.
- **SECURITY DEFINER function:** a Postgres function that runs with the privileges of
  its **owner** rather than its caller. Here the owner is `postgres`, which has
  `BYPASSRLS`, so the function's queries are not filtered by table policies.
- **EXECUTE grant:** the privilege to call a function. Postgres grants EXECUTE on new
  functions to `PUBLIC` (every role) by default, and Supabase also grants it to `anon`,
  `authenticated` and `service_role` on the `public` schema.
- **Permissive policy:** the default kind of RLS policy. Several permissive policies on
  the same table and command combine with OR: a row is visible if any one of them
  allows it.
- **Fail closed:** when a value is missing or unexpected, deny access rather than grant
  it.

## What we found

### Gap 1 — The table policies ignored `access_level`

When the knowledge tables were created, the read policy for every signed-in user checked
only that a source was active and not deleted:

Source: supabase/migrations/20260221000011_create_knowledge_tables.sql:88-96 @ 7e761704
```sql
-- SELECT: All authenticated users can read active knowledge sources
CREATE POLICY knowledge_sources_select_authenticated_policy
  ON public.knowledge_sources
  FOR SELECT
  TO authenticated
  USING (
    deleted_at IS NULL
    AND is_active = true
  );
```

(`supabase/migrations/20260221000011_create_knowledge_tables.sql:88-96`)

The chunks policy did the same through its parent source
(`20260221000011_create_knowledge_tables.sql:141-153`). The `access_level` column was
added three weeks later (`20260311000001_add_knowledge_sources_columns.sql:23`), but
neither policy was updated. Result: Jane could run
`GET /rest/v1/knowledge_sources?select=*` and
`GET /rest/v1/knowledge_embeddings?select=chunk_text` and read every admin-only source and
chunk.

### Gap 2 — The storage bucket let every signed-in user read every file

The same migration that created the `ai-knowledge` bucket let any signed-in user read
any object in it:

Source: supabase/migrations/20260311000001_add_knowledge_sources_columns.sql:87-94 @ 7e761704
```sql
-- Authenticated users can read knowledge files
CREATE POLICY "ai_knowledge_authenticated_select"
  ON storage.objects
  FOR SELECT
  USING (
    bucket_id = 'ai-knowledge'
    AND auth.role() = 'authenticated'
  );
```

(`supabase/migrations/20260311000001_add_knowledge_sources_columns.sql:87-94`)

Combined with Gap 1, which exposes `file_path`, Jane could download the original
admin-only file.

### Gap 3 — The retrieval function trusted the caller's access levels

The current retrieval function takes the allowed access levels as a **parameter**, and
its default is the most permissive value:

Source: supabase/migrations/20260319000001_return_source_title_from_embeddings.sql:11-16 @ 7e761704
```sql
CREATE OR REPLACE FUNCTION public.match_knowledge_embeddings(
  query_embedding vector(1536),
  match_threshold FLOAT DEFAULT 0.25,
  match_count INT DEFAULT 8,
  allowed_access_levels text[] DEFAULT ARRAY['all', 'admin']
)
```

(`supabase/migrations/20260319000001_return_source_title_from_embeddings.sql:11-16`,
declared `SECURITY DEFINER` at line 46.)

The app passes the right value for the user's role
(`apps/web/src/app/api/ai/_lib.ts:42-46`), so the app path was correct. But the function
was callable from the browser, so a caller could pass `['all', 'admin']` themselves.
Because it is SECURITY DEFINER, the Gap 1 policies, even once fixed, would not apply to
it. An older three-argument overload with **no** access filter at all also still existed
(`20260221000011_create_knowledge_tables.sql:250-281`). It was unreachable through
PostgREST because a call with its arguments was ambiguous with the four-argument version,
but it was still dead surface.

No migration ever granted or revoked EXECUTE on any of these functions (a search of
`supabase/migrations` for `GRANT EXECUTE` on them finds only the Fix A migration). They
kept the default grants, which include `PUBLIC`.

### Gap 4 — Answer-cache and version-history functions were open too

Four more SECURITY DEFINER functions were callable by browser roles:

| Function | Defined at | What a browser caller could do |
| --- | --- | --- |
| `match_query_cache` | `20260311000003_create_query_cache.sql:65-91` | Read cached AI answers for any question embedding. The table itself is service-role only (lines 43-51), but the definer function bypassed that. |
| `increment_cache_hit_count` | `20260312000002_fix_threshold_and_cache_hit_count.sql:48-56` | Inflate hit counts on cache rows. |
| `get_knowledge_source_versions` | `20260227000011_add_knowledge_audit_log.sql:142-177` | Read the full content history of a knowledge source by ID, including editor names, with a fallback to the editor's **email** (line 167). |
| `restore_knowledge_source_version` | `20260227000011_add_knowledge_audit_log.sql:184-220` | Overwrite a source's title and content with an older version. |

The Codex security review of Fix A pointed out that the last two were reachable by
**signed-out** callers given a source ID, and that the app never calls either: the
versions API route implements history and restore itself through the service-role
client (`apps/web/src/app/api/ai/sources/[id]/versions/route.ts:27,121`).

### Gap 5 (accepted at the time) — Remaining AI-layer issues

These were found during the work and left as follow-ups. Each is detailed with code
references in `06-results.md`:

- The answer cache is keyed only by the question's embedding, not by user or role.
- The legacy `/api/ai/chat` endpoint writes messages into whatever `conversationId` it is
  given, through the service-role client.
- LangWatch traces, when enabled, contain full questions, retrieved chunk text and
  answers.
- Saved history shows stored answers and citations without rechecking current access.

## Acceptance criteria

Reconstructed from the PR descriptions and tests:

1. **AC1:** `anon` and `authenticated` cannot EXECUTE the retrieval, cache and
   version functions. `service_role` still can. *(Fix A)*
2. **AC2:** The access-filter-free three-argument retrieval overload no longer exists,
   in the database or in the generated types. *(Fix A)*
3. **AC3:** Every remaining AI SECURITY DEFINER function has a pinned `search_path`.
   *(Fix A)*
4. **AC4:** A non-admin signed-in user reads only sources that are active, not
   soft-deleted, and `access_level = 'all'`, plus only those sources' chunks. A source
   with `access_level` NULL is hidden (fail closed). *(Fix B)*
5. **AC5:** `admin` and `super_admin` keep full read access to sources and chunks.
   *(Fix B)*
6. **AC6:** No client role, including admin and super-admin, can download, sign a URL for,
   or list objects in the `ai-knowledge` bucket. The admin insert and delete policies
   stay. *(Fix B)*
7. **AC7:** No application code changes. Existing AI route tests still pass.
8. **AC8:** Each change has an RLS test that fails on the old schema and passes on the
   new one, including the denied case for the wrong role (AGENTS.md "Validation
   layers").
9. **AC9:** Migrations are append-only, contain only grants and policies, and fail fast
   instead of queueing behind locks.
10. **AC10:** Production is migrated only after the release gates in AGENTS.md
    "Supabase Environments" pass.

## Constraints

**Stack** (from `package.json`, `apps/web/package.json`, `packages/database/package.json`
and `supabase/config.toml`):

| Component | Version |
| --- | --- |
| Next.js | 15.5.7 |
| React | ^19.0.0 |
| TypeScript | ^5.7.2 (strict) |
| `@supabase/supabase-js` | ^2.47.10 |
| `@supabase/ssr` | ^0.7.0 |
| Supabase CLI | 1.226.4 |
| Postgres (local stack) | 15 |
| Vitest | ^2.1.8 (2.1.9 resolved locally) |
| OpenAI SDK | ^4.76.0 |
| LangWatch SDK | ^0.20.0 |
| Zod | ^3.24.1 |
| pnpm / Node | 9.15.0 / >= 20 |

**Repository rules** (`CLAUDE.md`, `AGENTS.md`):

- RLS is the security boundary. `createSupabaseAdminClient` is allowed only behind an
  explicit server-side role or access-grant check.
- Migrations are append-only. You add a new timestamped file and never edit an applied
  one. This is why both fixes are new migrations that `DROP` and recreate policies,
  rather than edits to the 2026-02 and 2026-03 files.
- Every new or changed policy needs an `rls` test that shows the wrong role is denied.
- `pnpm db:migrate` pushes to **production**. Local validation uses
  `pnpm db:migrate:local` only.
- Never log PII, payroll, bank, medical or credential data.

**Cost and performance:** The fixes had to leave the chat hot path unchanged. Every app
read already goes through the service-role client, which bypasses RLS, so new policy
predicates add no cost there. Revoking EXECUTE costs nothing at runtime. No latency
target was set, and none was measured (see `06-results.md`).

## Assumptions

- Every app read of `knowledge_sources`, `knowledge_embeddings` and the `ai-knowledge`
  bucket uses the service-role client. This was verified by search: the chat, sources,
  versions, suggestions and upload routes all call `getAdminClient()`
  (`apps/web/src/app/api/ai/chat/route.ts:340`, `sources/route.ts:59,127`,
  `sources/[id]/route.ts:45,100,161`, `sources/[id]/versions/route.ts:27,121`,
  `suggestions/route.ts:243`, `sources/upload/route.ts:105`).
- No browser code calls the five functions directly. Only `chat/route.ts:101,113,184`
  calls them, through the admin client.
- The `postgres` role owns the functions and has `BYPASSRLS`. This was confirmed on the
  local stack via `pg_roles` and `pg_proc`, and it is why SECURITY DEFINER bypasses
  table policies here.

## Open questions

1. **Were the functions ever called by signed-out users in production before Fix A?**
   Unknown. A read-only check of the Supabase API request logs for
   `/rest/v1/rpc/match_knowledge_embeddings`, `match_query_cache`,
   `get_knowledge_source_versions` and `restore_knowledge_source_version` with no user
   JWT was proposed. It has not been run. Per AGENTS.md "Production Verification",
   production reads need explicit user approval.
2. **Is LangWatch tracing on in production?** Unknown. `apps/web/src/instrumentation.ts:4`
   registers the exporter only when `LANGWATCH_API_KEY` is set. Nobody has checked
   whether production sets it.
3. **Does production have a `knowledge-documents` bucket?** The
   `supabase/functions/generate-embeddings` edge function downloads from it
   (`supabase/functions/generate-embeddings/index.ts:190-192`), but no migration creates
   it or puts a policy on it, and it does not exist on the local stack. It may have been
   created in the dashboard. Unverified.
4. **Should existing `access_level` NULL rows be backfilled?** The column is nullable
   with default `'all'` (`20260311000001_add_knowledge_sources_columns.sql:23`). Fix B
   hides NULL rows from non-admins but does not change them.
