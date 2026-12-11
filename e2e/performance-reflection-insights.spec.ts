import { expect, test } from './fixtures';

const MONTH = new Date().toISOString().slice(0, 7);
const savedPerformance = {
  id: '11111111-1111-4111-8111-111111111111',
  context: 'performance',
  title: 'Reflection trends',
  periodKey: MONTH,
  monthsBack: 3,
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const savedKnowledge = {
  id: '22222222-2222-4222-8222-222222222222',
  context: 'knowledge',
  title: 'Policy question',
  updatedAt: '2026-12-02T00:00:00.000Z',
};

test.describe.configure({ timeout: 120_000 });
// Wrapped as [value, options]: Playwright would read a bare two-RegExp array as that tuple.
test.use({
  allowedResponses: [
    [
      /^500 DELETE \/api\/performance\/insights\/conversations\//,
      /^429 POST \/api\/ai\/unified-chat$/,
    ],
    { scope: 'test' },
  ],
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() =>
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
    )
  );
  await page.route('**/api/ai/unified-chat/conversations', (route) =>
    route.fulfill({
      json: { data: [savedKnowledge, savedPerformance] },
    })
  );
  await page.route('**/api/ai/unified-chat/conversations/performance/**', (route) =>
    route.fulfill({
      json: {
        data: {
          context: 'performance',
          conversation: savedPerformance,
          messages: [
            {
              id: 'q1',
              role: 'user',
              content: 'Who is pending?',
              createdAt: '2026-12-01T00:00:00.000Z',
            },
            {
              id: 'a1',
              role: 'assistant',
              content: 'One teammate is pending.',
              status: 'complete',
              createdAt: '2026-12-01T00:00:01.000Z',
            },
          ],
        },
      },
    })
  );
  await page.route('**/api/ai/unified-chat/conversations/knowledge/**', (route) =>
    route.fulfill({
      json: {
        data: {
          context: 'knowledge',
          conversation: savedKnowledge,
          messages: [
            {
              id: 'k1',
              role: 'assistant',
              content: 'Read the policy.',
              createdAt: '2026-12-02T00:00:00.000Z',
            },
          ],
        },
      },
    })
  );
});

test('shows saved knowledge and reflection threads together on desktop and mobile', async ({
  page,
  capture,
}) => {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/ai-chat?context=performance&periodKey=${MONTH}`);
    await expect(page.getByRole('heading', { name: 'AI assistant' })).toBeVisible();
    if (width < 1024) await page.getByRole('button', { name: 'Show conversation history' }).click();
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    await expect(history.getByText('Policy question')).toBeVisible();
    await expect(history.getByText('Reflection trends')).toBeVisible();
    await history.getByRole('button', { name: /^Reflection trends/ }).click();
    await expect(page.getByText('One teammate is pending.')).toBeVisible();
    await expect(page.getByRole('region', { name: 'AI conversation' })).toContainText(
      '5% Reflections'
    );
    await capture(`unified-reflection-${width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
      false
    );
  }
});

test('sends reflection follow-up to the unified route with its saved context', async ({ page }) => {
  let body: Record<string, unknown> | null = null;
  await page.route('**/api/ai/unified-chat', async (route) => {
    body = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body:
        [
          'data: {"type":"unified_context","context":"performance"}',
          `data: {"type":"conversation","conversationId":"${savedPerformance.id}","title":"Reflection trends","created":false}`,
          'data: {"type":"content","text":"A teammate submitted today."}',
          'data: {"type":"done"}',
        ].join('\n\n') + '\n\n',
    });
  });
  await page.goto('/ai-chat');
  await page.getByRole('button', { name: /^Reflection trends/ }).click();
  await page.getByLabel('Ask the AI assistant').fill('Any update?');
  await page.getByRole('button', { name: 'Send question' }).click();
  await expect(page.getByText('A teammate submitted today.')).toBeVisible();
  expect(body).toMatchObject({
    context: 'performance',
    conversationId: savedPerformance.id,
    periodKey: MONTH,
    monthsBack: 3,
    message: 'Any update?',
  });
});

test('opens the unified page from the reflection review', async ({ page }) => {
  await page.route('**/api/performance/**', (route) => route.fulfill({ json: { data: [] } }));
  await page.goto('/admin/performance/monthly-self-evaluations?tab=five-percent');
  await expect(page.getByText('5% Reflection Review')).toBeVisible({ timeout: 90_000 });
  await page.getByRole('link', { name: 'Ask AI', exact: true }).click();
  await expect(page).toHaveURL(/\/ai-chat\?context=performance&periodKey=/);
  await expect(page.getByRole('heading', { name: 'AI assistant' })).toBeVisible();
});

