import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * Regression: the page guard options take arrays of any length through `test.use`.
 *
 * Playwright reads an array whose second element is an object as a `[value, { option }]`
 * fixture tuple, and a RegExp is an object. Before the fixture wrapped them, a spec that
 * set `allowedResponses` or `allowedConsoleErrors` to 2+ patterns got a bare RegExp as
 * the option value, so the guard crashed with "allowedX.some is not a function".
 *
 * Everything is served from a fake origin through `page.route`, so no app route is needed.
 * Layer: ui-mocked.
 */

const ORIGIN = 'http://guard.test';

async function openGuardPage(page: Page) {
  await page.route(`${ORIGIN}/**`, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<html></html>' });
    const status = Number(pathname.slice(1));
    return route.fulfill({ status, contentType: 'text/plain', body: String(status) });
  });
  await page.goto(`${ORIGIN}/`);
}

async function respondWith(page: Page, status: number) {
  const response = page.waitForResponse((r) => r.url() === `${ORIGIN}/${status}`);
  await page.evaluate((path) => fetch(path), `/${status}`);
  expect((await response).status()).toBe(status);
}

async function logConsoleError(page: Page, text: string) {
  const logged = page.waitForEvent('console', (m) => m.type() === 'error' && m.text() === text);
  await page.evaluate((message) => console.error(message), text);
  await logged;
}

test.describe('empty option arrays', () => {
  test.use({ allowedConsoleErrors: [], allowedResponses: [] });

  test('page guard stays active with no allowances', async ({ page }) => {
    await openGuardPage(page);
    await respondWith(page, 404);
    await expect(page.locator('html')).toBeAttached();
  });

  test('an unallowed 5xx still fails the guard', async ({ page }) => {
    test.fail();
    await openGuardPage(page);
    await respondWith(page, 502);
  });
});

test.describe('single-element option arrays', () => {
  test.use({ allowedConsoleErrors: [/^one-only$/], allowedResponses: [/^502 GET \/502$/] });

  test('allows the single listed console error and response', async ({ page }) => {
    await openGuardPage(page);
    await logConsoleError(page, 'one-only');
    await respondWith(page, 502);
  });
});

test.describe('two-element option arrays', () => {
  test.use({
    allowedConsoleErrors: [/^first-error$/, /^second-error$/],
    allowedResponses: [/^502 GET \/502$/, /^503 GET \/503$/],
  });

  test('allows every listed console error and response', async ({ page }) => {
    await openGuardPage(page);
    await logConsoleError(page, 'first-error');
    await logConsoleError(page, 'second-error');
    await respondWith(page, 502);
    await respondWith(page, 503);
  });

  test('an unlisted console error still fails the guard', async ({ page }) => {
    test.fail();
    await openGuardPage(page);
    await logConsoleError(page, 'unlisted-error');
  });

  test('an unlisted 5xx still fails the guard', async ({ page }) => {
    test.fail();
    await openGuardPage(page);
    await respondWith(page, 500);
  });
});

test.describe('three-element option arrays', () => {
  test.use({
    allowedConsoleErrors: [/^a-error$/, /^b-error$/, /^c-error$/],
    allowedResponses: [/^500 GET \/500$/, /^502 GET \/502$/, /^503 GET \/503$/],
  });

  test('allows every listed console error and response', async ({ page }) => {
    await openGuardPage(page);
    for (const text of ['a-error', 'b-error', 'c-error']) await logConsoleError(page, text);
    for (const status of [500, 502, 503]) await respondWith(page, status);
  });
});
