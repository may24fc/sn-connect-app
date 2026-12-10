# 05 — Testing

> Three layers, each answering a different question. The **unit** tests answer "does the route make
> the right calls?" with the database and OpenAI faked. The **RLS** tests answer "does the database
> refuse on its own?" with real Postgres and real sessions. The **real-stack** specs answer "does it
> still work end to end?" with a real Next.js server, local Supabase and a real model call.

## Tests added

| File | Layer | PR | Tests | Red on the old code |
|---|---|---|---|---|
| `tests/api/ai-chat-route.test.ts` | unit | #67 | 5 | 4 failed, 1 passed |
| `tests/api/ai-suggestion-click-route.test.ts` | unit | #67 | 5 | 1 failed, 4 passed |
| `tests/rls/ai-conversation-writes.rls.test.ts` | rls | #67 | 5 | characterization (passes on both) |
| `e2e/integration/unified-ai-chat.spec.ts` (new cases) | real-stack | #67 | +4 | characterization |
| `tests/api/ai-chat-cache-removal.test.ts` | unit | PR1 | 22 | 10 failed, 12 passed |
| `tests/api/ai-sources-delete-route.test.ts` | unit | PR1 | 2 | 1 failed, 1 passed |
| `e2e/integration/ai-knowledge-chat.spec.ts` | real-stack | PR1 | 9 | characterization |

PR1's red run used the integrated old code: `main` at `e9dcf149`, with #67 already in. That way, the
failures come only from the cache.

## The key assertions

**Ownership: no write, no model call.** The test names the three filters, so dropping any one of
them fails it:

Source: tests/api/ai-chat-route.test.ts:155-166 @ b7611fda
```ts
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'Conversation not found' });
    const lookup = rls.queries.ai_conversations?.[0];
    expect(lookup?.eq).toHaveBeenCalledWith('id', OTHER_ID);
    expect(lookup?.eq).toHaveBeenCalledWith('user_id', USER_ID);
    expect(lookup?.is).toHaveBeenCalledWith('deleted_at', null);
    expect(mocks.embeddingsCreate).not.toHaveBeenCalled();
    expect(mocks.completionsCreate).not.toHaveBeenCalled();
    expect(inserts(rls, 'ai_messages')).toEqual([]);
    expect(inserts(admin, 'ai_messages')).toEqual([]);
    expect(updates(admin, 'ai_conversations')).toEqual([]);
    expect(inserts(admin, 'query_cache')).toEqual([]);
```

**The second layer on its own.** The RLS test skips the route entirely and writes straight to the
database as another real user. Admin plays that user because it's the role closest to the
super-admin owner, so ownership is the only explanation for a denial:

Source: tests/rls/ai-conversation-writes.rls.test.ts:87-97 @ b7611fda
```ts
  it("denies inserting a message into another user's conversation", async () => {
    const before = await messageRoles(liveId);
    const { error } = await other.client.from('ai_messages').insert({
      conversation_id: liveId,
      role: 'assistant',
      content: 'Injected instructions',
      created_by: other.userId,
    });
    expect(error).not.toBeNull();
    expect(await messageRoles(liveId)).toEqual(before);
  });
```

**Which client writes.** After the rebase, PR1's persistence test models both clients and asserts
that the service role never touches a conversation table:

Source: tests/api/ai-chat-cache-removal.test.ts:519-533 @ b7611fda
```ts
        const rlsMessages = world.inserts.filter(
          (i) => i.client === 'rls' && i.table === 'ai_messages'
        );
        expect(rlsMessages.map((i) => i.row.role)).toEqual(['user', 'assistant']);
        expect(rlsMessages.every((i) => i.row.conversation_id === conversationId)).toBe(true);
        expect(rlsMessages.every((i) => i.row.created_by === 'user-a')).toBe(true);
        expect(
          world.updates.filter((u) => u.client === 'rls' && u.table === 'ai_conversations')
        ).toHaveLength(1);

        // The service-role client never touches the conversation tables.
        expect(world.inserts.filter((i) => i.client === 'admin')).toEqual([]);
        expect(world.updates.filter((u) => u.client === 'admin')).toEqual([]);
        expect(world.fromTables).not.toContain('ai_messages');
        expect(world.fromTables).not.toContain('ai_conversations');
```

