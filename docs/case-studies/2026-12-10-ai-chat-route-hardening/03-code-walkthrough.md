# 03 — Code walkthrough

> Two PRs: #67 (conversation ownership, merged as `e9dcf149`) and `fix/ai-answer-cache-removal` (PR1,
> answer-cache removal). Unpinned excerpts are from the final code. Excerpts marked `@ 984ed816` show
> `main` before either PR.

## Reading order

1. `apps/web/src/app/api/ai/chat/route.ts`: the ownership check (§1), the writes that moved to the
   caller's session (§2), and the two cache stages that were deleted (§3, §4).
2. `apps/web/src/app/api/ai/sources/[id]/route.ts`: the cache invalidation that went with it (§5).
3. `apps/web/src/app/api/ai/suggestions/click/route.ts`: the same rule applied to an audit field (§6).
4. The tests, in `05-testing.md`.

The route's order after both PRs: auth and role gate → Zod → **ownership check** → key check (503) →
rate limit (429) → refusal of questions about other people → embedding → complexity router →
retrieval → **user-message save** → generation and streaming → **assistant-message save** → audit row.

---

## 1. The ownership check (#67)

Before the fix, the route never looked at who owned `conversationId`. It went straight to writing.
This is the first write, using the service-role client:

Source: apps/web/src/app/api/ai/chat/route.ts:450-462 @ 984ed816
```ts
      // ── Persist user message if conversationId is provided ──
      if (conversationId) {
        adminClient
          .from('ai_messages')
          .insert({
            conversation_id: conversationId,
            role: 'user',
            content: latestUserMessage,
            created_by: user.id,
          })
          .then(({ error: insertError }) => {
            if (insertError) console.error('Failed to persist user message:', insertError);
          });
```

`adminClient` bypasses RLS, so this insert succeeded for **any** conversation id, and the title
rename and the assistant insert below it did too. The fix adds one query, placed before anything
that costs money or writes:

Source: apps/web/src/app/api/ai/chat/route.ts:229-242 @ b7611fda
```ts
    // The id comes from the client: prove the caller owns a live conversation before any
    // model call or write. 404 either way, so another user's id is indistinguishable from none.
    if (conversationId) {
      const { data: owned, error: ownedError } = await supabase
        .from('ai_conversations')
        .select('id')
        .eq('id', conversationId)
        .eq('user_id', user.id)
        .is('deleted_at', null)
        .maybeSingle();
      if (ownedError || !owned) {
        return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
      }
    }
```

Three details matter:

- **`supabase`, not `adminClient`.** This is the caller's RLS-scoped client. The explicit
  `user_id` filter and RLS give the same answer here, which is the point: the check doesn't depend on
  remembering to filter.
- **`ownedError || !owned` → 404.** A database error is treated as "not yours". That fails closed,
  because a transient error can't open the door.
- **404, not 403.** A 403 would confirm that the id exists. With a 404, "someone else's" and "doesn't
  exist" look the same.

The key check and rate limit (`route.ts:244-249`) now come **after** this block. A probe with a foreign
id doesn't use up the caller's rate-limit tokens, and the answer doesn't depend on whether the server
has an OpenAI key configured.

## 2. Writes move to the caller's session (#67)

The check proves ownership once. The writes then use the same RLS-scoped client, so the database
checks again on every row:

Source: apps/web/src/app/api/ai/chat/route.ts:365-378 @ b7611fda
```ts
      // ── Persist user message if conversationId is provided ──
      // RLS-scoped: ai_messages/ai_conversations policies re-check ownership on every write.
      if (conversationId) {
        supabase
          .from('ai_messages')
          .insert({
            conversation_id: conversationId,
            role: 'user',
            content: latestUserMessage,
            created_by: user.id,
          })
          .then(({ error: insertError }: { error: unknown }) => {
            if (insertError) console.error('Failed to persist user message:', insertError);
          });
```

Compared with §1, only the client changed, from `adminClient` to `supabase`. That one word is the
second layer: if the route check is ever removed or bypassed, `ai_messages_insert_own_policy` still
rejects the row. The same swap was made for the default-title rename (`route.ts:381-386`) and for the
assistant message, which is saved after the `done` event (`route.ts:461-475`).

The user message is saved **before** generation starts, and the assistant message **after** streaming
ends. The writes are fire-and-forget: a failed insert is logged and the answer still streams. The title
rename discards its result (`.then(() => {})`), as it did before the fix.

## 3. Deleted: the cache lookup (PR1)

Before PR1, the embedding computed for retrieval was used first to search for a stored answer:

Source: apps/web/src/app/api/ai/chat/route.ts:368-380 @ 984ed816
```ts
      try {
        const cacheHit = await lookupCache(adminClient, queryEmbedding);
        if (cacheHit) {
          const cacheAllowed = await isCacheHitAllowed(adminClient, cacheHit.source_citations, isAdminRole);
          if (cacheAllowed) {
            const cachedCitations = Array.isArray(cacheHit.source_citations)
              ? (cacheHit.source_citations as Citation[])
              : [];
            requestSpan.setAttribute('ai.chat.cache_hit', true);
            requestSpan.setAttribute('ai.chat.outcome', 'cache_hit');
            requestSpan.setOutput('text', cacheHit.response_text);
            requestSpan.end();
            return streamSingleResponse(cacheHit.response_text, cachedCitations, conversationId);
```

