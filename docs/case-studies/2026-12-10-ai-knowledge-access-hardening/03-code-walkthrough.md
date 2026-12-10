# 03 — Code walkthrough

The whole change is two SQL files and two test files, about 330 lines in total. Most of
the work was confirming what **not** to change. This walkthrough follows the order in
which a reviewer should read the code.

## Reading order

1. `apps/web/src/app/api/ai/_lib.ts`: how the app decides who may see what.
2. `apps/web/src/app/api/ai/chat/route.ts`: where that decision is applied, and why every
   database call uses the service role.
3. `supabase/migrations/20261210000001_restrict_ai_rpc_execute.sql`: Fix A, function
   grants.
4. `tests/rls/ai-rpc-execute.rls.test.ts`: proof for Fix A.
5. `supabase/migrations/20261210000002_knowledge_access_level_rls.sql`: Fix B, table
   and storage policies.
6. `tests/rls/knowledge-access-level.rls.test.ts`: proof for Fix B.
7. `tests/rls/local-supabase.ts`: the test harness both tests use.

Read 1 and 2 first, because the migrations only make sense once you know that the app
never needs browser access to these objects.

---

## 1. `apps/web/src/app/api/ai/_lib.ts`: the app-side rule

**Responsibility:** resolves the signed-in user and role for every AI route, maps the
role to knowledge access levels, and hands out the service-role client.

Source: apps/web/src/app/api/ai/_lib.ts:38-50 @ 7e761704
```ts
export function isAiAdmin(role: string | null): boolean {
  return role ? AI_ADMIN_ROLES.includes(role) : false;
}

export function getAllowedKnowledgeAccessLevels(role: string | null): KnowledgeAccessLevel[] {
  return role && AI_KNOWLEDGE_ACCESS_ROLES.includes(role as (typeof AI_KNOWLEDGE_ACCESS_ROLES)[number])
    ? ['all', 'admin']
    : ['all'];
}

export function getAdminClient() {
  return createSupabaseAdminClient();
}
```

**What to notice:**

- `getAllowedKnowledgeAccessLevels` fails closed: an unknown or null role gets `['all']`.
  Fix B's policies encode the **same** rule in SQL (`admin` and `super_admin` see
  everything; everyone else sees only `'all'`). Keeping the two in step is the point of
  defense in depth: if one layer is wrong, the other still holds.
- `getAdminClient()` is a thin wrapper. Its safety depends on every caller checking the
  role first. `CLAUDE.md` permits the service role "only with an explicit server-side
  role or access-grant check".
- `getAuthedSupabase()` (lines 8-36) reads the role from `public.users` through the
  **user's** RLS-scoped client and returns `Unauthorized` if it cannot normalize a role.

## 2. `apps/web/src/app/api/ai/chat/route.ts`: the call sites

**Responsibility:** the RAG pipeline: cache lookup, complexity routing, vector
retrieval, generation and persistence. The unified chat route
(`apps/web/src/app/api/ai/unified-chat/route.ts:2`) imports this `POST` handler and
calls it for knowledge answers, so this is the only retrieval path.

The route authenticates, applies the release flag, and derives the access levels before
touching the database:

Source: apps/web/src/app/api/ai/chat/route.ts:276-289 @ 7e761704
```ts
    const { user, role, error: authError } = await getAuthedSupabase();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!isAiChatRoleAllowed(role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Determine which knowledge source access levels this user may see.
    // admin / super_admin / hr / cos / ceo → all sources
    // employee / associate → only sources marked access_level = 'all'
    const allowedAccessLevels = getAllowedKnowledgeAccessLevels(role);
    const isAdminRole = allowedAccessLevels.includes('admin');
```

The comment on line 286 is stale: `_lib.ts:5` grants `['all', 'admin']` only to `admin`
and `super_admin`, not to `hr`, `cos` or `ceo`. The code is the source of truth. The
comment is a small cleanup item.

Retrieval passes those levels to the SECURITY DEFINER function through the
**service-role** client:

Source: apps/web/src/app/api/ai/chat/route.ts:179-189 @ 7e761704
```ts
async function retrieveContext(
  adminClient: ReturnType<typeof getAdminClient>,
  queryEmbedding: number[],
  allowedAccessLevels: string[]
): Promise<EmbeddingMatch[]> {
  const { data, error } = await adminClient.rpc('match_knowledge_embeddings', {
    query_embedding: queryEmbedding,
    match_threshold: EMBEDDING_MATCH_THRESHOLD,
    match_count: EMBEDDING_MATCH_COUNT,
    allowed_access_levels: allowedAccessLevels,
  });
```

