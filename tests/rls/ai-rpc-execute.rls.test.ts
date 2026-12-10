import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient } from './local-supabase';

/**
 * The knowledge-retrieval and knowledge-version functions bypass row-level security, so only the
 * server (service role) may call them. Browser roles, signed in or not, are refused.
 *
 * The answer-cache functions (`match_query_cache`, `increment_cache_hit_count`) were dropped once no
 * app code called them; they must not exist for any role. The `query_cache` table they served was
 * dropped afterwards and must not exist either.
 */

const service = serviceClient();
const email = `rls-ai-rpc-${randomUUID()}@example.com`;
const password = randomUUID();
let userId = '';

const vector = `[${Array.from({ length: 1536 }, () => '0.01').join(',')}]`;

type Call = { name: string; args: Record<string, unknown> };
const calls: Array<Call> = [
  {
    name: 'match_knowledge_embeddings',
    args: {
      query_embedding: vector,
      match_threshold: 0.25,
      match_count: 8,
      allowed_access_levels: ['all'],
    },
  },
];

/** Dropped by `20261210000003_drop_ai_answer_cache_functions.sql`. */
const removedCalls: Array<Call> = [
  {
    name: 'match_query_cache',
    args: { query_embedding: vector, similarity_threshold: 0.95, max_results: 1 },
  },
  { name: 'increment_cache_hit_count', args: { cache_id: randomUUID() } },
];

/** Not used by the app; only the refusal to browser roles is checked. */
const unusedCalls: Array<Call> = [
  { name: 'get_knowledge_source_versions', args: { p_source_id: randomUUID() } },
  {
    name: 'restore_knowledge_source_version',
    args: { p_source_id: randomUUID(), p_version_number: 1 },
  },
];

async function rpc(client: SupabaseClient, call: Call) {
  // The function names are checked at runtime; the generated types do not cover overloads.
  return (
    client.rpc as (name: string, args: Record<string, unknown>) => ReturnType<SupabaseClient['rpc']>
  )(call.name, call.args);
}

describe('AI retrieval and knowledge-version functions (local stack)', () => {
  beforeAll(async () => {
    const { data, error } = await service.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (error || !data.user) throw error ?? new Error('createUser returned no user');
    userId = data.user.id;
  });

  afterAll(async () => {
    if (userId) await service.auth.admin.deleteUser(userId);
  });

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

  it.each(calls.map((call) => [call.name, call]))(
    'still serves %s to the service role',
    async (_label, call) => {
      const result = await rpc(service, call);
      expect(result.error).toBeNull();
    }
  );

  // PostgREST answers PGRST202 once its schema cache has reloaded; before that the database itself
  // answers 42883 (undefined function). Either way the function is gone, not merely refused.
  it.each(removedCalls.map((call) => [call.name, call]))(
    '%s no longer exists for anon, signed-in and service-role callers',
    async (_label, call) => {
      const gone = /^(PGRST202|42883)$/;

      const signedOut = await rpc(anonClient(), call);
      expect(signedOut.error?.code).toMatch(gone);

      const client = anonClient();
      const signedIn = await client.auth.signInWithPassword({ email, password });
      expect(signedIn.error).toBeNull();
      const result = await rpc(client, call);
      expect(result.error?.code).toMatch(gone);

      const server = await rpc(service, call);
      expect(server.error?.code).toMatch(gone);
    }
  );

  // Dropped by `20261211000001_drop_query_cache_table.sql`. The service role bypasses RLS, so if the
  // table existed it would read it; PGRST205 (not in the schema cache) or 42P01 (undefined table)
  // means it is gone.
  it('the query_cache table no longer exists, even for the service role', async () => {
    const { error } = await service.from('query_cache').select('id').limit(1);
    expect(error?.code).toMatch(/^(PGRST205|42P01)$/);
  });
});
