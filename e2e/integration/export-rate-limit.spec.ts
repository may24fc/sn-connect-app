import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import { type Page, expect, test } from '../fixtures';

/**
 * Real-stack check of the shared export rate limit (`api_rate_limit_buckets`, scope `exports`,
 * 30 requests per 10 minutes per user) and of the export UIs that must show its 429 in the
 * page instead of navigating to raw JSON. No API stubs: the budget is exhausted through the
 * real route, and the service-role client only resets buckets and removes the test snapshot.
 */

const local = loadLocalSupabaseEnv();
const service: SupabaseClient = createClient(local.url, local.serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const month = new Date().toISOString().slice(0, 7);

async function resetExportBudgets() {
  const { error } = await service.from('api_rate_limit_buckets').delete().eq('scope', 'exports');
  if (error) throw error;
}

async function exhaustExportBudget(page: Page) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const response = await page.request.get('/api/directory/export?format=csv');
    if (response.status() === 429) {
      expect(Number(response.headers()['retry-after'])).toBeGreaterThan(0);
      expect((await response.json()).error).toMatch(/Too many requests/);
      return attempt;
    }
    expect(response.status()).toBe(200);
  }
  throw new Error('Export budget was never exhausted');
}

test.describe('export rate limit', { tag: '@real-stack' }, () => {
  test.use({ allowedConsoleErrors: [/hydrated but some attributes[\s\S]*Current workspace/] });

  const createdSnapshots: Array<string> = [];

  test.beforeEach(resetExportBudgets);
  test.afterEach(async () => {
    await resetExportBudgets();
    if (createdSnapshots.length > 0) {
      await service.from('finance_report_snapshots').delete().in('id', createdSnapshots);
    }
  });

  test('exports download normally, then show the 429 message in the page', async ({
    page,
    loginAs,
    capture,
  }) => {
    test.setTimeout(300_000);
    const popups: Array<string> = [];
    page.context().on('page', (popup) => popups.push(popup.url()));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await loginAs('super_admin');

    // Directory: a real CSV download, then the rate-limit message as a toast.
    await page.goto('/admin/directory', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    const directoryExport = page.getByRole('button', { name: 'Export CSV' });
    await expect(directoryExport).toBeEnabled({ timeout: 60_000 });
    // `next dev` may still swap in freshly compiled chunks; retry a click that lands before hydration.
    let directoryDownload: Awaited<ReturnType<Page['waitForEvent']>> | undefined;
    await expect(async () => {
      const pending = page.waitForEvent('download', { timeout: 20_000 });
      await directoryExport.click();
      directoryDownload = await pending;
    }).toPass({ timeout: 120_000 });
    expect(directoryDownload?.suggestedFilename()).toMatch(/^employee-directory-.*\.csv$/);

    const allowedBeforeLimit = await exhaustExportBudget(page);
    expect(allowedBeforeLimit).toBeLessThanOrEqual(30);
    await directoryExport.click();
    await expect(page.getByText('Failed to export CSV')).toBeVisible();
    await expect(page.getByText(/Too many requests\. Please try again in/).first()).toBeVisible();
    await capture('directory-export-rate-limited');

    // Expense desk: previously window.open(); now an in-page toast and no new tab.
    await page.goto('/admin/expenses', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    // The export toolbar is shown on the non-matching tabs.
    await page.getByRole('tab', { name: /Amount differences/ }).click({ timeout: 60_000 });
    // The bucket refills one token every 20 s, so exhaust it again right before clicking.
    await exhaustExportBudget(page);
    await page.getByRole('button', { name: 'Export' }).click({ timeout: 60_000 });
    await page.getByRole('menuitem', { name: 'Filtered records (CSV)' }).click();
    await expect(page.getByText('Export failed')).toBeVisible();
    await expect(page.getByText(/Too many requests\. Please try again in/).first()).toBeVisible();
    await capture('expenses-export-rate-limited');

    // Finance report snapshot: previously a plain link; now an inline alert.
    const before = await service.from('finance_report_snapshots').select('id');
    await page.goto(`/finance/reports?month=${month}`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    const saveDraft = page.getByRole('button', { name: 'Save draft' });
    await expect(saveDraft).toBeEnabled({ timeout: 60_000 });
    await saveDraft.click();
    const snapshotActions = page.getByRole('button', { name: /^Actions for draft snapshot saved/ });
    await expect(snapshotActions.first()).toBeVisible({ timeout: 60_000 });
    const after = await service.from('finance_report_snapshots').select('id');
    const previous = new Set((before.data ?? []).map((row) => row.id as string));
    createdSnapshots.push(
      ...(after.data ?? []).map((row) => row.id as string).filter((id) => !previous.has(id))
    );

    await exhaustExportBudget(page);
    await snapshotActions.first().click();
    await page.getByRole('menuitem', { name: 'Download CSV' }).click();
    await expect(page.getByRole('alert').filter({ hasText: /Too many requests/ })).toBeVisible();
    await capture('finance-snapshot-download-rate-limited');

    await page.setViewportSize({ width: 390, height: 844 });
    const rateLimitAlert = page.getByRole('alert').filter({ hasText: /Too many requests/ });
    await rateLimitAlert.scrollIntoViewIfNeeded();
    await expect(rateLimitAlert).toBeInViewport();
    await capture('finance-snapshot-download-rate-limited-mobile');
    await page.setViewportSize({ width: 1440, height: 1000 });

    // With a fresh budget the same actions download files named by the server.
    await resetExportBudgets();
    await snapshotActions.first().click();
    const [snapshotDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'Download CSV' }).click(),
    ]);
    expect(snapshotDownload.suggestedFilename()).toMatch(
      new RegExp(`^finance-report-${month}-draft-[0-9a-f-]+\\.csv$`)
    );

    await page.goto('/admin/expenses', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    await page.getByRole('tab', { name: /Amount differences/ }).click({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Export' }).click({ timeout: 60_000 });
    const [expenseDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'Filtered records (CSV)' }).click(),
    ]);
    expect(expenseDownload.suggestedFilename()).toMatch(/^expense-ledger-.*\.csv$/);

    expect(popups).toEqual([]);
  });
});