This is exactly why Fix A could revoke browser EXECUTE without touching app code: the
only caller already runs as `service_role`. It is also why Fix B's policy change costs
nothing on this path. `service_role` has `BYPASSRLS`, and the function runs as its
owner anyway.

The answer cache is looked up the same way:

Source: apps/web/src/app/api/ai/chat/route.ts:97-105 @ 7e761704
```ts
async function lookupCache(
  adminClient: ReturnType<typeof getAdminClient>,
  queryEmbedding: number[]
): Promise<{ response_text: string; source_citations: unknown; id: string } | null> {
  const { data, error } = await adminClient.rpc('match_query_cache', {
    query_embedding: queryEmbedding,
    similarity_threshold: CACHE_SIMILARITY_THRESHOLD,
    max_results: 1,
  });
```

The only filter on a cache hit is a citation check done in the app:

Source: apps/web/src/app/api/ai/chat/route.ts:141-150 @ 7e761704
```ts
  const rows = (data ?? []) as Array<{ id: string; access_level: string; deleted_at: string | null; is_active: boolean }>;

  // If any cited source was deleted or deactivated, reject this cache hit
  if (rows.length < sourceIds.length) return false; // source row missing entirely
  if (rows.some((s) => s.deleted_at !== null || !s.is_active)) return false;

  // If any source is admin-only, this cache hit is not safe for non-admins
  if (!isAdminRole && rows.some((s) => s.access_level === 'admin')) return false;

  return true;
```

This gate checks **which sources** an answer cites. It does not check **who asked** or
what conversation history shaped the answer. That is the remaining cache gap, covered in
`06-results.md`. Neither fix changed it.

---

## 3. Fix A: `supabase/migrations/20261210000001_restrict_ai_rpc_execute.sql`

**Responsibility:** make the five AI SECURITY DEFINER functions callable only by
`service_role`, remove the unfiltered overload, and pin `search_path`.

Source: supabase/migrations/20261210000001_restrict_ai_rpc_execute.sql:1-14 @ 7e761704
```sql
-- The knowledge-retrieval, answer-cache and knowledge-version functions run as
-- SECURITY DEFINER, so they bypass row-level security. Only the server calls them,
-- through the service role. Remove the default EXECUTE grants that let browser roles
-- call them, and pin their search_path.

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = public, extensions;

-- The original three-argument overload has no access filter and is unreachable through
-- the API (its call is ambiguous with the four-argument version); the app never uses it.
DROP FUNCTION IF EXISTS public.match_knowledge_embeddings(vector, double precision, integer);

REVOKE EXECUTE ON FUNCTION public.match_knowledge_embeddings(vector, double precision, integer, text[])
  FROM PUBLIC, anon, authenticated;
```

**`SET LOCAL lock_timeout = '5s'`.** `DROP FUNCTION`, `REVOKE` and `ALTER FUNCTION` need
locks on the function. If a long query holds a conflicting lock in production, the
migration would otherwise wait, and every later caller would queue behind it. With
`lock_timeout`, the statement aborts after 5 seconds and the release can be retried.
`SET LOCAL` limits the setting to the current transaction. The repo relies on each
migration file being applied as one transaction, as do the other migrations that use
this line (the convention came from a security review; see
`docs/features/audit-logs-insert-policy/plan.md:30`).

**`SET LOCAL search_path = public, extensions`.** The function signatures name the type
`vector` without a schema. pgvector lives in `public` on the local stack, and
`extensions` is where Supabase conventionally puts extensions. Setting the path makes
the signatures resolve the same way whatever the migration session's default path is.

**Why `DROP ... IF EXISTS` comes first.** Dropping the three-argument overload before
the grants means the later statements address a single, unambiguous retrieval function.
`IF EXISTS` keeps the migration safe on any database where the overload is already gone.
The drop is not reversible by the migration, which is acceptable because nothing calls
the overload. The overload was also removed from the generated types
(`packages/database/src/database.types.ts`, 15 lines deleted in commit `c1c8aa9f`).

**Why revoke from `PUBLIC` *and* from `anon, authenticated`.** These are two separate
grants:

- Postgres grants EXECUTE on every new function to `PUBLIC`, and every role inherits
  `PUBLIC`. Revoking only from `anon` would leave `anon` able to call the function
  through `PUBLIC`.
- Supabase's default privileges on the `public` schema also grant EXECUTE **directly**
  to `anon` and `authenticated`. Revoking only from `PUBLIC` would leave those direct
  grants in place.

