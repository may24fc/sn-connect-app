import { defineConfig, devices } from '@playwright/test';
import type { E2EOptions } from './e2e/fixtures';

/**
 * UI suite: Control Hub with client-only mock auth (`NEXT_PUBLIC_ENABLE_MOCK_AUTH=true`).
 * The server never sees a session, so `/api/` calls must be stubbed with `page.route`.
 * Passing specs prove UI behavior only; use `playwright.integration.config.ts` for the
 * real Next.js + local Supabase stack.
 */
const webPort = Number(process.env.PLAYWRIGHT_WEB_PORT ?? '3002');
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? `http://localhost:${webPort}`;
const isCI = !!process.env.CI;

export default defineConfig<E2EOptions>({
  testDir: './e2e',
  testIgnore: ['integration/**', 'ui-consistency-agent/**'],
  fullyParallel: false,
  workers: 1,
  // `next dev` compiles each route on first visit; cold compiles can exceed 30s, especially in CI.
  timeout: 120_000,
  expect: { timeout: 15_000 },
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  reporter: isCI ? [['list'], ['html', { open: 'never' }]] : [['html', { open: 'never' }]],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    validationLayer: 'ui-mocked',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: 'node scripts/playwright/start-playwright-web.js',
    url: baseURL,
    reuseExistingServer: !isCI,
    timeout: 180_000,
  },
});
