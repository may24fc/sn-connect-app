import { defineConfig } from 'vitest/config';

/** RLS tests against the local Supabase stack: `pnpm test:rls` (requires `pnpm e2e:seed`). */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/rls/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
