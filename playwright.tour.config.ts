import { defineConfig, devices } from '@playwright/test';
import { acquirePlaywrightLane } from './scripts/playwright/local-lanes';

// Counts toward the machine-wide Playwright lane cap (scripts/playwright/local-lanes.js).
acquirePlaywrightLane({ config: 'playwright.tour.config.ts' });

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3001',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    storageState: 'playwright-auth.json',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