test('renames a reflection thread and restores it after a failed delete', async ({ page }) => {
  let title = savedPerformance.title;
  let shouldFailDelete = true;
  await page.route('**/api/ai/unified-chat/conversations', (route) =>
    route.fulfill({ json: { data: [savedKnowledge, { ...savedPerformance, title }] } })
  );
  await page.route(
    `**/api/performance/insights/conversations/${savedPerformance.id}`,
    async (route) => {
      if (route.request().method() === 'PATCH') {
        title = (route.request().postDataJSON() as { title: string }).title;
        await route.fulfill({ json: { data: { ...savedPerformance, title } } });
      } else if (shouldFailDelete) {
        shouldFailDelete = false;
        await route.fulfill({ status: 500, json: { error: 'Delete failed' } });
      } else {
        await route.fulfill({ status: 204, body: '' });
      }
    }
  );
  await page.goto('/ai-chat');
  await page.getByRole('button', { name: 'Actions for Reflection trends' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByLabel('Conversation title').fill('Updated reflection trends');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Updated reflection trends')).toBeVisible();
  expect(title).toBe('Updated reflection trends');
  await page.getByRole('button', { name: 'Actions for Updated reflection trends' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Could not delete' })).toBeVisible();
  await expect(page.getByText('Updated reflection trends')).toBeVisible();
});

test('reopens a mixed-source thread and continues it by thread ID', async ({ page, capture }) => {
  const thread = {
    id: '33333333-3333-4333-8333-333333333333',
    context: 'unified',
    title: 'Meeting follow-up',
    updatedAt: '2026-12-03T00:00:00.000Z',
  };
  let body: Record<string, unknown> | null = null;
  await page.route('**/api/ai/unified-chat/conversations', (route) =>
    route.fulfill({ json: { data: [thread, savedKnowledge] } })
  );
  await page.route(`**/api/ai/unified-chat/conversations/unified/${thread.id}`, (route) =>
    route.fulfill({
      json: {
        data: {
          context: 'unified',
          conversation: thread,
          messages: [
            {
              id: 't1:question',
              role: 'user',
              content: 'What did the meeting decide?',
              createdAt: '2026-12-03T00:00:00.000Z',
            },
            {
              id: 't1:answer',
              role: 'assistant',
              context: 'combined',
              content: 'Policy answer [1]',
              redacted: true,
              citations: [
                { id: 1, sourceName: 'Leave policy', exactQuote: 'Ten days', context: 'knowledge' },
              ],
              createdAt: '2026-12-03T00:00:01.000Z',
            },
          ],
        },
      },
    })
  );
  await page.route('**/api/ai/unified-chat', async (route) => {
    body = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body:
        [
          'data: {"type":"unified_context","context":"knowledge"}',
          `data: {"type":"unified_conversation","id":"${thread.id}","context":"unified"}`,
          'data: {"type":"content","text":"Follow-up answer."}',
          `data: {"type":"done","threadId":"${thread.id}","conversationId":"${thread.id}","context":"unified"}`,
        ].join('\n\n') + '\n\n',
    });
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/ai-chat');
    if (width < 1024) await page.getByRole('button', { name: 'Show conversation history' }).click();
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    await expect(history.getByText('Meeting follow-up', { exact: true })).toBeVisible();
    await history.getByRole('button', { name: /^Meeting follow-up/ }).click();
    const conversation = page.getByRole('region', { name: 'AI conversation' });
    await expect(conversation.getByText('Policy answer [1]')).toBeVisible();
    await expect(conversation.getByText('Source access changed')).toBeVisible();
    await expect(conversation.getByText('Multiple sources')).toBeVisible();
    await capture(`unified-thread-${width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
      false
    );
  }
  await page.getByLabel('Ask the AI assistant').fill('And after that?');
  await page.getByRole('button', { name: 'Send question' }).click();
  await expect(page.getByText('Follow-up answer.')).toBeVisible();
  expect(body).toMatchObject({ message: 'And after that?', context: 'auto', threadId: thread.id });
  expect(body).not.toHaveProperty('conversationId');
});

test('keeps a failed question available for retry', async ({ page }) => {
  await page.route('**/api/ai/unified-chat', (route) =>
    route.fulfill({ status: 429, json: { error: 'Question limit reached' } })
  );
  await page.goto(`/ai-chat?context=performance&periodKey=${MONTH}`);
  const composer = page.getByLabel('Ask the AI assistant');
  await composer.fill('Summarize this month');
  await page.getByRole('button', { name: 'Send question' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Question limit reached' })).toBeVisible();
  await expect(composer).toHaveValue('Summarize this month');
});

/**
 * Conversation switching: saved messages are a cached read keyed by conversation, so only the
 * active conversation's data renders. Each test replaces the beforeEach conversation routes.
 */
test.describe('switching conversations', () => {
  const alpha = { ...savedKnowledge, title: 'Alpha thread' };
  const beta = { ...savedPerformance, title: 'Beta thread' };
  const conversation = (item: typeof alpha | typeof beta, text: string) => ({
    data: {
      context: item.context,
      conversation: item,
      messages: [
        { id: `${item.id}-a`, role: 'assistant', content: text, createdAt: '2026-12-01T00:00:00Z' },
      ],
    },
  });
  const skeleton = (page: import('@playwright/test').Page) =>
    page.getByRole('region', { name: 'AI conversation' }).locator('[class*="shimmer"]');

  test.beforeEach(async ({ page }) => {
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: { data: [alpha, beta] } })
    );
  });

  test('shows a cached conversation without a skeleton and revalidates in the background', async ({
    page,
  }) => {
    let alphaLoads = 0;
    await page.route(`**/api/ai/unified-chat/conversations/knowledge/${alpha.id}`, (route) => {
      alphaLoads += 1;
      return route.fulfill({
        json: conversation(alpha, alphaLoads === 1 ? 'Alpha answer v1' : 'Alpha answer v2'),
      });
    });
    await page.route(`**/api/ai/unified-chat/conversations/performance/${beta.id}`, (route) =>
      route.fulfill({ json: conversation(beta, 'Beta answer') })
    );
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^Alpha thread/ }).click();
    await expect(page.getByText('Alpha answer v1')).toBeVisible();
    await page.getByRole('button', { name: /^Beta thread/ }).click();
    await expect(page.getByText('Beta answer')).toBeVisible();
    await expect(page.getByText('Alpha answer v1')).toHaveCount(0);

    // Hold the revalidation so the cached messages are the only thing on screen.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      `**/api/ai/unified-chat/conversations/knowledge/${alpha.id}`,
      async (route) => {
        await held;
        await route.fulfill({ json: conversation(alpha, 'Alpha answer v2') });
      }
    );
    await page.getByRole('button', { name: /^Alpha thread/ }).click();
    await expect(page.getByText('Alpha answer v1')).toBeVisible();
    await expect(skeleton(page)).toHaveCount(0);
    release();
    await expect(page.getByText('Alpha answer v2')).toBeVisible();
    await expect(page.getByText('Alpha answer v1')).toHaveCount(0);
  });

  test('an uncached conversation clears the old messages and shows only the skeleton', async ({
    page,
  }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/api/ai/unified-chat/conversations/knowledge/${alpha.id}`, (route) =>
      route.fulfill({ json: conversation(alpha, 'Alpha answer') })
    );
    await page.route(
      `**/api/ai/unified-chat/conversations/performance/${beta.id}`,
      async (route) => {
        await held;
        await route.fulfill({ json: conversation(beta, 'Beta answer') });
      }
    );
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^Alpha thread/ }).click();
    await expect(page.getByText('Alpha answer')).toBeVisible();
    await page.getByRole('button', { name: /^Beta thread/ }).click();
    await expect(skeleton(page).first()).toBeVisible();
    await expect(page.getByText('Alpha answer')).toHaveCount(0);
    release();
    await expect(page.getByText('Beta answer')).toBeVisible();
    await expect(skeleton(page)).toHaveCount(0);
  });

  test('a late response for the previous conversation does not replace the active one', async ({
    page,
  }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let served = () => {};
    const lateServed = new Promise<void>((resolve) => {
      served = resolve;
    });
    await page.route(
      `**/api/ai/unified-chat/conversations/knowledge/${alpha.id}`,
      async (route) => {
        await held;
        // A superseded request may already be aborted; fulfilling it then throws, which is fine.
        await route.fulfill({ json: conversation(alpha, 'Alpha late answer') }).catch(() => {});
        served();
      }
    );
    await page.route(`**/api/ai/unified-chat/conversations/performance/${beta.id}`, (route) =>
      route.fulfill({ json: conversation(beta, 'Beta answer') })
    );
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^Alpha thread/ }).click();
    await page.getByRole('button', { name: /^Beta thread/ }).click();
    await expect(page.getByText('Beta answer')).toBeVisible();
    release();
    await lateServed;
    await expect(page.getByText('Alpha late answer')).toHaveCount(0);
    await expect(page.getByText('Beta answer')).toBeVisible();
  });

  test('starting a new chat while a conversation loads shows the empty state', async ({ page }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let served = () => {};
    const lateServed = new Promise<void>((resolve) => {
      served = resolve;
    });
    await page.route(
      `**/api/ai/unified-chat/conversations/knowledge/${alpha.id}`,
      async (route) => {
        await held;
        // A superseded request may already be aborted; fulfilling it then throws, which is fine.
        await route.fulfill({ json: conversation(alpha, 'Alpha late answer') }).catch(() => {});
        served();
      }
    );
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^Alpha thread/ }).click();
    await expect(skeleton(page).first()).toBeVisible();
    await page.getByRole('button', { name: 'New conversation' }).click();
    await expect(page.getByRole('heading', { name: 'What can I help with?' })).toBeVisible();
    release();
    await lateServed;
    await expect(page.getByText('Alpha late answer')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'What can I help with?' })).toBeVisible();
  });
});
