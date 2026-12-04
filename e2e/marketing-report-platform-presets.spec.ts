import type { Page } from '@playwright/test';
import { expect, expectNoA11yViolations, test } from './fixtures';

async function choose(page: Page, triggerId: string, option: string) {
  await page.locator(`#${triggerId}`).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

test(
  'marketing report editor offers TikTok, LinkedIn, and SEO framework presets',
  {
    tag: '@smoke',
  },
  async ({ page, loginAs, capture }) => {
    await loginAs('super_admin');
    await page.goto('/reports/new', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#reportType')).toBeVisible({ timeout: 60_000 });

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
    await capture('tiktok-community');
    // Known report-editor defects (icon-only buttons and unlabeled metric inputs) are
    // deferred in docs/features/e2e-validation/task-tracker.md; remove once fixed.
    await expectNoA11yViolations(page, { include: 'main', disableRules: ['button-name', 'label'] });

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
    await capture('seo-mobile');
  }
);
