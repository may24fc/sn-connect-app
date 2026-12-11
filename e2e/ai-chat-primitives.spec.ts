import type { Page } from '@playwright/test';
import { owned } from './ai-chat-owner';
import { expect, test } from './fixtures';

/** ui-mocked: the confirm dialog and the Sources toggle replace native confirm() and <details>. */
const alpha = {
  id: '55555555-5555-4555-8555-555555555555',
  context: 'unified',
  title: 'Alpha thread',
  updatedAt: '2026-12-02T00:00:00.000Z',
};
const beta = { ...alpha, id: '66666666-6666-4666-8666-666666666666', title: 'Beta thread' };

async function open(page: Page, theme: 'light' | 'dark' = 'light') {
  await page.addInitScript((value) => {
    localStorage.setItem('theme', value);
    localStorage.setItem(
      'auth_user',
      JSON.stringify({
        id: 'admin-user',
        name: 'Super Admin User',
        email: 'super-admin@example.com',
        role: 'super_admin',
        accountKind: 'workforce',
        isOnboardingComplete: true,
      })
    );
  }, theme);
  const deleted = new Set<string>();
  await page.route('**/api/ai/unified-chat/conversations', (route) =>
    route.fulfill({ json: owned({ data: [alpha, beta].filter((item) => !deleted.has(item.id)) }) })
  );
  await page.route('**/api/ai/unified-chat/conversations/unified/*', (route) => {
    const id = route.request().url().split('/').pop() ?? '';
    if (route.request().method() === 'DELETE') {
      deleted.add(id);
      return route.fulfill({ status: 204, body: '' });
    }
    return route.fulfill({
      json: owned({
        data: {
          context: 'unified',
          conversation: alpha,
          messages: [
            { id: 'q', role: 'user', content: 'What is the leave policy?' },
            {
              id: 'a',
              role: 'assistant',
              content: 'Ten days [1]',
              citations: [
                { id: 1, sourceName: 'Leave policy', exactQuote: 'Ten days of annual leave' },
              ],
            },
          ],
        },
      }),
    });
  });
}

const history = (page: Page) => page.getByRole('complementary', { name: 'Conversation history' });
async function openDeleteDialog(page: Page, title: string) {
  await page.getByRole('button', { name: `Actions for ${title}` }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
}

test.describe('delete confirmation dialog', () => {
  test('Cancel keeps the conversation and Delete removes it', async ({ page }) => {
    await open(page);
    await page.goto('/ai-chat');
    await expect(history(page).getByRole('button', { name: /^Beta thread/ })).toBeVisible();

    await openDeleteDialog(page, 'Beta thread');
    const dialog = page.getByRole('dialog', { name: 'Delete conversation?' });
    await expect(dialog).toContainText('Delete "Beta thread"? It disappears now.');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(history(page).getByRole('button', { name: /^Beta thread/ })).toBeVisible();
    // Cancel returns focus to the row's Actions button.
    await expect(page.getByRole('button', { name: 'Actions for Beta thread' })).toBeFocused();

    await openDeleteDialog(page, 'Beta thread');
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(history(page).getByRole('button', { name: /^Beta thread/ })).toHaveCount(0);
    await expect(history(page).getByRole('button', { name: /^Alpha thread/ })).toBeVisible();
  });

  test('keyboard: Escape returns focus to the row, Confirm returns it to New conversation', async ({
    page,
  }) => {
    await open(page);
    await page.goto('/ai-chat');
    await expect(history(page).getByRole('button', { name: /^Beta thread/ })).toBeVisible();

    await openDeleteDialog(page, 'Beta thread');
    await expect(page.getByRole('dialog', { name: 'Delete conversation?' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Actions for Beta thread' })).toBeFocused();

    // Confirming removes the row, so focus lands on a stable control instead of <body>.
    await openDeleteDialog(page, 'Beta thread');
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(history(page).getByRole('button', { name: /^Beta thread/ })).toHaveCount(0);
    await expect(history(page).getByRole('button', { name: 'New conversation' })).toBeFocused();
  });

  test('mobile: deleting the open conversation closes the drawer and keeps focus in the chat panel', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    await page.goto('/ai-chat');
    const chat = page.getByRole('region', { name: 'AI conversation' });
    await page.getByRole('button', { name: 'Show conversation history' }).click();
    await history(page)
      .getByRole('button', { name: /^Alpha thread/ })
      .click();
    await expect(chat.getByText('Ten days [1]')).toBeVisible();

    // Reopen the drawer, then delete the open thread from it.
    await page.getByRole('button', { name: 'Show conversation history' }).click();
    await openDeleteDialog(page, 'Alpha thread');
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'What can I help with?' })).toBeVisible();

    // The drawer (and its New conversation button) is hidden now; focus is not lost to <body>.
    await expect(history(page)).toBeHidden();
    await expect(chat.getByRole('button', { name: 'New conversation' })).toBeFocused();
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`screenshot: delete dialog in ${theme} mode`, async ({ page }, testInfo) => {
      await open(page, theme);
      await page.goto('/ai-chat');
      await openDeleteDialog(page, 'Alpha thread');
      await expect(page.getByRole('dialog', { name: 'Delete conversation?' })).toBeVisible();
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^((?!dark).)*$/);
      await page.screenshot({ path: testInfo.outputPath(`delete-dialog-${theme}.png`) });
    });
  }
});

test('the Sources toggle is keyboard operable and exposes its state', async ({ page }) => {
  await open(page);
  await page.goto('/ai-chat');
  await history(page)
    .getByRole('button', { name: /^Alpha thread/ })
    .click();
  const toggle = page.getByRole('button', { name: 'Sources (1)' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText('Ten days of annual leave')).toBeHidden();
  const controls = await toggle.getAttribute('aria-controls');
  expect(controls).toBeTruthy();

  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator(`[id="${controls}"]`)).toBeVisible();
  await expect(page.getByText('Ten days of annual leave')).toBeVisible();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText('Ten days of annual leave')).toBeHidden();
});
