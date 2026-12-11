import path from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * Live RAG eval only: `pnpm eval:rag:live` (spends OpenAI credit; never in CI). The CI-mode eval
 * (`tests/eval/unified-rag/run.test.ts`) runs in the normal `pnpm test`.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/eval/**/*.eval.ts'],
    fileParallelism: false,
    testTimeout: 900_000,
    hookTimeout: 60_000,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './apps/web/src'),
      '@hr-portal/ai': path.resolve(__dirname, './packages/ai/src'),
      'server-only': path.resolve(__dirname, './tests/stubs/server-only.ts'),
    },
  },
});
