import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';

/** RLS tests run against the LOCAL Supabase stack only (the loader refuses remote URLs). */
export const localEnv = loadLocalSupabaseEnv();

export const SAMPLE_ACCOUNTS = {
  employee: 'employee@example.com',
  associate: 'associate@example.com',
  admin: 'admin@example.com',
  super_admin: 'super-admin@example.com',
} as const;

export type SampleRole = keyof typeof SAMPLE_ACCOUNTS;

const clientOptions = { auth: { autoRefreshToken: false, persistSession: false } };

export function anonClient(): SupabaseClient {
  return createClient(localEnv.url, localEnv.anonKey, clientOptions);
}

/** Service-role client for arranging and restoring fixtures only; never for assertions about RLS. */
export function serviceClient(): SupabaseClient {
  return createClient(localEnv.url, localEnv.serviceRoleKey, clientOptions);
}

export async function signInAs(
  role: SampleRole
): Promise<{ client: SupabaseClient; userId: string }> {
  const client = anonClient();
  const { data, error } = await client.auth.signInWithPassword({
    email: SAMPLE_ACCOUNTS[role],
    password: process.env.E2E_SAMPLE_PASSWORD ?? 'password',
  });
  if (error || !data.user) {
    throw new Error(
      `Cannot sign in as ${role}; run \`pnpm e2e:seed\` (${error?.message ?? 'no user'})`
    );
  }
  return { client, userId: data.user.id };
}
