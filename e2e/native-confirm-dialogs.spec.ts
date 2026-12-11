// Validation layer: ui-mocked. Proves the in-app confirm dialog replaces the browser-native
// `window.confirm` (open, Cancel does nothing, Confirm acts). API handlers are stubbed.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

// `next dev` compiles each route on first visit, so the first heading can take a while.
const ROUTE_READY = { timeout: 90_000 };
// Matches the workspace load and its `?periodId=` reloads, but not `/publish`.
const recognitionApi = /\/api\/admin\/recognition(\?.*)?$/;
const periodId = '22222222-2222-4222-8222-222222222222';
const personId = '11111111-1111-4111-8111-111111111111';

function recognitionWorkspace(status: 'draft' | 'approved') {
  const period = {
    id: periodId,
    period_type: 'weekly',
    period_start: '2026-10-12',
    period_end: '2026-10-18',
    status,
    public_intro: 'Here are this week’s Community Wins.',
  };
  return {
    period,
    selections: [
      {
        recipient_user_id: personId,
        category: null,
        public_reason: 'Delivered a cross-team handoff that removed a recurring blocker.',
        evidence_refs: ['project:1'],
      },
    ],
    categories: { impact_delivery: 'Impact & Delivery' },
    evidence: [
      {
        id: 'project:1',
        source: 'Projects',
        userId: personId,
        category: 'impact_delivery',
        summary: 'Completed an approved complex milestone.',
        person: { name: 'Alex Rivera' },
        recentlyRecognized: false,
      },
    ],
    people: [{ userId: personId, name: 'Alex Rivera', position: 'Operations' }],
    periods: [{ ...period }],
  };
}

/** A native dialog would block the page; fail loudly if one ever appears. */
function failOnNativeDialog(page: Page): Array<string> {
  const seen: Array<string> = [];
  page.on('dialog', (dialog) => {
    seen.push(`${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss();
  });
  return seen;
}

test.describe('Recognition confirmations', () => {
  test('publish opens an in-app dialog; Cancel does nothing and Confirm publishes', async ({
    page,
    loginAs,
    capture,
  }) => {
    const nativeDialogs = failOnNativeDialog(page);
    let publishCalls = 0;
    await page.route(recognitionApi, (route) =>
      route.fulfill({ json: recognitionWorkspace('approved') })
    );
    await page.route('**/api/admin/recognition/publish', async (route) => {
      publishCalls += 1;
      await route.fulfill({ json: { data: { published: true } } });
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await loginAs('admin');
    await page.goto('/admin/recognition', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Recognition Review' })).toBeVisible(
      ROUTE_READY
    );

    const publishButton = page.getByRole('button', { name: 'Publish to Community Highlights' });
    await publishButton.click();
    const dialog = page.getByRole('dialog', { name: 'Publish recognition' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(
      'Publish this approved recognition to Community Highlights now?'
    );
    await capture('recognition-publish-confirm');

    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    expect(publishCalls).toBe(0);

    // Escape also cancels: no request, and focus returns to the control that opened the dialog.
    await publishButton.focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(publishButton).toBeFocused();
    expect(publishCalls).toBe(0);

    await publishButton.click();
    await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Recognition published to Community Highlights.')).toBeVisible();
    expect(publishCalls).toBe(1);
    expect(nativeDialogs).toEqual([]);
  });

  test('switching tabs with unsaved edits asks before discarding them', async ({
    page,
    loginAs,
  }) => {
    const nativeDialogs = failOnNativeDialog(page);
    await page.route(recognitionApi, (route) =>
      route.fulfill({ json: recognitionWorkspace('draft') })
    );
    await page.setViewportSize({ width: 1440, height: 1000 });
    await loginAs('admin');
    await page.goto('/admin/recognition', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Recognition Review' })).toBeVisible(
      ROUTE_READY
    );

    await page.getByLabel('Introduction').fill('Edited introduction that is not saved yet.');
    await page.getByRole('tab', { name: 'History' }).click();
    const dialog = page.getByRole('dialog', { name: 'Discard unsaved changes' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Discard unsaved recognition draft changes?');

    // Cancel keeps the draft and stays on the same tab.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('tab', { name: 'Weekly Wins' })).toHaveAttribute(
      'data-state',
      'active'
    );
    await expect(page.getByLabel('Introduction')).toHaveValue(
      'Edited introduction that is not saved yet.'
    );

    // Discard continues to the requested tab.
    await page.getByRole('tab', { name: 'History' }).click();
    await dialog.getByRole('button', { name: 'Discard' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('tab', { name: 'History' })).toHaveAttribute(
      'data-state',
      'active'
    );
    expect(nativeDialogs).toEqual([]);
  });
});

test.describe('AI Spending provider delete', () => {
  test('Cancel keeps the provider; Confirm deletes it', async ({ page, loginAs, capture }) => {
    const nativeDialogs = failOnNativeDialog(page);
    let providers = [
      { id: 'prov-1', name: 'OpenAI', is_active: true, created_at: '2026-01-01T00:00:00Z' },
      { id: 'prov-2', name: 'Anthropic', is_active: true, created_at: '2026-01-02T00:00:00Z' },
    ];
    const deleteBodies: Array<unknown> = [];
    await page.route('**/api/ai-expenses/access', (route) =>
      route.fulfill({ json: { data: { canAccess: true, hasGrant: true, role: 'admin' } } })
    );
    await page.route('**/api/ai-expenses?*', (route) => route.fulfill({ json: { data: [] } }));
    await page.route('**/api/ai-expenses', (route) => route.fulfill({ json: { data: [] } }));
    await page.route('**/api/ai-expenses/categories', async (route) => {
      if (route.request().method() === 'DELETE') {
        const body: unknown = route.request().postDataJSON();
        deleteBodies.push(body);
        const id = typeof body === 'object' && body !== null && 'id' in body ? body.id : null;
        providers = providers.filter((provider) => provider.id !== id);
        await route.fulfill({ json: { success: true } });
        return;
      }
      await route.fulfill({ json: { providers } });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginAs('admin');
    await page.goto('/ai-spending', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'AI Spending Tracker' })).toBeVisible(
      ROUTE_READY
    );

    await page.getByRole('button', { name: 'Manage providers' }).click();
    const manage = page.getByRole('dialog', { name: 'Manage AI providers' });
    await expect(manage.getByText('OpenAI')).toBeVisible();
    await manage.getByRole('button', { name: 'Delete', exact: true }).first().click();

    const confirm = page.getByRole('dialog', { name: 'Delete provider' });
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText('Delete provider "OpenAI"?');
    await capture('ai-spending-delete-provider-confirm');

    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toBeHidden();
    expect(deleteBodies).toEqual([]);
    await expect(manage.getByText('OpenAI')).toBeVisible();

    await manage.getByRole('button', { name: 'Delete', exact: true }).first().click();
    await confirm.getByRole('button', { name: 'Delete provider' }).click();
    await expect(confirm).toBeHidden();
    expect(deleteBodies).toEqual([{ id: 'prov-1' }]);
    await expect(page.getByText('Provider deleted')).toBeVisible();
    await expect(manage.getByText('OpenAI')).toBeHidden();
    await expect(manage.getByText('Anthropic')).toBeVisible();
    expect(nativeDialogs).toEqual([]);
  });
});
