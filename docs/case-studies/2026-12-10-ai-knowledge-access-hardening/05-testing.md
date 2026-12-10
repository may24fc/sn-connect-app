# 05 — Testing

Both fixes change only grants and policies, so the tests are **`rls`-layer** tests
(AGENTS.md "Validation layers"). They run as real Supabase users against the local stack
through PostgREST and Storage, exactly the path an attacker would use. No UI changed, so
there is no Playwright evidence, and none is required.

## Tests added

| File | PR | Cases | What it proves |
| --- | --- | --- | --- |
| `tests/rls/ai-rpc-execute.rls.test.ts` | #62 | 8 | For each of the 5 functions, a signed-out caller and a signed-in caller get SQLSTATE `42501`. For the 3 functions the app uses, the service role still succeeds. |
| `tests/rls/knowledge-access-level.rls.test.ts` | #63 | 6 | An employee sees exactly the one active, non-deleted, `all`-level source and its chunks. Admin and super_admin each see all five fixture sources and their chunks. Employee, admin and super_admin are each refused download, signed URL and listing of a knowledge file. |

## Edge cases covered

- **Signed-out vs signed-in.** Both browser roles are checked in one case
  (`ai-rpc-execute.rls.test.ts:67-79`). The grant fix had to cover `PUBLIC`, `anon` and
  `authenticated`.
- **Functions the app never calls.** `get_knowledge_source_versions` and
  `restore_knowledge_source_version` are tested for refusal only
  (`ai-rpc-execute.rls.test.ts:36-43`). There is no service-role success case, because
  no app path depends on them.
- **Inactive, soft-deleted and NULL `access_level` sources** are hidden from non-admins
  (`knowledge-access-level.rls.test.ts:26-38,110-116`). The NULL case shows the policy
  fails closed.
- **Admins still see everything,** including inactive, deleted and NULL-level sources
  (`knowledge-access-level.rls.test.ts:118-127`). This proves the untouched permissive
  admin policy still ORs in.
- **Three storage read paths** (`download`, `createSignedUrl`, `list`) for **every**
  role, admins included (`knowledge-access-level.rls.test.ts:129-145`). A signed URL
  would bypass policies once issued.
- **Chunks follow their source.** Every fixture source has a chunk, and the chunk
  visibility set must equal the source visibility set.
- **Isolation from other data.** Reads are filtered to this run's fixture IDs, so
  pre-existing rows in the shared local database do not affect the result
  (`knowledge-access-level.rls.test.ts:51-62`).

## How to run

All commands below exist in the root `package.json` or `vitest.rls.config.ts` (checked
2026-12-10). They target the **local** stack only. Never use `pnpm db:migrate` (it pushes
to production) or any `--linked` command for testing.

Illustrative (not from the repo):
```bash
# 1. Start the local stack. "-x vector" skips Supabase's Vector logging service, not pgvector.
pnpm supabase:start

# 2. Confirm which migrations the local database has (read-only).
pnpm exec supabase migration list --local

# 3. Apply pending migrations to the LOCAL database only.
pnpm db:migrate:local

# 4. Create the local sample accounts (employee, associate, admin, super_admin).
pnpm e2e:seed

# 5. Focused RLS tests for this feature.
pnpm exec vitest run -c vitest.rls.config.ts tests/rls/knowledge-access-level.rls.test.ts
pnpm exec vitest run -c vitest.rls.config.ts tests/rls/ai-rpc-execute.rls.test.ts

# 6. Whole RLS suite (all files in tests/rls/, run serially).
pnpm test:rls

# 7. AI route and library unit tests (mocked; no database).
pnpm exec vitest run tests/api/unified-ai-chat-route.test.ts tests/api/ai-suggestions-route.test.ts tests/api/ai-suggestion-click-route.test.ts tests/lib/ai-chat-access.test.ts tests/lib/ai-stream-completion.test.ts

# 8. Type and repository checks.
pnpm typecheck
pnpm precheck
```

`vitest.rls.config.ts` includes `tests/rls/**/*.test.ts`, sets `fileParallelism: false`
because the files share one database, and uses 30-second test and hook timeouts.
`tests/rls/local-supabase.ts` refuses non-local Supabase URLs.

### Reproducing the red run

The red runs were taken by running each new test against the local stack **before**
applying the new migration. To reproduce one later you need a local database without
the migration. Do this only on the local stack, and be aware that resetting it deletes
local data and requires `pnpm e2e:seed` again. Do not use `supabase migration repair`
to fake migration history.

## Results

### Reported during implementation (2026-12-10)

