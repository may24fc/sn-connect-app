import { type Page, expect, test } from '@playwright/test';

const PLATFORMS = [
  { id: '00000000-0000-4000-8000-000000000001', name: 'Meta Ads', code: 'meta' },
  { id: '00000000-0000-4000-8000-000000000002', name: 'Google Ads', code: 'google' },
  { id: '00000000-0000-4000-8000-000000000003', name: 'Email Marketing', code: 'email' },
  { id: '00000000-0000-4000-8000-000000000004', name: 'SEO', code: 'seo' },
  { id: '00000000-0000-4000-8000-000000000005', name: 'LinkedIn Ads', code: 'linkedin' },
  { id: '00000000-0000-4000-8000-000000000006', name: 'TikTok Ads', code: 'tiktok' },
];

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function adSpendResponse(
  year: number,
  noSubmitCodes: ReadonlyArray<string> = [],
  noImportCodes: ReadonlyArray<string> = noSubmitCodes
) {
  return {
    data: {
      platforms: PLATFORMS.map((platform) => ({
        ...platform,
        canSubmit: !noSubmitCodes.includes(platform.code),
        canImport: !noImportCodes.includes(platform.code),
      })),
      entries: [
        {
          id: 'entry-tiktok-1',
          platformId: PLATFORMS[5].id,
          platformName: 'TikTok Ads',
          entryDate: `${year}-11-04`,
          transactionId: 'TT-0001',
          paymentMethod: 'American Express 1005',
          amount: 250,
          invoiceReference: 'https://example.com/tiktok-invoice.pdf',
          invoiceFileName: 'tiktok-nov.pdf',
          currency: 'AUD',
          notes: null,
          createdAt: `${year}-11-04T00:00:00.000Z`,
        },
      ],
      overview: {
        totalByPlatform: [
          ...PLATFORMS.map((platform) => ({
            platform: platform.name,
            total: platform.code === 'tiktok' ? '$250.00' : '$0.00',
          })),
          { platform: 'Total', total: '$250.00', isTotal: true },
        ],
        monthly: MONTHS.map((month) => ({
          month,
          meta: '$0.00',
          google: '$0.00',
          email: '$0.00',
          seo: '$0.00',
          linkedin: '$0.00',
          tiktok: month === 'November' ? '$250.00' : '$0.00',
          total: month === 'November' ? '$250.00' : '$0.00',
        })),
      },
      period: { value: String(year), label: String(year), year, isAllTime: false },
    },
  };
}

async function loginAsSuperAdmin(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Email Address').fill('super-admin@example.com');
  await page.locator('#password').fill('password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForFunction(() => window.location.pathname !== '/login', { timeout: 15000 });
}

test('Ad Spend manual entry has LinkedIn and TikTok tabs matching Meta and Google @smoke', async ({
  page,
}, testInfo) => {
  const year = new Date().getFullYear();
  const consoleErrors: Array<string> = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  let postedBody: Record<string, unknown> | null = null;
  await page.route(/\/api\/marketing\/ad-spend\?period=.*$/, (route) =>
    route.fulfill({ status: 200, json: adSpendResponse(year) })
  );
  await page.route(/\/api\/marketing\/ad-spend$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    postedBody = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ status: 201, json: { data: { id: 'entry-linkedin-1', ok: true } } });
  });

  await loginAsSuperAdmin(page);
  await page.goto('/admin/marketing/ad-spend', { waitUntil: 'domcontentloaded' });

  const monthlyTable = page.locator('table').filter({ hasText: 'Total per month' });
  await page.getByRole('tab', { name: 'Spend Overview' }).click();
  await expect(monthlyTable.getByRole('columnheader', { name: 'LinkedIn Ads' })).toBeVisible();
  await expect(monthlyTable.getByRole('columnheader', { name: 'TikTok Ads' })).toBeVisible();
  await expect(monthlyTable.getByRole('row', { name: /November/ })).toContainText('$250.00');

  await page.getByRole('tab', { name: 'Manual Entry Details' }).click();
  for (const label of ['Meta Ads', 'Google Ads', 'LinkedIn Ads', 'TikTok Ads']) {
    await expect(page.getByRole('tab', { name: label, exact: true })).toBeVisible();
  }

  await page.getByRole('tab', { name: 'TikTok Ads', exact: true }).click();
  await expect(page.getByText('TikTok Ads entries')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'TT-0001' })).toBeVisible();

  await page.getByRole('tab', { name: 'LinkedIn Ads', exact: true }).click();
  await expect(page.getByText('LinkedIn Ads entries')).toBeVisible();
  await expect(page.getByText('Quick add LinkedIn Ads entry')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('ad-spend-linkedin-tab.png'), fullPage: true });

  await page.locator('#ad-spend-linkedin-date').fill(`${year}-11-10`);
  await page.locator('#ad-spend-linkedin-transaction-id').fill('LI-0001');
  await page.locator('#ad-spend-linkedin-payment-method').fill('American Express 1005');
  await page.locator('#ad-spend-linkedin-amount').fill('120.50');
  await page.locator('#ad-spend-linkedin-invoice-link').fill('https://example.com/li.pdf');
  await page.locator('#ad-spend-linkedin-invoice-file-name').fill('li-nov.pdf');
  await page.getByRole('button', { name: 'Add entry' }).click();

  await expect.poll(() => postedBody?.platformId).toBe(PLATFORMS[4].id);
  expect(postedBody).toMatchObject({ transactionId: 'LI-0001', amount: 120.5 });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('tab', { name: 'TikTok Ads', exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByRole('tab', { name: 'TikTok Ads', exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('ad-spend-mobile.png'), fullPage: true });

  expect(consoleErrors.filter((text) => !/401|Failed to load resource/.test(text))).toEqual([]);
});

