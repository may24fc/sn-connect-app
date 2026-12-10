# 01 · The problem: one chat route, five ways to cross a user boundary

> Part of the AI Assistant pre-rollout hardening series. The earlier part,
> [AI knowledge access hardening](../2026-12-10-ai-knowledge-access-hardening/01-problem.md), locked down the
> knowledge tables and database functions. This part covers the request path that sits on top of them.
> Written during planning, before any code changed. Line references are at `main` commit `984ed816`.

## Why this matters now

The Control Hub AI Assistant answers staff questions from the company's internal knowledge base: policies,
procedures and how-to guides that admins upload under **AI Knowledge**. Since 2026-12-04 every chat surface
meets at one page, `/ai-chat`. That page can also draw on two more sources: the Business Second Brain (BSB, approved
business notes) and 5% Reflection insights.

Today a temporary flag keeps the whole assistant **super-admin only**
(`apps/web/src/lib/ai/chat-access.ts:3`, `AI_CHAT_SUPER_ADMIN_ONLY`, on by default). The business goal is to lift
that flag so every employee can ask the assistant instead of messaging HR or searching shared drives. Lifting it
turns a handful of trusted users into the whole company. Any place where one user's input can reach another
user's screen stops being a curiosity and becomes an incident.

This study covers the gaps that stand between the current code and lifting the flag, in the route that produces
every knowledge answer.

## How a knowledge answer is produced today

Both entry points end in the same handler:

- The unified page posts to `/api/ai/unified-chat`. That route imports the legacy handler directly
  (`apps/web/src/app/api/ai/unified-chat/route.ts:2`, `import { POST as answerKnowledge } from '@/app/api/ai/chat/route'`).
- The older chat hook still posts to `/api/ai/chat` itself (`apps/web/src/hooks/useAIChat.ts:200`).

Inside `apps/web/src/app/api/ai/chat/route.ts` the pipeline is:

1. Validate the body with `chatMessageSchema` (`apps/web/src/lib/schemas/ai.schema.ts:10-20`), then refuse obvious
   personal-data requests (`:332-337`).
2. Embed the question. Only for longer histories, prepend recent assistant text to it (`:343-355`).
3. **Stage 1, semantic cache:** look for a stored answer whose question embedding is at least 0.95 similar
   (`:96-117`, threshold at `:14`). Serve it if the cited sources are still allowed (`:121-155`, `:368-386`).
4. Classify complexity, retrieve knowledge chunks, then call the model with a guardrail system prompt, the retrieved
   context, up to 10 client-supplied history turns and the question (`:436-448`).
5. Stream the answer, **cache it** (`:545-549`), and save the user and assistant messages to the conversation the
   client named (`:450-470`, `:551-565`).

Every database call in that path uses the **service-role client** (`getAdminClient`). The service role is the
Supabase key that bypasses Row Level Security (RLS, Postgres rules that filter rows per user), so the code itself
has to do any per-user checks.

## The gaps

### Gap 1: writes to someone else's conversation (stored prompt injection)

`conversationId` comes from the request body (`ai.schema.ts:15`, read at `chat/route.ts:309`). The route then, with
the service-role client:

- inserts the user's message into `ai_messages` for that conversation (`chat/route.ts:451-462`),
- renames the conversation if its title is still the default (`:465-470`),
- inserts the assistant's answer (`:552-565`).

None of these checks that the caller owns the conversation. The database already has the right rule:
`ai_messages_insert_own_policy` only allows inserts into conversations where `c.user_id = auth.uid()`
(`supabase/migrations/20260312000003_create_ai_conversations.sql:81-90`). But the service role skips RLS, so the
rule never runs.

Why it is worse than a stray message: the unified route loads the last 10 saved messages of a user's knowledge
conversation (`unified-chat/route.ts:206-212`) and gives them to the model as trusted history. A planted
"assistant" message becomes part of the victim's future prompts. That is a **stored prompt injection**: hostile
instructions stored in data the model will later read as its own context. The unified route does check ownership
(`unified-chat/route.ts:176-183`). The legacy route does not, and it can be called directly by anyone the chat
flag allows. Today that's only super-admins; once the flag is lifted, it's every signed-in user.

### Gap 2: the answer cache can serve one user's answer to another

`query_cache` (`supabase/migrations/20260311000003_create_query_cache.sql:9-19`) is one table for the whole company.
Rows hold the question text, its embedding, the full answer and its citations, and expire after 7 days (`:18`).
A lookup matches on embedding similarity alone (`:65-91`). Nothing records who asked or what else was in the prompt.

