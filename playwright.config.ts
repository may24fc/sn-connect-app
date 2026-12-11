import { defineConfig, devices } from '@playwright/test';
import type { E2EOptions } from './e2e/fixtures';
import {
  acquirePlaywrightLane,
  assertServerPortFree,
  playwrightPorts,
  reuseExistingServer,
} from './scripts/playwright/local-lanes';

/**
 * UI suite: Control Hub with client-only mock auth (`NEXT_PUBLIC_ENABLE_MOCK_AUTH=true`).
 * The server never sees a session, so `/api/` calls must be stubbed with `page.route`.
 * Passing specs prove UI behavior only; use `playwright.integration.config.ts` for the
 * real Next.js + local Supabase stack.
 *
 * Specs listed in `e2e/spec-map.json` `realAuthSpecs` open routes whose server-side gate
 * needs a real session; run them with `PLAYWRIGHT_MOCK_AUTH=false`. That mode starts a
 * separate server (the worktree's real-auth port, dist dir `.next-playwright-real`) so it
 * never reuses a mock-auth server.
 *
 * Locally, each worktree defaults to its own ports (CI keeps 3002/3004), and at most
 * PLAYWRIGHT_MAX_LANES runs (default 1) execute at once across worktrees: see
 * scripts/playwright/local-lanes.js. The lane is taken here, at config load, because the
 * runner starts the webServer before globalSetup.
 */
const mockAuth = process.env.PLAYWRIGHT_MOCK_AUTH !== 'false';
const ports = playwrightPorts();
const webPort = Number(process.env.PLAYWRIGHT_WEB_PORT ?? (mockAuth ? ports.mock : ports.real));
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? `http://localhost:${webPort}`;
const isCI = !!process.env.CI;
acquirePlaywrightLane({ config: 'playwright.config.ts', port: webPort });
// A PLAYWRIGHT_BASE_URL server is someone else's by design; otherwise never reuse a stranger's server.
const externalServer = !!process.env.PLAYWRIGHT_BASE_URL;
if (!externalServer) assertServerPortFree({ port: webPort, envVar: 'PLAYWRIGHT_WEB_PORT' });

export default defineConfig<E2EOptions>({
  // Real-auth runs sign in once first so cold `next dev` compiles do not time out specs.
  globalSetup: mockAuth ? undefined : './e2e/warm-up.ts',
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
    // CI: false, as before. Locally: only with PLAYWRIGHT_REUSE_SERVER=1 (or an external base URL).
    reuseExistingServer: externalServer ? !isCI : reuseExistingServer(),
    timeout: 180_000,
    env: { PLAYWRIGHT_WEB_PORT: String(webPort) },
  },
});
