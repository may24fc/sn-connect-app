import { type Page, expect, test } from '@playwright/test';

test.setTimeout(120_000);

async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.locator('#password').fill('password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/(dashboard|super-admin|admin)/, { timeout: 30_000 });
}

test('super admin can inspect sample customer pricing at desktop and mobile sizes', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'super-admin@example.com');
  await page.goto('/sfo/pricing-lookup');
  await expect(page.getByRole('heading', { name: 'SFO pricing lookup' })).toBeVisible();
  await expect(page.getByText('Historical invoice evidence for a local trial')).toBeVisible();
  await expect(page.getByText(/Sample coverage:/)).toBeVisible();
  await expect(
    page.getByText('Simulated fixture failure: sample results may be incomplete.')
  ).toHaveCount(0);
  await page.getByLabel('Customer name').fill('Sample Customer A');
  await page.getByRole('button', { name: 'Search customers' }).click();
  await page.getByRole('button', { name: 'Sample Customer A' }).click();
  await page.getByRole('button', { name: /SAMPLE-ITEM-01/ }).click();
  await expect(page.getByText('AUD 55.00').first()).toBeVisible();
  await expect(page.getByText('Known credit effect').first()).toBeVisible();
  await expect(page.getByText('DRAFT · excluded').first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('pricing-desktop.png'), fullPage: true });
  const priceCard = page
    .getByRole('heading', { name: /Historical billed price/ })
    .locator('xpath=../..');
  await priceCard.screenshot({ path: testInfo.outputPath('pricing-history-desktop.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText('AUD 55.00').first()).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1
  );
  expect(overflow).toBe(false);
  await page.screenshot({ path: testInfo.outputPath('pricing-mobile.png'), fullPage: true });
  await priceCard.screenshot({ path: testInfo.outputPath('pricing-history-mobile.png') });
  await page.getByRole('button', { name: /SAMPLE-ITEM-02/ }).click();
  await expect(page.getByText('This invoice has 2 separate lines for this item.')).toBeVisible();
  await expect(page.getByText('AUD 22.00').last()).toBeVisible();
  await expect(page.getByText('AUD 24.00').last()).toBeVisible();

  await page.getByRole('tab', { name: 'By item' }).click();
  await page.getByLabel('Item code or name').fill('SAMPLE-ITEM-01');
  await page.getByRole('button', { name: 'Search items' }).click();
  await page.getByRole('button', { name: 'SAMPLE-ITEM-01', exact: true }).click();
  await expect(page.getByText('Sample Customer A')).toBeVisible();
  await expect(page.getByText('Sample Customer B')).toBeVisible();

  await page.getByRole('tab', { name: 'By customer' }).click();
  await page.getByLabel('Customer name').fill('Sample Customer B');
  await page.getByRole('button', { name: 'Search customers' }).click();
  await page.getByRole('button', { name: 'Sample Customer B' }).click();
  await page.getByRole('button', { name: /SAMPLE-ITEM-01/ }).click();
  const customerBPrice = page
    .getByRole('heading', { name: /Historical billed price/ })
    .locator('xpath=../..');
  await expect(customerBPrice.getByText('USD 60.00').first()).toBeVisible();
  await expect(customerBPrice.getByText('AUD 55.00')).toHaveCount(0);

  await page.getByLabel('Customer name').fill('Unknown Customer');
  await page.getByRole('button', { name: 'Search customers' }).click();
  await expect(page.getByText('No matching sample customers.')).toBeVisible();

  await page.evaluate(() => localStorage.setItem('theme', 'dark'));
  await page.reload();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expect(page.getByText('Historical invoice evidence for a local trial')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('pricing-dark-mobile.png'), fullPage: true });

  await page.route('**/api/sfo/pricing-lookup?view=status', async (route) => {
    await route.fulfill({
      json: {
        source: {
          label: 'Sample data',
          loadedAt: '2026-11-30T00:00:00Z',
          coverageStart: '2026-09-01',
          coverageEnd: '2026-11-25',
          syncState: 'simulated-failure',
        },
      },
    });
  });
  await page.reload();
  await expect(
    page.getByText('Simulated fixture failure: sample results may be incomplete.')
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test('other signed-in roles cannot open the page or read the API', async ({ page }) => {
  const signedOutResult = await page.request.get('/api/sfo/pricing-lookup?view=contacts&q=Sample');
  expect(signedOutResult.status()).toBe(401);
  const signedOutConnect = await page.request.get('/api/sfo/xero/connect', { maxRedirects: 0 });
  expect(signedOutConnect.status()).toBe(401);
  await signIn(page, 'admin@example.com');
  await page.goto('/sfo/pricing-lookup');
  await expect(page.getByRole('heading', { name: 'SFO pricing lookup' })).toHaveCount(0);
  const result = await page.request.get('/api/sfo/pricing-lookup?view=contacts&q=Sample');
  expect(result.status()).toBe(403);
  expect((await page.request.get('/api/sfo/xero/connection')).status()).toBe(403);
  const adminConnect = await page.request.get('/api/sfo/xero/connect', { maxRedirects: 0 });
  expect(adminConnect.status()).toBe(403);
});

test('super admin can start a read-only Xero connection and check access', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  let consentUrl: URL | null = null;
  let consentCookie = '';
  let consentStatus = 0;
  // Run the real connect route but stop at its redirect so the test never contacts Xero.
  await page.route(
    (url) => url.pathname === '/api/sfo/xero/connect',
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      consentUrl = new URL(response.headers().location ?? 'about:blank');
      consentCookie = response.headers()['set-cookie'] ?? '';
      consentStatus = response.status();
      await route.fulfill({ contentType: 'text/html', body: '<p>Xero consent stub</p>' });
    }
  );

  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'super-admin@example.com');
  const status = await page.request.get('/api/sfo/xero/connection');
  expect(status.status()).toBe(200);
  const statusText = await status.text();
  expect(statusText).not.toMatch(/token|encrypted/i);
  expect(JSON.parse(statusText)).toMatchObject({ configured: true });

  await page.goto('/sfo/pricing-lookup');
  await expect(page.getByRole('heading', { name: 'Xero connection' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('xero-panel-desktop.png'), fullPage: true });
  await page.getByRole('button', { name: /^(Connect Xero|Reconnect)$/ }).click();
  await expect(page.getByText('Xero consent stub')).toBeVisible();
  expect(consentUrl).not.toBeNull();
  expect(consentStatus).toBe(303);
  expect(consentCookie).toMatch(/sfo_xero_oauth_state=.+HttpOnly/i);
  const consent = consentUrl as unknown as URL;
  expect(consent.origin + consent.pathname).toBe(
    'https://login.xero.com/identity/connect/authorize'
  );
  expect(consent.searchParams.get('redirect_uri')).toBe(
    'http://localhost:3001/api/sfo/xero/callback'
  );
  expect(consent.searchParams.get('scope')?.split(' ').sort()).toEqual([
    'accounting.contacts.read',
    'accounting.invoices.read',
    'accounting.settings.read',
    'offline_access',
  ]);
  expect(consent.searchParams.get('state')?.length).toBeGreaterThan(30);

  await page.route('**/api/sfo/xero/connection', async (route) => {
    await route.fulfill({
      json: {
        configured: true,
        connections: [
          {
            tenantId: '00000000-0000-4000-8000-000000000001',
            tenantName: 'Demo Company (AU)',
            tenantType: 'ORGANISATION',
            connectedAt: '2026-12-02T06:00:00Z',
            refreshedAt: null,
            reconnectRequired: false,
          },
        ],
      },
    });
  });
  await page.route('**/api/sfo/xero/verify', async (route) => {
    await route.fulfill({
      json: {
        verification: {
          organisation: { name: 'Demo Company (AU)', countryCode: 'AU', baseCurrency: 'AUD' },
          contacts: { readable: true, total: 42 },
          salesInvoices: { readable: true, total: 120 },
          items: { readable: true, total: null },
        },
      },
    });
  });
  await page.goto('/sfo/pricing-lookup?xero=connected');
  await expect(
    page.getByText('Xero connected. Use Check access to confirm read-only access.')
  ).toBeVisible();
  await page.getByRole('button', { name: 'Check access' }).click();
  await expect(page.getByText('Demo Company (AU) · AU · AUD')).toBeVisible();
  await expect(page.getByText('Readable · 42 records')).toBeVisible();
  await expect(page.getByText('Readable · 120 records')).toBeVisible();
  const panel = page.getByRole('heading', { name: 'Xero connection' }).locator('xpath=../../..');
  await panel.screenshot({ path: testInfo.outputPath('xero-panel-connected-desktop.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1
  );
  expect(overflow).toBe(false);
  await panel.screenshot({ path: testInfo.outputPath('xero-panel-connected-mobile.png') });
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByRole('dialog', { name: 'Disconnect Xero?' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(page).toHaveURL(/\/sfo\/pricing-lookup$/);
  await expect(
    page.getByText('Xero connected. Use Check access to confirm read-only access.')
  ).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('actual local fixture failure reaches the super-admin page', async ({ page }, testInfo) => {
  test.skip(
    process.env.E2E_SFO_REAL_FAILURE !== 'true',
    'Run after applying the explicit local failure fixture'
  );
  await signIn(page, 'super-admin@example.com');
  await page.goto('/sfo/pricing-lookup');
  await expect(
    page.getByText('Simulated fixture failure: sample results may be incomplete.')
  ).toBeVisible();
  await expect(page.getByText(/Sample coverage:/)).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('pricing-real-fixture-failure.png'),
    fullPage: true,
  });
});

test('live Xero Demo Company import feeds the lookup, then sample data is restored', async ({
  page,
}, testInfo) => {
  test.skip(
    process.env.E2E_SFO_XERO_LIVE !== 'true',
    'Needs a locally connected Xero Demo Company; reads real Xero data'
  );
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    // The shell's intermittent hydration warning predates this feature (see the task tracker).
    if (message.type() === 'error' && !message.text().includes('hydrated')) {
      errors.push(message.text());
    }
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'super-admin@example.com');
  await page.goto('/sfo/pricing-lookup');
  await expect(page.getByText('Demo Company (AU)').first()).toBeVisible();

  await page.getByLabel('Import invoices from').fill('2025-01-01');
  await page.getByRole('button', { name: /^(Import from Xero|Import changes)$/ }).click();
  await expect(
    page.getByText(/^(Imported|Updated) \d+ contacts, \d+ items, and \d+ sales invoices/)
  ).toBeVisible({
    timeout: 240_000,
  });
  const lookupSwitch = page.getByRole('switch', {
    name: "Use this organisation's invoices in the pricing lookup",
  });
  if ((await lookupSwitch.getAttribute('aria-checked')) !== 'true') await lookupSwitch.click();
  await expect(page.getByText('Historical invoice evidence from Demo Company (AU)')).toBeVisible();

  let chosen: { contact: { id: string; name: string }; item: { code: string } } | null = null;
  for (const letter of ['a', 'e', 'o', 'i']) {
    const found = await page.request.get(`/api/sfo/pricing-lookup?view=contacts&q=${letter}`);
    for (const contact of ((await found.json()) as { contacts: { id: string; name: string }[] })
      .contacts) {
      const items = await page.request.get(
        `/api/sfo/pricing-lookup?view=items&contactId=${contact.id}`
      );
      const [item] = ((await items.json()) as { items: { code: string }[] }).items;
      if (item) {
        chosen = { contact, item };
        break;
      }
    }
    if (chosen) break;
  }
  expect(chosen, 'a Demo Company customer with an approved or paid item line').not.toBeNull();
  if (!chosen) return;
  await page.getByLabel('Customer name').fill(chosen.contact.name);
  await page.getByRole('button', { name: 'Search customers' }).click();
  await page.getByRole('button', { name: chosen.contact.name, exact: true }).click();
  await page
    .getByRole('button', {
      name: new RegExp(chosen.item.code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    })
    .first()
    .click();
  await expect(page.getByRole('heading', { name: /Historical billed price/ })).toBeVisible();
  await expect(page.getByText('Loading invoice history…')).toHaveCount(0, { timeout: 30_000 });
  await expect(
    page
      .getByRole('heading', { name: /Historical billed price/ })
      .locator('xpath=../..')
      .getByText(/AUD \d/)
      .first()
  ).toBeVisible();
  await page
    .getByRole('heading', { name: /Historical billed price/ })
    .locator('xpath=../..')
    .screenshot({ path: testInfo.outputPath('xero-live-price-card.png') });
  await page.screenshot({
    path: testInfo.outputPath('xero-live-lookup-desktop.png'),
    fullPage: true,
  });

  await lookupSwitch.click();
  await expect(page.getByText('Historical invoice evidence for a local trial')).toBeVisible();
  expect(errors).toEqual([]);
});