After the migration, the local catalog shows only the owner and `service_role` in the
functions' ACLs (`{postgres=X/postgres,service_role=X/postgres}`).

The grants back to the server:

Source: supabase/migrations/20261210000001_restrict_ai_rpc_execute.sql:24-33 @ 7e761704
```sql
GRANT EXECUTE ON FUNCTION public.match_knowledge_embeddings(vector, double precision, integer, text[])
  TO service_role;
GRANT EXECUTE ON FUNCTION public.match_query_cache(vector, double precision, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_cache_hit_count(uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.get_knowledge_source_versions(uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.restore_knowledge_source_version(uuid, integer)
  TO service_role;
```

`service_role` already had EXECUTE through the defaults. The explicit grant makes the
intended end state readable in one file and protects against a future default-privilege
change.

**Pinning each function's `search_path`:**

Source: supabase/migrations/20261210000001_restrict_ai_rpc_execute.sql:35-44 @ 7e761704
```sql
ALTER FUNCTION public.match_knowledge_embeddings(vector, double precision, integer, text[])
  SET search_path = public, extensions;
ALTER FUNCTION public.match_query_cache(vector, double precision, integer)
  SET search_path = public, extensions;
ALTER FUNCTION public.increment_cache_hit_count(uuid)
  SET search_path = public, extensions;
ALTER FUNCTION public.get_knowledge_source_versions(uuid)
  SET search_path = public, extensions;
ALTER FUNCTION public.restore_knowledge_source_version(uuid, integer)
  SET search_path = public, extensions;
```

A SECURITY DEFINER function runs with its owner's rights but, by default, resolves
unqualified names (`knowledge_sources`, the `<=>` operator, `vector`) through the
**caller's** `search_path`. If a caller could put a schema they control first, they
could shadow a table or operator and run code as the owner. Pinning the path closes
that. It is safe here because `anon` and `authenticated` have no CREATE privilege on
`public` or `extensions` (checked on the local stack). Supabase's linter suggests the
stricter `search_path = ''` with fully qualified names; that would have meant rewriting
the function bodies, which Option 1 avoided on purpose.

## 4. `tests/rls/ai-rpc-execute.rls.test.ts`: proof for Fix A

**Responsibility:** prove browser roles get `42501` (insufficient privilege) from all
five functions, and that the service role is not broken.

PostgREST's generated types do not describe the overloads, so the test calls `rpc`
through a narrowly typed cast instead of `any`:

Source: tests/rls/ai-rpc-execute.rls.test.ts:45-50 @ 7e761704
```ts
async function rpc(client: SupabaseClient, call: Call) {
  // The function names are checked at runtime; the generated types do not cover overloads.
  return (
    client.rpc as (name: string, args: Record<string, unknown>) => ReturnType<SupabaseClient['rpc']>
  )(call.name, call.args);
}
```

The denial assertion covers both browser roles in one case. `anonClient()` is
signed-out. Signing the same kind of client in makes it `authenticated`:

Source: tests/rls/ai-rpc-execute.rls.test.ts:67-79 @ 7e761704
```ts
  it.each([...calls, ...unusedCalls].map((call) => [call.name, call]))(
    'refuses %s to signed-out and signed-in callers',
    async (_label, call) => {
      const signedOut = await rpc(anonClient(), call);
      expect(signedOut.error?.code).toBe('42501');

      const client = anonClient();
      const signedIn = await client.auth.signInWithPassword({ email, password });
      expect(signedIn.error).toBeNull();
      const result = await rpc(client, call);
      expect(result.error?.code).toBe('42501');
    }
  );
```

**Fixtures:** the test creates its own throwaway user with a random email and password
via `service.auth.admin.createUser` (lines 53-61) and deletes it in `afterAll` (lines
63-65). The function arguments are synthetic: a constant 1536-dimension vector and
random UUIDs (lines 16-43). A denial test needs no data. It must fail on permission
before any row is read, which is why the assertion is on the error **code**, not on an
empty result. An empty result would also pass if the function ran and simply found
nothing, so a test that checked emptiness would prove nothing.

The non-regression half checks only the three functions the app uses:

Source: tests/rls/ai-rpc-execute.rls.test.ts:81-87 @ 7e761704
```ts
  it.each(calls.map((call) => [call.name, call]))(
    'still serves %s to the service role',
    async (_label, call) => {
      const result = await rpc(service, call);
      expect(result.error).toBeNull();
    }
  );
```

