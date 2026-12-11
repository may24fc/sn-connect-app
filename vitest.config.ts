import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'jsdom',
    include: ['**/*.{test,spec}.{ts,tsx}'],
    // apps/www has its own `@` alias; run its tests with `pnpm test:www`.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/e2e/**',
      '**/playwright/**',
      'tests/rls/**',
      'apps/www/**',
    ],
    setupFiles: ['./tests/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'dist/', '.next/', '**/*.d.ts', '**/*.config.*', '**/coverage/**'],
    },
    testTimeout: 10000,
    hookTimeout: 10000,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './apps/web/src'),
      '@hr-portal/ui': path.resolve(__dirname, './packages/ui/src'),
      '@hr-portal/database': path.resolve(__dirname, './packages/database/src'),
      '@hr-portal/ai': path.resolve(__dirname, './packages/ai/src'),
      // Next's server-only marker throws outside a server bundle; tests run modules directly.
      'server-only': path.resolve(__dirname, './tests/stubs/server-only.ts'),
    },
  },
});
