import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient } from './local-supabase';

/**
 * The knowledge-retrieval and answer-cache functions bypass row-level security, so only
 * the server (service role) may call them. Browser roles, signed in or not, are refused.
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
      match_threshold: -1,
      match_count: 5,
      allowed_access_levels: ['all', 'admin'],
    },
  },
  {
    name: 'match_knowledge_embeddings',
    args: { query_embedding: vector, match_threshold: -1, match_count: 5 },
  },
  {
    name: 'match_query_cache',
    args: { query_embedding: vector, similarity_threshold: -1, max_results: 5 },
  },
  { name: 'increment_cache_hit_count', args: { cache_id: randomUUID() } },
];

async function rpc(client: SupabaseClient, call: Call) {
  // The function names are checked at runtime; the generated types do not cover overloads.
  return (
    client.rpc as (name: string, args: Record<string, unknown>) => ReturnType<SupabaseClient['rpc']>
  )(call.name, call.args);
}

describe('AI retrieval and cache functions (local stack)', () => {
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

  it.each(calls.map((call) => [`${call.name}(${Object.keys(call.args).length} args)`, call]))(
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

  it.each(calls.map((call) => [`${call.name}(${Object.keys(call.args).length} args)`, call]))(
    'still serves %s to the service role',
    async (_label, call) => {
      const result = await rpc(service, call);
      expect(result.error).toBeNull();
    }
  );
});
