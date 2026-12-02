import { type Page, expect, test } from '@playwright/test';

async function loginAsSuperAdmin(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Email Address').fill('super-admin@example.com');
  await page.locator('#password').fill('password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForFunction(() => window.location.pathname !== '/login', { timeout: 15000 });
}

async function choose(page: Page, triggerId: string, option: string) {
  await page.locator(`#${triggerId}`).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

test('marketing report editor offers TikTok, LinkedIn, and SEO framework presets', async ({
  page,
}, testInfo) => {
  const consoleErrors: Array<string> = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  await loginAsSuperAdmin(page);
  await page.goto('/reports/new', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#reportType')).toBeVisible({ timeout: 20000 });

  await choose(page, 'reportType', 'TikTok Ads');
  await choose(page, 'campaignType', 'Consideration');
  await page.locator('#objective').click();
  for (const objective of ['Traffic', 'Video Views', 'Community Interaction']) {
    await expect(page.getByRole('option', { name: objective, exact: true })).toBeVisible();
  }
  await page.getByRole('option', { name: 'Community Interaction', exact: true }).click();
  await expect(page.getByText('Volume / Delivery', { exact: true })).toBeVisible();
  await expect(page.getByText('Efficiency / Rates', { exact: true })).toBeVisible();
  await expect(page.locator('input[value="Follows"]')).toBeVisible();
  await expect(page.locator('input[value="Cost per Follow"]')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('tiktok-community.png'), fullPage: true });

  await choose(page, 'reportType', 'LinkedIn Ads');
  await choose(page, 'campaignType', 'Awareness');
  await choose(page, 'objective', 'Brand Awareness');
  await expect(page.locator('input[value="Earned Impressions"]')).toBeVisible();

  await choose(page, 'reportType', 'SEO');
  await choose(page, 'campaignType', 'Organic Search');
  await choose(page, 'objective', 'Overall Organic Performance');
  await expect(page.locator('input[value="Average Position"]')).toBeVisible();
  await expect(page.locator('input[value="Organic Clicks (GSC)"]')).toBeVisible();
  await expect(page.getByRole('combobox').filter({ hasText: 'Position (rank)' })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('input[value="Average Position"]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('seo-mobile.png'), fullPage: true });

  expect(consoleErrors.filter((text) => !/401|403|Failed to load resource/.test(text))).toEqual([]);
});
