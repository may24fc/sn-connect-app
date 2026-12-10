# 07 — Study guide

## Takeaways

1. A SECURITY DEFINER function bypasses row-level security, so fixing table policies
   without also revoking browser EXECUTE on the functions that read those tables leaves
   the hole open.
2. Postgres grants EXECUTE to `PUBLIC` by default and Supabase adds direct grants to
   `anon` and `authenticated`, so least privilege means revoking from all three and
   granting back only to `service_role`.
3. Allow-list access values (`access_level = 'all'`) so that NULL and any future value
   fail closed.
4. A security test is only evidence once you have seen it fail on the old schema, and
   for RLS it must assert the exact visible set, because denial is silent.
5. In RAG, access control belongs at retrieval and in every cache or trace that stores
   retrieved content, not in the prompt.

## Glossary

| Term | Meaning |
| --- | --- |
| RLS (row-level security) | Postgres policies that filter which rows a role can read or write |
| Permissive policy | The default policy kind. Several permissive policies for the same command combine with OR. |
| Restrictive policy | A policy that must also pass (AND) in addition to at least one permissive policy |
| SECURITY DEFINER | A function that runs with its owner's privileges. If the owner bypasses RLS, so does the function. |
| SECURITY INVOKER | A function that runs with the caller's privileges (the default) |
| `search_path` | The ordered list of schemas Postgres searches for unqualified names |
| `PUBLIC` | A pseudo-role meaning "every role, including future ones" |
| `anon` / `authenticated` | Supabase roles for signed-out requests and requests carrying a user JWT |
| `service_role` | Supabase's server role (secret key). It has `BYPASSRLS`. |
| `BYPASSRLS` | A role attribute that skips all RLS policies |
| PostgREST | The REST server Supabase puts in front of Postgres (`/rest/v1/...`, `/rest/v1/rpc/...`) |
| RPC | Calling a Postgres function through PostgREST's `/rpc/` endpoint |
| SQLSTATE 42501 | `insufficient_privilege`. PostgREST returns 401 without a JWT and 403 with one. |
| Fail closed | When unsure (NULL, unknown, error), deny |
| Defense in depth | Enforcing the same rule in more than one layer |
| `lock_timeout` | Maximum time a statement waits for a lock before aborting |
| RAG | Retrieval-augmented generation: answer from retrieved documents rather than model memory |
| Grounding / citations | Constraining the answer to retrieved context and labeling which chunk supports which claim |
| Semantic cache | A cache keyed by embedding similarity rather than exact text |
| Signed URL | A time-limited URL that grants access to a storage object without further policy checks |
| Red-green test | A test first run on the broken code (red), then on the fix (green) |

## Practice exercises

### 1. Prove a SECURITY DEFINER function leaks rows past RLS

