import AxeBuilder from '@axe-core/playwright';
import { type Page, type Response, test as base, expect } from '@playwright/test';

/**
 * Shared Playwright fixtures for every SN Connect spec.
 *
 * - `validationLayer` records whether the spec ran against mocked APIs (`ui-mocked`,
 *   client-only mock auth) or the real Next.js + local Supabase stack (`real-stack`).
 *   Each Playwright config sets it; the value is attached to every test result.
 * - `loginAs(role)` signs in through the real login form. The same sample accounts
 *   exist in mock auth and in local Supabase (`pnpm e2e:seed`).
 * - An automatic page guard fails the test on uncaught page errors, console errors,
 *   failed requests, and same-origin 5xx responses. In `real-stack` mode, a 401 from
 *   `/api/` also fails because it means the session is broken. Opt out per spec with
 *   `test.use({ allowedConsoleErrors: [...], allowedResponses: [...] })`.
 * - `expectNoA11yViolations(page)` fails on serious or critical axe violations.
 */

export type E2ERole = 'employee' | 'associate' | 'admin' | 'super_admin';
export type ValidationLayer = 'ui-mocked' | 'real-stack';

export const E2E_ACCOUNTS: Record<E2ERole, string> = {
  employee: 'employee@example.com',
  associate: 'associate@example.com',
  admin: 'admin@example.com',
  super_admin: 'super-admin@example.com',
};

const E2E_PASSWORD = process.env.E2E_SAMPLE_PASSWORD ?? 'password';

interface Fixtures {
  loginAs: (role: E2ERole) => Promise<void>;
  /** Saves a full-page screenshot to the test output and attaches it to the report. */
  capture: (name: string) => Promise<void>;
  /** `/api/` calls that reached the dev server unauthenticated in `ui-mocked` mode. */
  unmockedApiCalls: Array<string>;
  pageGuard: undefined;
}

/** Options each Playwright config sets with `defineConfig<E2EOptions>`. */
export interface E2EOptions {
  validationLayer: ValidationLayer;
  allowedConsoleErrors: Array<RegExp>;
  /** Matched against `"<status> <METHOD> <pathname>"`, for example /^404 GET \/api\/x/. */
  allowedResponses: Array<RegExp>;
}

const IGNORED_CONSOLE_PATTERNS = [
  // Network failures are reported with status and path by the response listener instead.
  /^Failed to load resource/,
  /Download the React DevTools/,
];

function isSameOrigin(response: Response, page: Page): boolean {
  try {
    return new URL(response.url()).origin === new URL(page.url()).origin;
  } catch {
    return false;
  }
}