5 denial cases + 3 service cases = 8 tests. On the old grants the 5 denial cases fail.

---

## 5. Fix B: `supabase/migrations/20261210000002_knowledge_access_level_rls.sql`

**Responsibility:** make the table policies enforce `access_level`, and make the
`ai-knowledge` bucket server-only for reads. It changes policies only.

Source: supabase/migrations/20261210000002_knowledge_access_level_rls.sql:20-31 @ 7e761704
```sql
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS knowledge_sources_select_authenticated_policy ON public.knowledge_sources;
CREATE POLICY knowledge_sources_select_authenticated_policy
  ON public.knowledge_sources
  FOR SELECT
  TO authenticated
  USING (
    deleted_at IS NULL
    AND is_active = true
    AND access_level = 'all'
  );
```

**Drop-then-create.** Postgres 15 has no `CREATE OR REPLACE POLICY`, so you change a
policy by dropping and recreating it under the same name. Both statements run in the
migration's transaction while holding the table lock, so other sessions never see a
moment with the policy missing. `IF EXISTS` keeps the migration re-runnable on a
database where the policy was renamed or removed by hand.

**Fail closed on NULL.** `access_level = 'all'` evaluates to NULL, not true, when
`access_level` is NULL, and RLS treats a NULL `USING` result as "deny". The column is
nullable (`20260311000001_add_knowledge_sources_columns.sql:23` sets a default but no
`NOT NULL`), so this matters. The alternative `access_level <> 'admin'` would also yield
NULL for NULL rows, but it would let any **new** level (say, a future `'hr'`) through.
Allow-listing is the robust form.

**Why admins still see everything.** This migration does not touch
`knowledge_sources_select_admin_all_policy`
(`20260221000011_create_knowledge_tables.sql:98-105`), which allows rows when
`user_has_any_role(auth.uid(), ARRAY['admin', 'super_admin'])`. Both are permissive
`SELECT` policies `TO authenticated`, so Postgres ORs them. An admin passes the second
even where the first denies.

The chunks policy mirrors the same three checks through the parent source:

Source: supabase/migrations/20261210000002_knowledge_access_level_rls.sql:33-46 @ 7e761704
```sql
DROP POLICY IF EXISTS knowledge_embeddings_select_authenticated_policy ON public.knowledge_embeddings;
CREATE POLICY knowledge_embeddings_select_authenticated_policy
  ON public.knowledge_embeddings
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.knowledge_sources ks
      WHERE ks.id = source_id
        AND ks.is_active = true
        AND ks.deleted_at IS NULL
        AND ks.access_level = 'all'
    )
  );
```

The `EXISTS` subquery reads `knowledge_sources` and is itself subject to that table's
RLS for the caller. That is harmless here, because the subquery's conditions are a
subset of what the caller can already see. Note that the policy restates the checks
instead of relying on that nesting, so it stays correct even if the sources policy
changes later.

Finally, the bucket:

Source: supabase/migrations/20261210000002_knowledge_access_level_rls.sql:44-48 @ 7e761704
```sql
        AND ks.access_level = 'all'
    )
  );

DROP POLICY IF EXISTS "ai_knowledge_authenticated_select" ON storage.objects;
```

There is no replacement policy. Supabase Storage denies every operation on
`storage.objects` that no policy allows, so after this line no client role can
download, create a signed URL for, or list `ai-knowledge` objects. The upload route
still works because it uses the service role
(`apps/web/src/app/api/ai/sources/upload/route.ts:105-158`). The admin insert and delete
policies (`20260311000001_add_knowledge_sources_columns.sql:73-85,96-108`) are kept,
so nothing that currently works is taken away.

## 6. `tests/rls/knowledge-access-level.rls.test.ts`: proof for Fix B

**Responsibility:** prove what each role can read from both tables and the bucket.

**Fixtures.** One source per edge case, created with the service client so their
creation does not depend on the policies under test:

Source: tests/rls/knowledge-access-level.rls.test.ts:24-38 @ 7e761704
```ts
  all: { source_type: 'manual', content: 'all-level content', access_level: 'all' },
  admin: { source_type: 'txt', file_path: adminFilePath, access_level: 'admin' },
  inactive: {
    source_type: 'manual',
    content: 'inactive content',
    access_level: 'all',
    is_active: false,
  },
  deleted: {
    source_type: 'manual',
    content: 'deleted content',
    access_level: 'all',
    deleted_at: new Date().toISOString(),
  },
  nullLevel: { source_type: 'manual', content: 'unset-level content', access_level: null },
```

