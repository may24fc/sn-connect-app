import { type Page, expect, test } from '@playwright/test';

const ticket = {
  id: 'ticket-it-share',
  title: 'Feature Request: Ad Spend',
  description: 'Add LinkedIn and TikTok tabs under Ad Spend manual entry.',
  team: 'it',
  category: 'feature_request',
  feature_area: 'other',
  priority: 'urgent',
  status: 'in_progress',
  steps_to_reproduce: null,
  expected_behavior: null,
  has_attachments: false,
  submitted_by: 'employee-user',
  assigned_to: null,
  assigned_by: null,
  triaged_by: null,
  triaged_at: null,
  resolution_summary: null,
  resolved_at: null,
  created_at: '2026-11-27T08:00:00.000Z',
  updated_at: '2026-12-02T08:00:00.000Z',
  created_by: 'employee-user',
  deleted_at: null,
  submitted_by_name: 'Lolita Jonquil Cruz',
  assigned_to_name: null,
  assigned_by_name: null,
};

async function loginAsSuperAdmin(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Email Address').fill('super-admin@example.com');
  await page.locator('#password').fill('password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForFunction(() => window.location.pathname !== '/login', { timeout: 15000 });
}

test('resolving an IT ticket can opt in to sharing the summary in Telegram', async ({
  page,
}, testInfo) => {
  const consoleErrors: Array<string> = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  let patchBody: Record<string, unknown> | null = null;
  await page.route(/\/api\/tickets\?.*$/, (route) =>
    route.fulfill({
      json: {
        data: [ticket],
        pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        stats: {
          total: 1,
          new: 0,
          triaged: 0,
          assigned: 0,
          in_progress: 1,
          waiting_on_user: 0,
          resolved: 0,
          closed: 0,
        },
      },
    })
  );
  await page.route(/\/api\/tickets\/assignees$/, (route) => route.fulfill({ json: { data: [] } }));
  await page.route(/\/api\/tickets\/ticket-it-share\/(attachments|comments)$/, (route) =>
    route.fulfill({ json: { data: [] } })
  );
  await page.route(/\/api\/tickets\/ticket-it-share$/, async (route) => {
    patchBody = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ json: { data: { ...ticket, status: 'resolved' } } });
  });

  await loginAsSuperAdmin(page);
  await page.goto('/super-admin/tickets', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Triage' }).first().click();
  const dialog = page.getByRole('dialog');
  const shareLabel = 'Share resolution summary in the Telegram forum';

  await expect(dialog.getByText(shareLabel)).toHaveCount(0);

  await dialog.locator('button[role="combobox"]').nth(3).click();
  await page.getByRole('option', { name: 'Resolved' }).click();
  const shareCheckbox = dialog.getByRole('checkbox', { name: shareLabel });
  await expect(shareCheckbox).toBeDisabled();

  await dialog
    .getByPlaceholder('Add triage notes or a resolution summary...')
    .fill('LinkedIn Ads and TikTok Ads now have their own tabs under Ad Spend.');
  await expect(shareCheckbox).toBeEnabled();
  await shareCheckbox.click();
  await expect(shareCheckbox).toBeChecked();
  await shareCheckbox.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('share-telegram-desktop.png') });

  await dialog.locator('button[role="combobox"]').nth(0).click();
  await page.getByRole('option', { name: /^HR/ }).click();
  await expect(dialog.getByText(shareLabel)).toHaveCount(0);
  await dialog.locator('button[role="combobox"]').nth(0).click();
  await page.getByRole('option', { name: /^IT/ }).click();
  await expect(shareCheckbox).not.toBeChecked();
  await shareCheckbox.click();

  await page.setViewportSize({ width: 390, height: 844 });
  await shareCheckbox.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('share-telegram-mobile.png') });

  await dialog.getByRole('button', { name: 'Save Ticket' }).click();
  await expect.poll(() => patchBody?.shareResolutionInTelegram).toBe(true);
  expect(patchBody).toMatchObject({ team: 'it', status: 'resolved' });

  expect(consoleErrors.filter((text) => !/401|Failed to load resource/.test(text))).toEqual([]);
});
