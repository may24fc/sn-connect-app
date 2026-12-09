import { type FullConfig, chromium } from '@playwright/test';
import { E2E_ACCOUNTS, E2E_PASSWORD } from './fixtures';

/**
 * Real-auth warm-up: sign in once through the login form before any spec runs.
 *
 * `next dev` compiles each route on its first request. The login form, the auth
 * redirect and the signed-in shell compiling cold cost about 8 minutes of login
 * timeouts across three runs on 2026-12-09 (docs/agents/retros.md). Paying that
 * once here, with a long timeout, keeps the first spec's `loginAs` within its
 * normal budget. Warm-up failures are logged, not thrown: specs still report
 * the real error.
 */
export default async function warmUp(config: FullConfig): Promise<void> {
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL) return;
  const started = Date.now();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ baseURL });
    await page.goto('/login', { waitUntil: 'networkidle', timeout: 180_000 });
    await page.getByLabel('Email Address').fill(E2E_ACCOUNTS.super_admin);
    await page.locator('#password').fill(E2E_PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 180_000 });
    await page.waitForLoadState('networkidle', { timeout: 180_000 });
    console.info(
      `[warm-up] signed-in shell compiled in ${Math.round((Date.now() - started) / 1000)}s`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
    console.warn(`[warm-up] skipped: ${message}`);
  } finally {
    await browser.close();
  }
}
