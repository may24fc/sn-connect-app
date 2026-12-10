# 06 — Results

## Status at time of writing (2026-12-10)

| PR | Migration | State |
| --- | --- | --- |
| #62 Fix A, function grants | `20261210000001_restrict_ai_rpc_execute.sql` | Merged to `main`, applied to production, and verified there with a harmless signed-out call (HTTP 401) |
| #63 Fix B, table and storage policies | `20261210000002_knowledge_access_level_rls.sql` | **Applied to production** on 2026-12-10 after the release gates in AGENTS.md "Supabase Environments" passed: local tests green, and `supabase db push --linked --dry-run` listed only this migration. `supabase migration list --linked` then showed it on both sides. The PR merges once CI passes on the commit that adds this study. |

The migration changes policies only, and every app read already uses the service-role
client. So applying it before the merge could not break a page: the database rule went live first,
and the code that documents it follows.

What was **not** verified on production: the policy text itself and an employee-session
read. Both need a signed-in production test account or approval to read production
catalog data, and neither was available. The evidence is the successful push plus the
migration list.

## Shipped vs acceptance criteria

| # | Criterion | Result |
| --- | --- | --- |
| AC1 | Browser roles cannot EXECUTE the five functions; service role can | **Met** (#62). Test 8/8. Production returned 401 to a signed-out call. |
| AC2 | Unfiltered three-argument overload removed from the database and types | **Met** (#62) |
| AC3 | `search_path` pinned on the AI definer functions | **Met** (#62). Confirmed in local `pg_proc.proconfig`. |
| AC4 | Non-admins read only active, non-deleted, `all`-level sources and their chunks; NULL hidden | **Met** (#63). Test 6/6 locally; migration applied to production. |
| AC5 | Admin and super_admin keep full read | **Met locally** (#63) |
| AC6 | No client role can read `ai-knowledge` objects directly; admin insert and delete kept | **Met locally** (#63) |
| AC7 | No app code changes; AI route tests pass | **Met.** Neither PR touches `apps/`. AI route tests 11/11 (#62) and 20/20 (#63). |
| AC8 | Red-green RLS test per change, including wrong-role denial | **Met.** #62: 5 red, then 8 green. #63: 4 red / 2 passed, then 6 green. |
| AC9 | Append-only, grants and policies only, fail-fast locks | **Met.** Two new files, each with `SET LOCAL lock_timeout = '5s'`. |
| AC10 | Production only after release gates | **Met** for both. #63 dry run listed only `20261210000002` before the push. |

## Measured impact

Only test results were measured:

- RLS suite: **151 → 157 passing tests** (6 new in #63, on top of 8 new in #62), across
  15 test files.
- Browser-reachable AI SECURITY DEFINER functions: **5 → 0**. Function overloads of
  `match_knowledge_embeddings`: **2 → 1**.
- Client-role read policies on the `ai-knowledge` bucket: **1 → 0** (after #63).

**No latency, throughput or cost was measured,** and no speed claim is made. None was
expected to change. The app reads through `service_role`, which bypasses RLS, so the new
policy predicates are not evaluated on the chat path, and revoking EXECUTE has no
runtime cost. If a future change moves retrieval to a user-scoped client (see Option 3
in `02-design.md`), measure it with `pnpm performance:latency` per AGENTS.md "Latency
Measurement".

## What worked

- **Starting from "who actually reads this?"** Inventorying every reader first showed
  that all of them used the service role. That turned a potentially risky change into a
  policy-only migration with zero app changes, and made "no app code changed" a
  verifiable claim rather than a hope.
- **Red-first tests.** Each red run proved the hole existed. The post-review red run
  (4 failed) found a leak the first round had not proven: the NULL-level source was
  visible to employees under the old policy.
- **Revoke over rewrite.** Fix A changed no function bodies, so retrieval results could
  not regress. Only who may call the functions changed.
- **An independent security reviewer.** It pointed at the version functions (#62) and at
  the RPC bypass of table policies (#63). Both were real issues, even though the second
  was already fixed by the time it was reported.

## What was harder than expected

- **Parallel PRs and a single CI baseline.** CI runs `test:rls` against `main`'s schema.
  Fix B's original RPC test would fail until Fix A merged, so it was removed and RPC
  coverage lives only in Fix A's test. That is correct, but it means neither PR's test
  file alone shows the complete fix.
- **The shared local database.** One local Supabase instance served both worktrees. It
  had `20261210000001` applied while Fix B's worktree did not have that file. Running
  `pnpm db:migrate:local` from Fix B's worktree needed the file present, so the
  implementer copied it in temporarily, migrated, and removed it. `supabase migration
  repair` was deliberately not used, since it would have rewritten migration history to
  paper over the mismatch.
- **A stale review baseline.** The Codex review of `58637df4` reported a blocker (the
  RPC lets an employee get admin chunks) against a `main` from before #62 merged. Triage
  had to confirm it against current `main` before treating it as fixed. The finding was
  still the most useful sentence of the review: **RLS on tables is bypassed by SECURITY
  DEFINER functions, so table policies and function grants must be hardened together.**
- **A merge conflict in CHANGELOG.md.** The branch merged `origin/main` (`ddff5fba`).
  Both PRs had added a "Fixed" entry at the same spot. Both entries were kept.
- **A reviewer nit that opened a production question.** The
  `supabase/functions/generate-embeddings` edge function downloads from a bucket named
  `knowledge-documents` (`index.ts:190-192`), not `ai-knowledge`. No migration creates
  that bucket or any policy on it, it does not exist locally, and nothing in the repo
  invokes the edge function. (The Inngest step named `generate-embeddings` in
  `apps/web/src/lib/inngest/functions/process-drive-doc.ts:104` is unrelated.) Production
  may have a bucket created in the dashboard. Unverified.

## What we would change next time

1. **Audit tables, functions and buckets as one surface from the start.** The first Fix
   B round looked only at table policies. A checklist entry such as "list every SECURITY
   DEFINER function that reads this table, and its grants" would have connected the two
   fixes at planning time instead of in review.
2. **Give the security reviewer the current `main` SHA explicitly,** and ask it to state
   its baseline, so findings already fixed are caught immediately.
3. **Use one database per worktree for parallel migration work,** or sequence the
   migrations, rather than sharing one local database across worktrees with different
   migration sets.
4. **Write the problem and design documents first.** This case study's 01 and 02 were
   reconstructed afterwards.

## Tech debt and follow-ups

Each item was checked against the code on this branch. None is fixed by #62 or #63.

### F1 — The answer cache can return one user's answer to another (high)

- `query_cache` has no user, role or access-scope column
  (`supabase/migrations/20260311000003_create_query_cache.sql:9-19`).
- `match_query_cache` (a SECURITY DEFINER function, now server-only) matches on question
  embedding similarity alone (`20260311000003_create_query_cache.sql:65-91`). The app
  looks it up at `apps/web/src/app/api/ai/chat/route.ts:97-117` and serves a hit at
  lines 368-381.
- The only gate on a hit is `isCacheHitAllowed`
  (`apps/web/src/app/api/ai/chat/route.ts:121-151`). It rejects hits that cite deleted,
  inactive or (for non-admins) admin-level sources. It does not consider who asked, and
  it returns `true` when the stored citations are empty (lines 129, 134).
- The cached answer was generated with the first asker's conversation history in the
  prompt (`chat/route.ts:440-448`) and written at lines 545-549. On the legacy endpoint
  that history is supplied by the client.
- **Risk:** if an answer reflects one user's history or personal context, a different
  user with a similar question (cosine similarity > 0.95, line 14) receives it.
- **Direction:** key the cache by access-level set at minimum, and skip caching when
  history was included. Or scope it per user.

### F2 — The legacy chat endpoint can write into another user's conversation (high)

- `POST /api/ai/chat` inserts the user message, updates the title, and later inserts the
  assistant message for whatever `conversationId` the body contains, using the
  service-role client and without an ownership check
  (`apps/web/src/app/api/ai/chat/route.ts:450-471,551-565`). This bypasses the RLS
  insert policy that requires the conversation to belong to `auth.uid()`
  (`supabase/migrations/20260312000003_create_ai_conversations.sql:81-90`).
- The unified route does check ownership before calling this handler
  (`apps/web/src/app/api/ai/unified-chat/route.ts:126-137,174-183`), but the legacy
  route is still directly reachable by any role that passes `isAiChatRoleAllowed`.
- **Direction:** verify `ai_conversations.user_id = user.id` in the legacy handler, or
  write through the user's RLS-scoped client.

### F3 — LangWatch traces may contain full questions and document text (medium)

- When `LANGWATCH_API_KEY` is set (`apps/web/src/instrumentation.ts:4`), spans record
  the raw question (`chat/route.ts:318`), the retrieved chunk text
  (`chat/route.ts:225-230,407-410`), the whole prompt, including retrieved context and
  history (`chat/route.ts:489`), and the full answer (`chat/route.ts:528,587`).
- Whether production sets the key is unknown (`01-problem.md`, open question 2).
- **Direction:** decide on a retention and redaction policy, and record IDs instead of
  chunk text.

### F4 — Saved history still shows answers from sources the user can no longer access (medium)

- Legacy messages store `content` and `citations`
  (`supabase/migrations/20260312000003_create_ai_conversations.sql:51-61`). Unified turns
  store `knowledge_answer` and `knowledge_sources`
  (`supabase/migrations/20261204000002_unified_ai_threads.sql:21-34`).
- The history route returns both as stored
  (`apps/web/src/app/api/ai/unified-chat/conversations/[context]/[id]/route.ts:102-128,173-199`).
  BSB notes are rechecked on every load (lines 176-183), but knowledge answers are not.
- **Risk:** after a source is changed to `admin`, deleted, or the user is demoted, the
  user's past answers and quoted excerpts (`exactQuote`, up to 300 characters,
  `chat/route.ts:247`) remain visible to them.
- **Direction:** on load, recheck cited source IDs against current access, as the BSB
  path already does, and redact answers that fail.

### F5 — The temporary `AI_CHAT_SUPER_ADMIN_ONLY` gate is still on (by design)

- It is on unless explicitly set to `'false'` (`apps/web/src/lib/ai/chat-access.ts:1-4`,
  `apps/web/src/app/(app)/layout.tsx:26`). F1 and F2 should be fixed before turning it
  off, because both become reachable by every role once it is off.

### F6 — Verify the `knowledge-documents` bucket in production (low)

- Used by `supabase/functions/generate-embeddings/index.ts:190-192`. It has no migration
  and no policy in the repo. Check read-only, with approval, whether it exists and what
  policies it has. Then either codify it in a migration or remove the dead edge function
  path.

### F7 — Smaller items

- **Backfill or constrain `access_level`:** decide whether to set NULL rows to `'all'` or
  `'admin'` and add `NOT NULL` plus a `CHECK (access_level IN ('all','admin'))`
  (`20260311000001_add_knowledge_sources_columns.sql:23`). Use a dry-run backfill script
  per `CLAUDE.md`.
- **Fix the stale comment** at `apps/web/src/app/api/ai/chat/route.ts:286` (it lists
  `hr / cos / ceo`, which `_lib.ts:5` does not grant).
- **Add a route test for `POST /api/ai/chat`** covering the access levels passed to
  retrieval, the cache gate, and the conversation ownership check from F2.
- **Run the proposed read-only production log check** for past signed-out RPC calls
  (`01-problem.md`, open question 1). It needs explicit approval.
- **Longer term:** consider moving retrieval scope into the database (Option 2 or 3 in
  `02-design.md`) so the function no longer trusts a caller-supplied
  `allowed_access_levels`.
