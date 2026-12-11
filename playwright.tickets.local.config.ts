import { defineConfig, devices } from '@playwright/test';
import { acquirePlaywrightLane } from './scripts/playwright/local-lanes';

const baseURL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3001';

// Counts toward the machine-wide Playwright lane cap (scripts/playwright/local-lanes.js).
acquirePlaywrightLane({ config: 'playwright.tickets.local.config.ts' });

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  reporter: 'html',
  use: {
    baseURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
