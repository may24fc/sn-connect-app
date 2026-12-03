import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';

/** Real checks for the shared API rate limiter (`20261202000006_api_rate_limits.sql`). */

const service = serviceClient();
const identifierHash = randomBytes(32).toString('hex');
const args = {
  p_scope: 'rls_test',
  p_identifier_hash: identifierHash,
  p_capacity: 2,
  p_window_seconds: 60,
};
let employee: Awaited<ReturnType<typeof signInAs>>;

beforeAll(async () => {
  employee = await signInAs('employee');
});

afterAll(async () => {
  await service.from('api_rate_limit_buckets').delete().eq('identifier_hash', identifierHash);
});

describe('consume_api_rate_limit', () => {
  it('cannot be called by anonymous or signed-in clients', async () => {
    const anon = await anonClient().rpc('consume_api_rate_limit', args);
    const signedIn = await employee.client.rpc('consume_api_rate_limit', args);

    expect(anon.error).not.toBeNull();
    expect(signedIn.error).not.toBeNull();
  });

  it('hides the bucket table from signed-in clients', async () => {
    const { data } = await employee.client.from('api_rate_limit_buckets').select('scope').limit(1);
    expect(data ?? []).toEqual([]);
  });

  it('allows the capacity, then denies with a retry hint', async () => {
    const results = [];
    for (let i = 0; i < 3; i += 1) {
      const { data, error } = await service.rpc('consume_api_rate_limit', args);
      expect(error).toBeNull();
      results.push(data?.[0]);
    }

    expect(results.map((row) => row?.allowed)).toEqual([true, true, false]);
    expect(results[2]?.retry_after_seconds).toBeGreaterThan(0);
  });
});
