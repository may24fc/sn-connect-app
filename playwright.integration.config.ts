import { defineConfig, devices } from '@playwright/test';
import type { E2EOptions } from './e2e/fixtures';
import {
  acquirePlaywrightLane,
  assertServerPortFree,
  playwrightPorts,
  reuseExistingServer,
} from './scripts/playwright/local-lanes';

/**
 * Real-stack suite: Control Hub with real Supabase Auth against the LOCAL Supabase stack.
 * No `page.route` stubs are allowed in `e2e/integration/`; requests reach API handlers,
 * Zod validation, and RLS. Global setup aborts unless Supabase points at localhost and
 * the sample accounts (`pnpm e2e:seed`) can sign in.
 *
 * Locally the port defaults to this worktree's integration port (CI keeps 3003) and the run
 * waits for a machine-wide lane: see scripts/playwright/local-lanes.js.
 */
const webPort = Number(process.env.PLAYWRIGHT_INTEGRATION_PORT ?? playwrightPorts().integration);
const baseURL = `http://localhost:${webPort}`;
const isCI = !!process.env.CI;
acquirePlaywrightLane({ config: 'playwright.integration.config.ts', port: webPort });
assertServerPortFree({ port: webPort, envVar: 'PLAYWRIGHT_INTEGRATION_PORT' });

export default defineConfig<E2EOptions>({
  testDir: './e2e/integration',
  globalSetup: './e2e/integration/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  reporter: isCI
    ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report-integration' }]]
    : [['html', { open: 'never', outputFolder: 'playwright-report-integration' }]],
  outputDir: 'test-results/integration',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    validationLayer: 'real-stack',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: 'node scripts/playwright/start-playwright-web.js',
    url: `${baseURL}/login`,
    // CI: false, as before. Locally: only with PLAYWRIGHT_REUSE_SERVER=1.
    reuseExistingServer: reuseExistingServer(),
    timeout: 180_000,
    env: {
      PLAYWRIGHT_WEB_PORT: String(webPort),
      PLAYWRIGHT_MOCK_AUTH: 'false',
      NEXT_DIST_DIR: '.next-playwright-integration',
      // Lets specs seed overdue 5% Reflection commitments from past months.
      FIVE_PERCENT_COMMITMENT_TRACKING_START_MONTH: '2000-01',
    },
  },
});