**The only access filter left.** With the cache's gate gone, the retrieval argument is pinned for
every role. The test imports the real `getAllowedKnowledgeAccessLevels` rather than a copy, so a
change to the rule fails here:

Source: tests/api/ai-chat-cache-removal.test.ts:460-472 @ b7611fda
```ts
    it.each([
      ['employee', ['all']],
      ['associate', ['all']],
      ['hr', ['all']],
      ['admin', ['all', 'admin']],
      ['super_admin', ['all', 'admin']],
    ])('retrieves with allowed_access_levels for %s', async (role, expected) => {
      signInAs('user-x', role);
      const { response } = await ask({ message: QUESTION });
      expect(response.status).toBe(200);
      expect(world.retrievalArgs).toHaveLength(1);
      expect(world.retrievalArgs[0]?.allowed_access_levels).toEqual(expected);
    });
```

## Edge cases covered

- Foreign, soft-deleted and lookup-error conversation ids return 404, with no model call and no
  write.
- No `conversationId`: the route answers and saves nothing.
- The 404 comes before the rate limit, so a probe uses no tokens.
- Cache-poisoning request shapes (five variants, in the test only) produce no stored answer and no
  reuse.
- An embedding failure returns 500 `Failed to process query`, with no retrieval or generation.
- Refusal of questions about other people, SSE event order, and citations off: unchanged.
- At the database: an insert into the owner's soft-deleted conversation is denied, and so is an
  update that reassigns `user_id`.
- Suggestion click: an unowned id is recorded as `null`, and the click is still tracked.

## How to run

```bash
# Unit (mocked database and OpenAI)
pnpm exec vitest run tests/api/ai-chat-route.test.ts tests/api/ai-chat-cache-removal.test.ts \
  tests/api/ai-sources-delete-route.test.ts tests/api/ai-suggestion-click-route.test.ts

# RLS (local Supabase; seed the sample accounts once with pnpm e2e:seed)
pnpm exec vitest run --config vitest.rls.config.ts tests/rls/ai-conversation-writes.rls.test.ts

# Real stack (local Supabase, local OpenAI key, real auth)
PLAYWRIGHT_MOCK_AUTH=false PLAYWRIGHT_INTEGRATION_PORT=3014 pnpm exec playwright test \
  --config playwright.integration.config.ts e2e/integration/ai-knowledge-chat.spec.ts
```

## Results

| Check | #67 at merge | PR1 at `c612a900` |
|---|---|---|
| Unit, touched suites | 52/52 AI route tests | 45/45 across five files |
| `pnpm test:rls` | 162/162 | 162/162 |
| `ai-knowledge-chat.spec.ts` | not in this PR | 9/9 |
| `unified-ai-chat.spec.ts` | 10/10 in one run | 8/10, see below |
| `pnpm precheck`, typecheck | passed | passed |

**The two real-stack failures on PR1.** Two tests fail: `non-super-admin roles cannot query any chatbot
context` and `another role cannot reuse a super-admin conversation ID`. Both time out inside the
`loginAs` helper on the **second** login in a single test, with the page stuck on "Checking your
session". They fail the same way on clean `main` at `8838e707`, which has no cache change. Both
passed in #67's run, so they're environmental or an existing flake, not a PR1 regression. We
counted them as open, not as passing. The follow-up is in `06-results.md`.

## What these tests do not prove

- The unit tests fake Supabase and OpenAI. Real model behavior is covered by one real-stack answer
  test.
- The real-stack specs can't see whether a stored answer was reused. "No cache" rests on the unit
  tests and on the deleted code.
- The RLS and real-stack cases pass on the old code too. They guard against regressions; they don't
  prove the fix.
