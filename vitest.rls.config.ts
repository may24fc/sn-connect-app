import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/** RLS tests against the local Supabase stack: `pnpm test:rls` (requires `pnpm e2e:seed`). */
export default defineConfig({
  resolve: {
    // Lets rls tests import real route handlers (they use the app's `@/` alias).
    alias: [
      { find: /^@\//, replacement: fileURLToPath(new URL('./apps/web/src/', import.meta.url)) },
      {
        find: /^server-only$/,
        replacement: fileURLToPath(new URL('./tests/stubs/server-only.ts', import.meta.url)),
      },
      {
        find: /^next\/server$/,
        replacement: fileURLToPath(
          new URL('./apps/web/node_modules/next/server.js', import.meta.url)
        ),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/rls/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
