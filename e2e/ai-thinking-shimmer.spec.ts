import type { Page } from '@playwright/test';
import { owned } from './ai-chat-owner';
import { expect, test } from './fixtures';

/**
 * ui-mocked: the waiting state before the first answer text is "Thinking…" with a CSS shimmer
 * (no spinner icon). It is announced once as a status, ends when text arrives, and is static
 * muted text for people who prefer reduced motion.
 */
async function open(page: Page, theme: 'light' | 'dark') {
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
  await page.route('**/api/ai/unified-chat/conversations', (route) =>
    route.fulfill({ json: owned({ data: [] }) })
  );
}

/** Holds the answer stream until `release()`, then sends one delta and `done`. */
async function holdAnswer(page: Page, options: { failInstead?: boolean } = {}) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = () => {};
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route('**/api/ai/unified-chat', async (route) => {
    started();
    await gate;
    if (options.failInstead) {
      await route.fulfill({ status: 500, json: { error: 'The AI could not answer.' } });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: `${[
        'data: {"type":"unified_context","context":"knowledge"}',
        'data: {"type":"content","text":"Here is the answer."}',
        'data: {"type":"done"}',
      ].join('\n\n')}\n\n`,
    });
  });
  return { release, requested };
}

const ask = async (page: Page) => {
  await page.getByLabel('Ask the AI assistant').fill('What is the leave policy?');
  await page.getByRole('button', { name: 'Send question' }).click();
};

test.describe('Thinking shimmer', () => {
  test.use({
    allowedResponses: [[/^500 POST \/api\/ai\/unified-chat$/], { scope: 'test' }],
  });

  test('shows "Thinking…" before the first text and not after', async ({ page }) => {
    await open(page, 'light');
    const { release, requested } = await holdAnswer(page);
    await page.goto('/ai-chat');
    await ask(page);
    await requested;

    const chat = page.getByRole('region', { name: 'AI conversation' });
    const thinking = chat.getByRole('status').filter({ hasText: 'Thinking…' });
    await expect(thinking).toHaveCount(1);
    await expect(thinking).toBeVisible();
    // Text with a shimmer, not a spinner icon.
    await expect(thinking.locator('svg')).toHaveCount(0);
    await expect(chat.locator('.animate-spin')).toHaveCount(0);
    expect(await thinking.evaluate((el) => getComputedStyle(el).animationName)).toBe(
      'text-shimmer'
    );
    await expect(chat.getByText('Here is the answer.')).toHaveCount(0);

    const answered = page.waitForResponse(
      (response) => response.url().endsWith('/api/ai/unified-chat') && response.status() === 200
    );
    release();
    await answered;
    await expect(chat.getByText('Here is the answer.')).toBeVisible();
    await expect(chat.getByText('Thinking…')).toHaveCount(0);
    await expect(chat.getByRole('status')).toHaveCount(0);
  });

  test('is replaced by the error state when the turn fails before any text', async ({ page }) => {
    await open(page, 'light');
    const { release, requested } = await holdAnswer(page, { failInstead: true });
    await page.goto('/ai-chat');
    await ask(page);
    await requested;
    const chat = page.getByRole('region', { name: 'AI conversation' });
    await expect(chat.getByRole('status').filter({ hasText: 'Thinking…' })).toBeVisible();

    release();
    await expect(page.getByRole('alert').filter({ hasText: 'could not answer' })).toBeVisible();
    await expect(chat.getByText('Thinking…')).toHaveCount(0);
  });

  test('is static muted text when the user prefers reduced motion', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page, 'light');
    const { release, requested } = await holdAnswer(page);
    await page.goto('/ai-chat');
    await ask(page);
    await requested;
    const thinking = page.getByRole('status').filter({ hasText: 'Thinking…' });
    await expect(thinking).toBeVisible();
    const style = await thinking.evaluate((el) => {
      const computed = getComputedStyle(el);
      return {
        animation: computed.animationName,
        image: computed.backgroundImage,
        color: computed.color,
      };
    });
    expect(style.animation).toBe('none');
    expect(style.image).toBe('none');
    expect(style.color).not.toBe('rgba(0, 0, 0, 0)');
    release();
    await expect(page.getByText('Here is the answer.')).toBeVisible();
  });

  for (const theme of ['light', 'dark'] as const) {
    for (const [name, size] of [
      ['1440', { width: 1440, height: 900 }],
      ['390', { width: 390, height: 844 }],
    ] as const) {
      test(`screenshot: thinking state, ${theme} ${name}`, async ({ page }, testInfo) => {
        await page.setViewportSize(size);
        await open(page, theme);
        const { release, requested } = await holdAnswer(page);
        await page.goto('/ai-chat');
        await ask(page);
        await requested;
        const thinking = page.getByRole('status').filter({ hasText: 'Thinking…' });
        await expect(thinking).toBeVisible();
        await expect(page.locator('html')).toHaveClass(
          theme === 'dark' ? /dark/ : /^((?!dark).)*$/
        );
        await page.screenshot({ path: testInfo.outputPath(`thinking-${theme}-${name}.png`) });
        release();
        await expect(page.getByText('Here is the answer.')).toBeVisible();
      });
    }
  }
});
