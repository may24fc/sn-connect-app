import { type Page, expect, test } from '../fixtures';

/**
 * Real-stack check that report and template downloads stay in the page (`downloadFromApi`)
 * instead of opening a tab, and save the file name the server sends. No API stubs.
 */
test.describe('expense downloads', { tag: '@real-stack' }, () => {
  test.use({ allowedConsoleErrors: [/hydrated but some attributes[\s\S]*Current workspace/] });

  async function expectDownload(page: Page, trigger: () => Promise<unknown>, name: RegExp) {
    const pending = page.waitForEvent('download', { timeout: 120_000 });
    await trigger();
    const download = await pending;
    expect(download.suggestedFilename()).toMatch(name);
    expect(await download.failure()).toBeNull();
  }

  test('Expense Desk and Finance Reports download without opening tabs', async ({
    page,
    loginAs,
    capture,
  }) => {
    test.setTimeout(360_000);
    const popups: Array<string> = [];
    page.context().on('page', (popup) => popups.push(popup.url()));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await loginAs('super_admin');

    await page.goto('/admin/expenses', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    await page.getByRole('tab', { name: /Amount differences/ }).click({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Export' }).click();
    await expectDownload(
      page,
      () => page.getByRole('menuitem', { name: 'Monthly report (PDF)' }).click(),
      /^expense-monthly-report-.*\.pdf$/
    );

    await page.getByRole('button', { name: 'Import' }).click();
    const dialog = page.getByRole('dialog', { name: 'Import Expenses' });
    await expect(dialog).toBeVisible();
    await expectDownload(
      page,
      () => dialog.getByRole('button', { name: 'Template (CSV)' }).click(),
      /^expense-import-template-.*\.csv$/
    );
    await expectDownload(
      page,
      () => dialog.getByRole('button', { name: 'Template (XLSX)' }).click(),
      /^expense-import-template-.*\.xlsx$/
    );
    await capture('expense-import-dialog');
    await page.keyboard.press('Escape');

    await page.goto('/finance/reports', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    const pdfButton = page.getByRole('button', { name: 'Download current PDF' });
    await expect(pdfButton).toBeEnabled({ timeout: 60_000 });
    await expectDownload(page, () => pdfButton.click(), /^expense-monthly-report-.*\.pdf$/);
    await pdfButton.scrollIntoViewIfNeeded();
    await capture('finance-report-actions-desktop');

    await page.setViewportSize({ width: 390, height: 844 });
    await pdfButton.scrollIntoViewIfNeeded();
    await expect(pdfButton).toBeInViewport();
    await capture('finance-report-actions-mobile');

    expect(popups).toEqual([]);
  });
});
