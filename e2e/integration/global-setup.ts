import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import type { FullConfig } from '@playwright/test';
import { E2E_ACCOUNTS, E2E_PASSWORD } from '../fixtures';
import warmUp from '../warm-up';

/** Aborts the real-stack suite unless local Supabase is reachable and seeded. */
export default async function globalSetup(config: FullConfig) {
  const { url, anonKey } = loadLocalSupabaseEnv();
  const password = process.env.E2E_SAMPLE_PASSWORD ?? 'password';

  for (const email of Object.values(E2E_ACCOUNTS)) {
    let response: globalThis.Response;
    try {
      response = await fetch(`${url}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { apikey: anonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
    } catch {
      throw new Error(`Local Supabase is not reachable at ${url}. Run \`pnpm supabase:start\`.`);
    }
    if (!response.ok) {
      throw new Error(
        `Sample account ${email} cannot sign in to local Supabase (${response.status}). Run \`pnpm e2e:seed\`.`
      );
    }
  }
  await warmUp(config);
}