In a scratch local schema, create a table `notes(id uuid, owner uuid, body text)` with RLS
that lets users see only their own rows. Create a SECURITY DEFINER function
`all_notes()` that returns every row, owned by a role with `BYPASSRLS`. Write a Vitest
test that signs in as user A, reads `notes` directly (expect only A's rows), then calls
`rpc('all_notes')` (expect B's rows too). That test is your red. Then revoke EXECUTE and
make the test assert `42501`.

*Hint:* the shape of the denial assertion, with no `any`:

Illustrative (not from the repo):
```ts
import type { SupabaseClient } from '@supabase/supabase-js';
import { expect } from 'vitest';

type RpcResult = { data: unknown; error: { code?: string } | null };

async function expectRefused(client: SupabaseClient, fn: string): Promise<void> {
  const result = (await client.rpc(fn)) as RpcResult;
  expect(result.error?.code).toBe('42501');
}
```

Remember to revoke from `PUBLIC` as well as `anon` and `authenticated`.

### 2. Scope the answer cache by access level

Change the cache design so a non-admin can never receive an answer generated with admin
context, **without** relying on the citation check. Add a column (for example
`access_scope text[]`) and filter on it in the lookup.

*Hint:* make the cache key a pure function of the scope, and test it:

Illustrative (not from the repo):
```ts
type AccessLevel = 'all' | 'admin';

export function cacheScopeKey(levels: ReadonlyArray<AccessLevel>): string {
  return [...new Set(levels)].sort().join(',');
}

// cacheScopeKey(['admin', 'all']) === cacheScopeKey(['all', 'admin']) === 'admin,all'
```

Then decide what to do with answers whose prompt included conversation history. The
simplest safe choice is not to cache them.

### 3. Add the ownership check to the legacy chat endpoint

Write a failing test showing that `POST /api/ai/chat` with another user's
`conversationId` inserts into `ai_messages`. Then fix it by checking
`ai_conversations.user_id` before any write.

*Hint:* the check should return the same 404 the unified route returns
(`apps/web/src/app/api/ai/unified-chat/route.ts:126-137`), so the response does not
reveal whether the conversation exists.

### 4. Write a fail-closed policy and prove it

Add a fixture with `access_level = 'hr'` (a value that does not exist yet) to a copy of
`tests/rls/knowledge-access-level.rls.test.ts`, on a local stack only. Predict what an
employee sees under `access_level = 'all'` and under `access_level <> 'admin'`, then run
it to confirm.

*Hint:* the source has no `CHECK` constraint on `access_level`, so the insert succeeds.

### 5. Redact a trace span

Rewrite the retrieval span in `chat/route.ts` so it records chunk IDs and similarity
scores but no chunk text. Add a unit test with a fake tracer to assert that no recorded
attribute contains a fixture's chunk text.

*Hint:* define a minimal interface such as
`interface SpanLike { setAttribute(key: string, value: string | number | boolean): void }`
and inject it, rather than mocking the LangWatch module.

## Self-check questions

**1. Fix B narrows the table policies. Why was Fix A still needed for an employee not to
get admin chunks?**

<details>
<summary>Answer</summary>

`match_knowledge_embeddings` is SECURITY DEFINER and owned by `postgres`, which has
`BYPASSRLS`. Its query ignores table policies, and it took `allowed_access_levels` from
the caller. An employee could call it via `/rest/v1/rpc/` with `['all','admin']`. Only
revoking EXECUTE (Fix A) stops that.
</details>

**2. Why does `REVOKE ... FROM anon, authenticated` alone not remove access?**

<details>
<summary>Answer</summary>

Postgres grants EXECUTE on new functions to `PUBLIC`, and every role inherits `PUBLIC`.
You must revoke from `PUBLIC` too. Conversely, Supabase also grants EXECUTE directly to
`anon` and `authenticated`, so revoking only from `PUBLIC` is not enough either.
</details>

**3. How do admins still read admin-level sources after Fix B, when the authenticated
policy now requires `access_level = 'all'`?**

<details>
<summary>Answer</summary>

`knowledge_sources_select_admin_all_policy` is a separate permissive SELECT policy for
`authenticated` that allows rows when `user_has_any_role(auth.uid(), ARRAY['admin',
'super_admin'])`. Permissive policies combine with OR, so an admin passes it.
</details>

**4. The bucket test checks `download`, `createSignedUrl` and `list`. Why not just
`download`?**

<details>
<summary>Answer</summary>

A signed URL, once issued, lets anyone holding it download the file without further
policy checks. Listing leaks file names and metadata. Each is a separate read path that
a narrower policy might still allow.
</details>

**5. Why does the employee test compare the exact sorted ID list instead of checking
that the admin source is absent?**

<details>
<summary>Answer</summary>

RLS denial is silent: PostgREST returns 200 with fewer rows. A policy that hid
everything, or a typo that queried the wrong table, would pass an "absent" check. The
exact set proves both that the right rows are visible and that the wrong ones are not.
</details>

## Further reading

- PostgreSQL 15, `CREATE FUNCTION` ("Writing SECURITY DEFINER Functions Safely"): https://www.postgresql.org/docs/15/sql-createfunction.html
- PostgreSQL 15, row security policies: https://www.postgresql.org/docs/15/ddl-rowsecurity.html
- PostgreSQL 15, `CREATE POLICY`: https://www.postgresql.org/docs/15/sql-createpolicy.html
- PostgreSQL 15, privileges: https://www.postgresql.org/docs/15/ddl-priv.html
- Supabase, row-level security: https://supabase.com/docs/guides/database/postgres/row-level-security
- Supabase, database functions: https://supabase.com/docs/guides/database/functions
- Supabase Storage, access control: https://supabase.com/docs/guides/storage/security/access-control
- Supabase, RAG with permissions: https://supabase.com/docs/guides/ai/rag-with-permissions
- PostgREST, errors: https://docs.postgrest.org/en/stable/references/errors.html
- PostgREST, functions as RPC: https://docs.postgrest.org/en/stable/references/api/functions.html
- OWASP LLM08:2025 Vector and Embedding Weaknesses: https://genai.owasp.org/llmrisk/llm082025-vector-and-embedding-weaknesses/
- OWASP LLM02:2025 Sensitive Information Disclosure: https://genai.owasp.org/llmrisk/llm022025-sensitive-information-disclosure/
- In this repo: `AGENTS.md` ("UI Verification With Playwright" → "Validation layers"), `.github/agents/README.md` ("Split PRs by risk class")
