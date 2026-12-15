import { defineConfig, devices } from '@playwright/test';
import type { E2EOptions } from './e2e/fixtures';
import { loadLocalSupabaseEnv } from './scripts/e2e/local-supabase-env.mjs';
import {
  acquirePlaywrightLane,
  assertServerPortFree,
  playwrightPorts,
} from './scripts/playwright/local-lanes';

/**
 * Real-stack suite: Control Hub with real Supabase Auth against the LOCAL Supabase stack.
 * No `page.route` stubs are allowed in `e2e/integration/`; requests reach API handlers,
 * Zod validation, and RLS. Global setup aborts unless Supabase points at localhost and
 * the sample accounts (`pnpm e2e:seed`) can sign in.
 *
 * The web server is pinned to the local Supabase stack by its launcher,
 * scripts/e2e/start-integration-web.mjs. The specs' own clients resolve Supabase through
 * scripts/e2e/local-supabase-env.mjs (loopback only), but `next dev` would otherwise load its own
 * env files, and apps/web/.env.development.local outranks .env.local. The launcher validates the
 * same settings, refuses a non-loopback URL, and starts Next with them as process env, which Next
 * never overrides from a file. It runs however Playwright starts the server (CLI, IDE), and the
 * keys never enter this config, so reporters cannot serialize them. The server is never reused
 * (an existing one could be pointed anywhere, and nothing may expose its config to be probed).
 *
 * Locally the port defaults to this worktree's integration port (CI keeps 3003) and the run
 * waits for a machine-wide lane: see scripts/playwright/local-lanes.js.
 */
const webPort = Number(process.env.PLAYWRIGHT_INTEGRATION_PORT ?? playwrightPorts().integration);
const baseURL = `http://localhost:${webPort}`;
const isCI = !!process.env.CI;
// Early abort for a doomed run, before it queues for a lane. Not the guarantee (the launcher is):
// it only covers runs started as `playwright test`, and is skipped for `--list`, which loads this
// config without a local stack. Values are discarded; nothing here reaches the config object.
if (process.argv.includes('test') && !process.argv.includes('--list')) loadLocalSupabaseEnv();
acquirePlaywrightLane({ config: 'playwright.integration.config.ts', port: webPort });
assertServerPortFree({
  port: webPort,
  envVar: 'PLAYWRIGHT_INTEGRATION_PORT',
  allowReuse: false,
});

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
    command: 'node scripts/e2e/start-integration-web.mjs',
    url: `${baseURL}/login`,
    // Never reuse: only a server started by the launcher is guaranteed to carry the pinned env.
    reuseExistingServer: false,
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