Each fixture becomes a `knowledge_sources` row with a unique run ID in its title:

Source: tests/rls/knowledge-access-level.rls.test.ts:76-88 @ 7e761704
```ts
      const { data, error } = await service
        .from('knowledge_sources')
        .insert({
          title: `rls ${key} ${runId}`,
          processing_status: 'ready',
          is_active: true,
          ...fields,
        })
        .select('id')
        .single();
      if (error || !data) throw error ?? new Error(`no ${key} source inserted`);
      ids[key] = (data as { id: string }).id;
    }
```

`is_active: true` comes before `...fields`, so the `inactive` fixture's
`is_active: false` wins. Each source also gets one chunk with a one-hot embedding
(lines 90-98), and the admin source's file is uploaded to the bucket under a run-scoped
path (lines 66-71). `afterAll` removes chunks, sources and the file (lines 101-108).

**Scoping reads to this run.** The shared local database may contain other knowledge
rows, for example from `pnpm e2e:seed` or a developer's manual testing. The read helpers
therefore filter to this run's IDs and compare sorted ID lists:

Source: tests/rls/knowledge-access-level.rls.test.ts:51-62 @ 7e761704
```ts
async function readableSourceIds(client: SupabaseClient): Promise<Array<string>> {
  const { data } = await client.from('knowledge_sources').select('id').in('id', allIds());
  return ((data ?? []) as Array<{ id: string }>).map((row) => row.id).sort();
}

async function readableChunkSourceIds(client: SupabaseClient): Promise<Array<string>> {
  const { data } = await client
    .from('knowledge_embeddings')
    .select('source_id')
    .in('source_id', allIds());
  return ((data ?? []) as Array<{ source_id: string }>).map((row) => row.source_id).sort();
}
```

RLS denial on a `SELECT` is silent: PostgREST returns `200` with fewer rows, not an
error. So these tests assert the **exact set** of visible IDs. A test that only checked
"the admin source is not visible" would pass even if the policy hid everything.

**The employee assertion** (one case covers four hidden fixtures):

Source: tests/rls/knowledge-access-level.rls.test.ts:110-116 @ 7e761704
```ts
  it('shows an employee only the active all-level source and its chunks', async () => {
    const { client } = await signInAs('employee');

    // Excludes admin-level, inactive, soft-deleted and unset access_level sources.
    expect(await readableSourceIds(client)).toEqual(idsOf('all'));
    expect(await readableChunkSourceIds(client)).toEqual(idsOf('all'));
  });
```

The admin and super-admin case (lines 118-127) expects all five IDs, which proves the
untouched admin policy still ORs in.

**Storage denial for every role**, including admins, and through all three read paths:

Source: tests/rls/knowledge-access-level.rls.test.ts:129-143 @ 7e761704
```ts
  it.each<SampleRole>(['employee', 'admin', 'super_admin'])(
    'denies %s direct reads of the knowledge file in storage',
    async (role) => {
      const { client } = await signInAs(role);

      const downloaded = await client.storage.from(BUCKET).download(adminFilePath);
      expect(downloaded.data).toBeNull();

      const signed = await client.storage.from(BUCKET).createSignedUrl(adminFilePath, 60);
      expect(signed.data).toBeNull();

      const listed = await client.storage
        .from(BUCKET)
        .list(adminFileFolder, { search: adminFileName });
      expect((listed.data ?? []).map((item) => item.name)).not.toContain(adminFileName);
```

A signed URL is a separate read path: if `createSignedUrl` succeeded, the caller could
download the file later without any policy check. Listing is a metadata leak. All three
are checked.

## 7. `tests/rls/local-supabase.ts`: the harness

Source: tests/rls/local-supabase.ts:18-25 @ 7e761704
```ts
export function anonClient(): SupabaseClient {
  return createClient(localEnv.url, localEnv.anonKey, clientOptions);
}

/** Service-role client for arranging and restoring fixtures only; never for assertions about RLS. */
export function serviceClient(): SupabaseClient {
  return createClient(localEnv.url, localEnv.serviceRoleKey, clientOptions);
}
```

`localEnv` comes from `loadLocalSupabaseEnv()` (line 5), which refuses non-local
Supabase URLs, so these tests cannot run against production. `signInAs(role)` (lines
27-41) signs in the seeded sample accounts created by `pnpm e2e:seed`. The rule in the
doc comment ("never for assertions about RLS") is the key discipline: the service role
bypasses RLS, so any assertion made through it says nothing about policies.