export const test = base.extend<Fixtures & E2EOptions>({
  validationLayer: ['ui-mocked', { option: true }],
  allowedConsoleErrors: [[], { option: true }],
  allowedResponses: [[], { option: true }],

  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures require an object pattern.
  unmockedApiCalls: async ({}, use) => {
    await use([]);
  },

  pageGuard: [
    async (
      { page, validationLayer, allowedConsoleErrors, allowedResponses, unmockedApiCalls },
      use,
      testInfo
    ) => {
      testInfo.annotations.push({ type: 'validation-layer', description: validationLayer });
      const problems: Array<string> = [];

      page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
      page.on('console', (message) => {
        if (message.type() !== 'error') return;
        const text = message.text();
        if (IGNORED_CONSOLE_PATTERNS.some((pattern) => pattern.test(text))) return;
        if (allowedConsoleErrors.some((pattern) => pattern.test(text))) return;
        // Mock auth has no server session, so app code logs auth failures for unstubbed APIs.
        // Record them as evidence of unmocked calls; the real-stack layer fails on them instead.
        if (validationLayer === 'ui-mocked' && /Unauthori[sz]ed|Forbidden|\b40[13]\b/.test(text)) {
          unmockedApiCalls.push(`console: ${text.slice(0, 120)}`);
          return;
        }
        problems.push(`console.error: ${text.slice(0, 300)}`);
      });
      page.on('requestfailed', (request) => {
        const failure = request.failure()?.errorText ?? 'unknown';
        // Navigations and superseded fetches are aborted routinely by the browser, and a host
        // network change (Wi-Fi/VPN switch) aborts every in-flight request without an app fault.
        if (/ERR_ABORTED|NS_BINDING_ABORTED|cancelled|ERR_NETWORK_CHANGED/i.test(failure)) return;
        problems.push(`requestfailed: ${request.method()} ${request.url()} (${failure})`);
      });
      page.on('response', (response) => {
        if (!isSameOrigin(response, page)) return;
        const status = response.status();
        const { pathname } = new URL(response.url());
        const signature = `${status} ${response.request().method()} ${pathname}`;
        if (allowedResponses.some((pattern) => pattern.test(signature))) return;
        const isApi = pathname.startsWith('/api/');

        if (validationLayer === 'ui-mocked' && isApi && (status === 401 || status === 403)) {
          unmockedApiCalls.push(signature);
          return;
        }
        if (status >= 500 || (validationLayer === 'real-stack' && isApi && status === 401)) {
          problems.push(`response: ${signature}`);
        }
      });

      await use(undefined);

      if (unmockedApiCalls.length > 0) {
        testInfo.annotations.push({
          type: 'unmocked-api',
          description: [...new Set(unmockedApiCalls)].join(', '),
        });
      }
      expect(problems, 'Page reported errors (see the page guard in e2e/fixtures)').toEqual([]);
    },
    { auto: true },
  ],

  loginAs: async ({ page }, use) => {
    await use(async (role) => {
      await page.goto('/login', { waitUntil: 'domcontentloaded' });
      // Let `next dev` finish loading the login chunks so the form is hydrated.
      await page.waitForLoadState('networkidle');
      const email = page.getByLabel('Email Address');
      // Submit, then wait for the redirect. Resubmit only if the form is still showing
      // (an ignored pre-hydration click); otherwise the next route is still compiling.
      await expect(async () => {
        if (!new URL(page.url()).pathname.startsWith('/login')) return;
        if (await email.isVisible()) {
          await email.fill(E2E_ACCOUNTS[role]);
          await page.locator('#password').fill(E2E_PASSWORD);
          await page.getByRole('button', { name: 'Sign in' }).click();
        }
        await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30_000 });
      }).toPass({ timeout: 100_000 });
    });
  },

  capture: async ({ page }, use, testInfo) => {
    await use(async (name) => {
      const path = testInfo.outputPath(`${name}.png`);
      await page.screenshot({ path, fullPage: true });
      await testInfo.attach(name, { path, contentType: 'image/png' });
    });
  },
});

export { expect };

interface A11yOptions {
  /** CSS selector to scope the scan; defaults to the whole page. */
  include?: string;
  exclude?: Array<string>;
  /** Rule IDs to skip. Record the reason next to the call. */
  disableRules?: Array<string>;
}

export async function expectNoA11yViolations(page: Page, options: A11yOptions = {}) {
  // @axe-core/playwright types bind to the hoisted playwright-core, which can differ from
  // the @playwright/test copy; the runtime Page object is compatible.
  const axePage = page as unknown as ConstructorParameters<typeof AxeBuilder>[0]['page'];
  let builder = new AxeBuilder({ page: axePage }).withTags([
    'wcag2a',
    'wcag2aa',
    'wcag21a',
    'wcag21aa',
  ]);
  if (options.include) builder = builder.include(options.include);
  for (const selector of options.exclude ?? []) builder = builder.exclude(selector);
  if (options.disableRules?.length) builder = builder.disableRules(options.disableRules);

  const { violations } = await builder.analyze();
  const blocking = violations
    .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.length} node(s)`);
  expect(blocking, 'Serious or critical accessibility violations').toEqual([]);
}
