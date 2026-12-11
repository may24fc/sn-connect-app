import type { Page } from '@playwright/test';
import { owned } from './ai-chat-owner';
import { expect, test } from './fixtures';

/** ui-mocked: page layout of /ai-chat and the back link on the AI Knowledge pages. */
const thread = {
  id: '44444444-4444-4444-8444-444444444444',
  context: 'knowledge',
  title: 'Long policy thread',
  updatedAt: '2026-12-02T00:00:00.000Z',
};
const longThread = Array.from({ length: 40 }, (_, index) => ({
  id: `m${index}`,
  role: index % 2 === 0 ? 'user' : 'assistant',
  content: `Message ${index} ${'about the leave policy '.repeat(6)}`,
  createdAt: '2026-12-02T00:00:00.000Z',
}));

async function openAs(
  page: Page,
  theme: 'light' | 'dark' = 'light',
  role: 'super_admin' | 'admin' = 'super_admin'
) {
  await page.addInitScript(
    ([value, userRole]) => {
      localStorage.setItem('theme', value);
      localStorage.setItem(
        'auth_user',
        JSON.stringify({
          id: 'admin-user',
          name: userRole === 'admin' ? 'Admin User' : 'Super Admin User',
          email: userRole === 'admin' ? 'admin@example.com' : 'super-admin@example.com',
          role: userRole,
          accountKind: 'workforce',
          isOnboardingComplete: true,
        })
      );
    },
    [theme, role] as const
  );
  await page.route('**/api/ai/unified-chat/conversations', (route) =>
    route.fulfill({ json: owned({ data: [thread] }) })
  );
  await page.route(`**/api/ai/unified-chat/conversations/knowledge/${thread.id}`, (route) =>
    route.fulfill({
      json: owned({ data: { context: 'knowledge', conversation: thread, messages: longThread } }),
    })
  );
  await page.route('**/api/ai/sources**', (route) => route.fulfill({ json: { data: [] } }));
  await page.route('**/api/bsb/sources**', (route) => route.fulfill({ json: { data: [] } }));
}

const chatBottom = (page: Page) =>
  page
    .getByRole('region', { name: 'AI conversation' })
    .evaluate((el) => el.getBoundingClientRect().bottom);

test.describe('AI assistant page layout', () => {
  test('desktop: no visible title, actions live in the conversations card, chat fills the height', async ({
    page,
  }) => {
    await openAs(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/ai-chat');
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    await expect(history.getByRole('button', { name: 'New conversation' })).toBeVisible();
    await expect(history.getByRole('link', { name: 'AI Knowledge' })).toBeVisible();
    // The compact icon button is mobile-only, so exactly one "New conversation" exists here.
    await expect(page.getByRole('button', { name: 'New conversation' })).toHaveCount(1);
    await expect(page.getByText('Ask one assistant across your available sources.')).toHaveCount(0);

    // The page keeps an h1 for screen readers but nothing is visible.
    const heading = page.getByRole('heading', { level: 1, name: 'AI assistant' });
    await expect(heading).toBeAttached();
    const box = await heading.boundingBox();
    expect(box && box.width <= 1 && box.height <= 1).toBe(true);

    await history.getByRole('button', { name: /^Long policy thread/ }).click();
    await expect(page.getByText('Message 39', { exact: false })).toBeVisible();
    // No page scroll: the card sits inside main's padding and ends at the viewport's bottom edge.
    const metrics = await page.evaluate(() => {
      const main = document.querySelector('main');
      return { scroll: (main?.scrollHeight ?? 0) - (main?.clientHeight ?? 0), height: innerHeight };
    });
    expect(metrics.scroll).toBeLessThanOrEqual(1);
    const bottom = await chatBottom(page);
    expect(bottom).toBeLessThanOrEqual(metrics.height);
    expect(bottom).toBeGreaterThanOrEqual(metrics.height - 32);
    // The message list scrolls on its own and the composer stays on screen.
    const composer = await page.getByLabel('Ask the AI assistant').boundingBox();
    expect(composer && composer.y + composer.height <= metrics.height).toBe(true);
    const listScrolls = await page
      .locator('[aria-live="polite"]')
      .evaluate((el) => el.scrollHeight > el.clientHeight);
    expect(listScrolls).toBe(true);
  });

  test('mobile: both actions are in the drawer and the header keeps a compact new-chat button', async ({
    page,
  }) => {
    await openAs(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/ai-chat');
    const compact = page.getByRole('button', { name: 'New conversation' });
    await expect(compact).toBeVisible();
    await expect(compact).toHaveCount(1);
    const bottom = await chatBottom(page);
    expect(bottom).toBeLessThanOrEqual(844);
    expect(bottom).toBeGreaterThanOrEqual(844 - 24);

    await page.getByRole('button', { name: 'Show conversation history' }).click();
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    await expect(history.getByRole('button', { name: 'New conversation' })).toBeVisible();
    await expect(history.getByRole('link', { name: 'AI Knowledge' })).toBeVisible();
    await history.getByRole('button', { name: 'New conversation' }).click();
    await expect(page.getByRole('heading', { name: 'What can I help with?' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
      false
    );
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`screenshots: ${theme} desktop, mobile closed and mobile drawer`, async ({
      page,
    }, testInfo) => {
      await openAs(page, theme);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto('/ai-chat');
      await page.getByRole('button', { name: /^Long policy thread/ }).click();
      await expect(page.getByText('Message 39', { exact: false })).toBeVisible();
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^((?!dark).)*$/);
      await page.screenshot({ path: testInfo.outputPath(`ai-chat-${theme}-desktop-1440x900.png`) });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByRole('button', { name: 'Show conversation history' })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`ai-chat-${theme}-mobile-closed.png`) });
      await page.getByRole('button', { name: 'Show conversation history' }).click();
      await expect(
        page.getByRole('complementary', { name: 'Conversation history' }).getByRole('link', {
          name: 'AI Knowledge',
        })
      ).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`ai-chat-${theme}-mobile-drawer.png`) });
    });
  }
});

test.describe('AI Knowledge back link', () => {
  for (const route of ['/admin/ai-knowledge', '/super-admin/ai-knowledge']) {
    test(`${route} links back to the AI assistant`, async ({ page }, testInfo) => {
      await openAs(page);
      await page.goto(route);
      const back = page.getByRole('link', { name: 'Back to AI assistant' });
      await expect(back).toHaveAttribute('href', '/ai-chat');
      await page.screenshot({
        path: testInfo.outputPath(`ai-knowledge-header-${route.split('/')[1]}.png`),
        clip: { x: 0, y: 0, width: 1280, height: 260 },
      });
      await back.click();
      // next dev may compile /ai-chat on first navigation.
      await expect(page).toHaveURL(/\/ai-chat$/, { timeout: 60_000 });
      await expect(page.getByRole('heading', { level: 1, name: 'AI assistant' })).toBeAttached();
    });
  }

  // Chat is super-admin-only by default, so an ordinary admin cannot open it: no dead-end link.
  test('/admin/ai-knowledge shows no back link when the viewer cannot open the chat', async ({
    page,
  }) => {
    await openAs(page, 'light', 'admin');
    await page.goto('/admin/ai-knowledge');
    await expect(page.getByRole('heading', { name: /AI Knowledge/i }).first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to AI assistant' })).toHaveCount(0);
  });
});