The answer, though, was written from more than the shared knowledge base. It saw the asker's own wording and up to
10 turns of their history (`chat/route.ts:440-445`). If someone writes "I'm on probation and my manager is Jane Doe,
how much leave do I get?", the answer may repeat those details. Another employee whose question is similar enough
gets that answer back.

### Gap 3: cache poisoning through client-supplied history

This is the most serious cache gap, and it was found while checking Gap 2. The request schema accepts
client-supplied history, including turns labelled as the assistant's (`ai.schema.ts:3-8`, `:14`). The rule that
decides whether history shapes the cache key is not the same as the rule that decides whether the model sees
that history. So a caller can steer the model's answer with invented history while the answer is still
cached as the reply to an ordinary question (`chat/route.ts:545-549`). For up to 7 days, anyone asking that
question gets the steered answer, with real-looking citations from the knowledge base. The exact request
shape is kept out of this document; the tests in the cache-removal PR encode it.

One user can write the "official" answer for everyone.

### Gap 4: cached answers outlive edits to their sources

The cache gate rejects a hit if a cited source was deleted, deactivated or is admin-only for a non-admin
(`chat/route.ts:143-150`). It does not compare the cache row's age with the source's last edit. When an admin
corrects a policy, the old answer can keep being served for up to 7 days.

### Gap 5: the cache key and the stored question disagree

The cache is keyed on the embedding of `searchQuery`, which may include recent assistant text (`:343-355`). The
stored `query_text`, though, is only the latest message (`:263`, written from `latestUserMessage` at `:548`).
A follow-up like "tell me more" is cached as if it stood alone, which makes rows hard to audit and lets
context-dependent answers be reused out of context.

### Smaller observations

- The access-level check runs after a single best match is fetched (`max_results: 1`, `:101-105`). An admin-only
  cached answer can therefore hide a usable everyone-level answer from an employee. That costs a cache miss, not a
  leak.
- Cache writes and message saves are fire-and-forget (`.then(...)` with only a `console.error`). A failed save is
  invisible to the user. That's acceptable for a cache, questionable for history. This study notes it and does
  not change it.

## What "done" looks like (acceptance criteria)

1. No request can read or write a conversation, thread or message the caller does not own. A foreign or
   soft-deleted id returns 404 before any model call or database write, on every AI chat route.
2. No answer reaches a user unless it was generated for them, or was generated only from inputs the server trusts:
   the system prompt, retrieved chunks, and that single question. Client-supplied history never feeds a shared
   answer.
3. A cached answer is never served after any of its cited sources changed, was deactivated or was deleted, or to
   a user whose access level excludes a cited source.
4. Each gap above has a test that fails on the old code and passes on the new code.
5. The existing chat experience keeps working for allowed users: unified page, history reload, legacy hook.

## Constraints

- **Stack:** Next.js 15.5.7 App Router, React 19, Zod 3.24, OpenAI SDK 4.76 for embeddings and chat
  (`apps/web/package.json`), Supabase Postgres with pgvector.
- **`AGENTS.md` and `CLAUDE.md`:** validate every input with Zod; resolve the user through the domain `_lib.ts`
  helper; use the RLS-scoped client by default and the service role only behind an explicit server-side check;
  migrations are append-only; audit sensitive operations and never log personal data.
- **Security model:** RLS is the security boundary. Because this route runs on the service role, application checks
  have to stand in for RLS, or the route should move to the RLS-scoped client where it can.
- **Cost:** the cache exists to save money (`20260311000003_create_query_cache.sql:2`, "cost optimization"). Any
  design should say what it does to model and embedding spend.
- **Parallel work:** Gap 1 and Gaps 2 to 5 ship as two PRs from separate worktrees (split by risk class:
  auth and service-role access vs. cache design). Both edit `chat/route.ts`, so each PR keeps to its own functions.

## Assumptions and open questions

- **Cache value is unknown.** The production hit rate and row counts were not read; production data access needs
  explicit approval, which was not given in this session. The cache design must stay safe without that number and
  say what data would change the choice.
- **Existing production cache rows** may already contain cross-user or poisoned content. Purging them changes
  production data and needs explicit approval. Is there a design that makes old rows unusable without deleting them?
- **Who calls `/api/ai/chat` directly** besides the unified route and `useAIChat`? This decides whether
  client-supplied assistant turns can be dropped.
- **LangWatch:** the tracer is enabled only when `LANGWATCH_API_KEY` is set (`apps/web/src/instrumentation.ts:4`).
  Whether production has it set is unknown. If it does, full questions and retrieved text are being sent to a third
  party. That is a separate gap and a separate study.
- **The temporary super-admin flag** limits today's exposure to super-admins. This assumes the flag stays on until
  both PRs ship.