| Run | Result |
| --- | --- |
| Fix A test, old grants (red) | 5 failed (the 5 refusal cases) |
| Fix A test, after migration (green) | 8/8 passed |
| Full `test:rls` after Fix A | 151 passed |
| Unified chat route tests after Fix A | 11/11 passed |
| `pnpm typecheck` after Fix A | passed |
| Fix B test, first round, old policies (red) | 2 failed: the employee received admin sources and chunks, and downloaded the admin file |
| Fix B test, first round (green) | 4/4 passed |
| Fix B test, after review, old policies (red) | 4 failed / 2 passed: the employee saw 3 sources (`all`, `admin`, and the NULL-level one), and all 3 roles downloaded the file. The 2 admin/super_admin visibility cases passed, as expected. |
| Fix B test, after review (green) | 6/6 passed |
| Full `test:rls` after Fix B (with Fix A merged in) | 157/157 passed, 15 files |
| AI route tests after Fix B | 20/20 passed |
| `pnpm typecheck`, `pnpm precheck` after Fix B | passed |
| Fix A in production | A signed-out REST call to the retrieval RPC with `match_count: 0` (which cannot return data either way) got HTTP 401 permission denied. PostgREST maps SQLSTATE 42501 to 401 for unauthenticated requests and 403 for authenticated ones. |

Why the old policies showed only 3 sources to the employee, not 4 or 5: the old policy
already hid inactive and soft-deleted sources (`deleted_at IS NULL AND is_active = true`
at `20260221000011_create_knowledge_tables.sql:94-95`). What it missed was
`access_level`, so the admin-level and NULL-level sources leaked.

### Re-run while writing this case study (2026-12-10, local stack)

The local database had both `20261210000001` and `20261210000002` applied
(`supabase migration list --local`).

| Command | Result |
| --- | --- |
| `pnpm exec vitest run -c vitest.rls.config.ts tests/rls/knowledge-access-level.rls.test.ts tests/rls/ai-rpc-execute.rls.test.ts` | 2 files, 14/14 passed (6 + 8), 0 skipped |
| `pnpm exec vitest run tests/api/unified-ai-chat-route.test.ts tests/api/ai-suggestions-route.test.ts tests/api/ai-suggestion-click-route.test.ts` | 3 files, 16 passed (11 + 2 + 3) |
| `pnpm exec vitest run tests/lib/ai-chat-access.test.ts tests/lib/ai-stream-completion.test.ts` | 2 files, 4 passed (2 + 2) |

The PR reported "AI route tests: 20 passed" but did not record which files. The five
files above add up to 20, which is consistent with that report. This mapping is a
reconstruction.

Read-only catalog checks on the local database, also run while writing this:

- `pg_proc.proacl` for all five functions: `{postgres=X/postgres,service_role=X/postgres}`.
  `proconfig`: `search_path=public, extensions`.
- `pg_roles`: `postgres` and `service_role` have `rolbypassrls = true`. `anon` and
  `authenticated` do not.
- `storage` policies named `ai_knowledge%`: only `ai_knowledge_admin_insert` and
  `ai_knowledge_admin_delete` remain.
- `knowledge_sources.access_level`: nullable, default `'all'`.

## Known gaps

1. **Production verification for #63 is limited.** The migration was pushed to production
   after the dry run listed only `20261210000002`, and `supabase migration list --linked`
   shows it applied. Nobody read the policy text on production or tried a signed-in employee read there.
2. **No route-level test for `POST /api/ai/chat`.** There is no
   `tests/api/ai-chat-route.test.ts`. The unified route test mocks the knowledge
   handler. The access-level parameter passed to retrieval, the cache gate and the
   message persistence are not covered by an automated test.
3. **The service-role retrieval path is not tested for filtering.** The Fix A test only
   checks that the service role call succeeds. It does not check that
   `allowed_access_levels: ['all']` excludes admin chunks.
4. **The `associate` role is not tested separately.** It falls in the same non-admin
   branch as `employee` in both layers, but no case signs in as `associate`.
5. **Storage write policies were not retested.** The admin insert and delete policies
   are unchanged and were not exercised by these tests.
6. **The `knowledge-documents` bucket used by the `generate-embeddings` edge function**
   has no migration and no test. Whether it exists in production is unverified.
7. **No latency or query-plan measurement.** It was not required: the app path runs as
   `service_role` and is unaffected by policy predicates. It is not claimed either.
8. **The remaining AI-layer issues** (cache scope, legacy endpoint ownership, traces,
   history recheck) have no tests, because they were not fixed. See `06-results.md`.