test('Ad Spend shows an access notice instead of the quick-add form for a platform without submit access @smoke', async ({
  page,
}, testInfo) => {
  const year = new Date().getFullYear();
  const consoleErrors: Array<string> = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  let postCount = 0;
  await page.route(/\/api\/marketing\/ad-spend\?period=.*$/, (route) =>
    route.fulfill({ status: 200, json: adSpendResponse(year, ['tiktok', 'linkedin']) })
  );
  await page.route(/\/api\/marketing\/ad-spend$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    postCount += 1;
    await route.fulfill({ status: 201, json: { data: { id: 'unexpected', ok: true } } });
  });

  await loginAsSuperAdmin(page);
  await page.goto('/admin/marketing/ad-spend', { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: 'Manual Entry Details' }).click();

  // The CSV import names the platforms it cannot accept rows for, and stays usable.
  await expect(page.getByRole('note').filter({ hasText: 'You can import rows for' })).toContainText(
    "You don't have access to add LinkedIn Ads or TikTok Ads entries."
  );
  await expect(page.getByRole('button', { name: /Import billing CSV/ })).toHaveAttribute(
    'aria-disabled',
    'false'
  );

  // A non-CSV file is turned away in the browser; nothing is sent to the import route.
  let importCalls = 0;
  await page.route(/\/api\/marketing\/ad-spend\/import$/, async (route) => {
    importCalls += 1;
    await route.fulfill({
      status: 200,
      json: { data: { inserted: 0, duplicates: 0, errors: [] } },
    });
  });
  await page
    .getByRole('button', { name: /Import billing CSV/ })
    .locator('input[type="file"]')
    .setInputFiles({
      name: 'billing.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from('not a csv'),
    });
  await expect(
    page.getByText('Only CSV files can be imported. Save the billing export as .csv.')
  ).toBeVisible();
  expect(importCalls).toBe(0);

  await page.getByRole('tab', { name: 'TikTok Ads', exact: true }).click();
  // The tab and the entries table stay visible...
  await expect(page.getByRole('heading', { name: 'TikTok Ads entries' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'TT-0001' })).toBeVisible();
  // ...but the form is replaced by the notice.
  await expect(
    page.getByText("You don't have access to add TikTok Ads entries. Ask an admin to grant access.")
  ).toBeVisible();
  await expect(page.locator('#ad-spend-tiktok-transaction-id')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add entry' })).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('ad-spend-tiktok-no-access.png'),
    fullPage: true,
  });

  // A platform the user can submit for still shows the form.
  await page.getByRole('tab', { name: 'Meta Ads', exact: true }).click();
  await expect(page.locator('#ad-spend-meta-transaction-id')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add entry' })).toBeVisible();

  expect(postCount).toBe(0);
  expect(consoleErrors.filter((text) => !/401|Failed to load resource/.test(text))).toEqual([]);
});

test('Ad Spend disables the CSV import when no platform allows import, keeping manual entry', async ({
  page,
}) => {
  const year = new Date().getFullYear();
  const allCodes = PLATFORMS.map((platform) => platform.code);
  await page.route(/\/api\/marketing\/ad-spend\?period=.*$/, (route) =>
    // A workspace writer without grants: submit everywhere, import nowhere.
    route.fulfill({ status: 200, json: adSpendResponse(year, [], allCodes) })
  );

  await loginAsSuperAdmin(page);
  await page.goto('/admin/marketing/ad-spend', { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: 'Manual Entry Details' }).click();

  const dropZone = page.getByRole('button', { name: /Import billing CSV/ });
  await expect(dropZone).toHaveAttribute('aria-disabled', 'true');
  await expect(dropZone).toHaveAttribute('tabindex', '-1');
  await expect(
    page.getByText(
      "You don't have access to import ad spend entries. Ask an admin to grant access."
    )
  ).toBeVisible();

  await page.getByRole('tab', { name: 'TikTok Ads', exact: true }).click();
  await expect(page.locator('#ad-spend-tiktok-transaction-id')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add entry' })).toBeVisible();
});