Read it against the gaps in `01-problem.md`:

- `lookupCache` searched **one table shared by every user** at 0.95 similarity, so a hit could be
  another person's answer (gap 2).
- `isCacheHitAllowed` checked the citations only for admin-level sources. It didn't check whether a
  cited source had changed since the answer was stored (gap 4).
- `return streamSingleResponse(...)` returned **before** the save code ran, so a cache hit left the
  turn out of the conversation's history.

After PR1 the stage is only the embedding, which retrieval still needs:

Source: apps/web/src/app/api/ai/chat/route.ts:292-301 @ b7611fda
```ts
      // ── Stage 1: Query embedding (used for retrieval) ──
      let queryEmbedding: number[];
      try {
        queryEmbedding = await generateQueryEmbedding(openai, searchQuery);
      } catch (embeddingError) {
        requestSpan.recordException(embeddingError instanceof Error ? embeddingError : new Error(String(embeddingError)));
        requestSpan.end();
        console.error('Embedding generation failed:', embeddingError);
        return NextResponse.json({ error: 'Failed to process query' }, { status: 500 });
      }
```

With the cache's own gate gone, the retrieval RPC's `allowed_access_levels` argument is the route's
only access filter. The database enforces it as well, since #63:

Source: apps/web/src/app/api/ai/chat/route.ts:126-131 @ b7611fda
```ts
  const { data, error } = await adminClient.rpc('match_knowledge_embeddings', {
    query_embedding: queryEmbedding,
    match_threshold: EMBEDDING_MATCH_THRESHOLD,
    match_count: EMBEDDING_MATCH_COUNT,
    allowed_access_levels: allowedAccessLevels,
  });
```

## 4. Deleted: the cache write (PR1)

Source: apps/web/src/app/api/ai/chat/route.ts:545-549 @ 984ed816
```ts
                // ── Stage 5: Cache the response (async) ──
                // Only cache if we had real context matches — never cache refusal/fallback responses
                if (fullResponse.length > 0 && contextMatches.length > 0) {
                  cacheResponse(adminClient, latestUserMessage, queryEmbedding, fullResponse, sourceCitations);
                }
```

The stored key was `queryEmbedding`, built from `searchQuery`. On a follow-up question that includes
recent history, but `latestUserMessage` is the text it stored. And `fullResponse` may have been shaped
by history the client supplied. So one user's conversation could decide the answer another user
received (gaps 3 and 5). Nothing replaces this block: after `done`, the route saves the assistant
message (§2) and writes the audit row.

## 5. Deleted: cache invalidation on source delete (PR1)

Source: apps/web/src/app/api/ai/sources/[id]/route.ts:175-187 @ b7611fda
```ts
    // Clean up associated embeddings
    await adminClient.from('knowledge_embeddings').delete().eq('source_id', id);

    await insertAuditRow(adminClient, {
      performed_by: user.id,
      action: 'delete_knowledge_source',
      table_name: 'knowledge_sources',
      record_id: id,
      operation: 'DELETE',
      metadata: {},
    });

    return NextResponse.json({ success: true });
```

A `query_cache` delete keyed on citations used to sit between the embeddings delete and the audit row.
It was the only invalidation the cache had: an edited, deactivated or restored source never cleared
it. With the cache gone, the handler has nothing to invalidate. One side effect matters for the
evidence in `02-design.md`: this delete also removed rows, so the 14 production rows are the ones that
remained, not a count of every write.

## 6. The same rule for an audit field (#67)

`POST /api/ai/suggestions/click` writes its audit row with the service role and copied the client's
`conversationId` into the metadata. The review applied the same rule to it: no client-supplied id
reaches a service-role write unchecked.

Source: apps/web/src/app/api/ai/suggestions/click/route.ts:30-42 @ b7611fda
```ts
    // The id comes from the client and is written with the service role, so record it only
    // when the caller owns a live conversation. The click itself is still tracked.
    let conversationId: string | null = null;
    if (payload.conversationId) {
      const { data: owned } = await supabase
        .from('ai_conversations')
        .select('id')
        .eq('id', payload.conversationId)
        .eq('user_id', user.id)
        .is('deleted_at', null)
        .maybeSingle();
      conversationId = owned ? payload.conversationId : null;
    }
```

This route **drops** the field instead of rejecting the request, unlike §1. A click on a
conversation deleted in another tab is still a real click, and the field is optional analytics
(see `adr.md`). The check is the same query as §1, and the same query exists in `unified-chat`. One
shared helper would keep the three in step; that's a follow-up (see `06-results.md`).

## What stayed on purpose

- **Telemetry names.** The audit row's `cache_hit: false` and the `ai.chat.cache_hit` and
  `ai.chat.outcome = 'generated'` span attributes are still emitted, so dashboards and audit queries
  keep working.
- **The database functions.** `match_query_cache` and `increment_cache_hit_count` remain until PR2's
  migration drops them. No app code calls them after PR1. The `query_cache` table stays, frozen and
  unread, until the user decides on dropping it.
