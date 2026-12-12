import { owned } from './ai-chat-owner';
import { encodeStreamEvent } from '../apps/web/src/lib/ai/rag/stream-events';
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
      json: owned({ data: [savedKnowledge, savedPerformance] }),
    })
  );
  await page.route('**/api/ai/unified-chat/conversations/performance/**', (route) =>
    route.fulfill({
      json: owned({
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
      }),
    })
  );
  await page.route('**/api/ai/unified-chat/conversations/knowledge/**', (route) =>
    route.fulfill({
      json: owned({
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
      }),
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

test('opens a saved reflection read-only and continues it in a new unified chat', async ({
  page,
}) => {
  let body: Record<string, unknown> | null = null;
  const threadId = '33333333-3333-4333-8333-333333333333';
  const turnId = '44444444-4444-4444-8444-444444444444';
  await page.route('**/api/ai/unified-chat/conversations/performance/**', (route) =>
    route.fulfill({
      json: owned({
        data: {
          context: 'performance',
          conversation: savedPerformance,
          messages: [
            { id: 'q1', role: 'user', content: 'Who is pending?' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'One teammate is pending.',
              status: 'complete',
            },
          ],
        },
      }),
    })
  );
  await page.route('**/api/ai/unified-chat', async (route) => {
    body = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: [
        encodeStreamEvent({ type: 'meta', threadId, turnId }),
        encodeStreamEvent({ type: 'delta', text: 'A teammate submitted today.' }),
        encodeStreamEvent({ type: 'citations-final', valid: [], removed: [] }),
        encodeStreamEvent({ type: 'done', threadId, turnId, usesBsb: false }),
      ].join(''),
    });
  });
  await page.goto('/ai-chat');
  await page.getByRole('button', { name: /^Reflection trends/ }).click();
  await expect(page.getByText('One teammate is pending.')).toBeVisible();
  // A pre-unified conversation has no thread id the unified route would accept: no composer.
  await expect(page.getByLabel('Ask the AI assistant')).toBeHidden();
  await page.getByRole('button', { name: 'Continue in a new chat' }).click();
  await page.getByLabel('Ask the AI assistant').fill('Any update?');
  await page.getByRole('button', { name: 'Send question' }).click();
  await expect(page.getByText('A teammate submitted today.').first()).toBeVisible();
  expect(body).toMatchObject({
    context: 'performance',
    scopeHint: 'performance',
    periodKey: MONTH,
    monthsBack: 3,
    message: 'Any update?',
  });
  expect(body).not.toHaveProperty('conversationId');
  expect(body).not.toHaveProperty('threadId');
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
    route.fulfill({ json: owned({ data: [savedKnowledge, { ...savedPerformance, title }] }) })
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
  // The fake server persists the follow-up when it streams the answer (see the test above).
  let persisted = false;
  await page.route('**/api/ai/unified-chat/conversations', (route) =>
    route.fulfill({ json: owned({ data: [thread, savedKnowledge] }) })
  );
  await page.route(`**/api/ai/unified-chat/conversations/unified/${thread.id}*`, (route) =>
    route.fulfill({
      json: owned({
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
            ...(persisted
              ? [
                  { id: 't2:question', role: 'user', content: 'And after that?' },
                  { id: 't2:answer', role: 'assistant', content: 'Follow-up answer.' },
                ]
              : []),
          ],
        },
      }),
    })
  );
  await page.route('**/api/ai/unified-chat', async (route) => {
    body = route.request().postDataJSON() as Record<string, unknown>;
    persisted = true;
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
  await expect(page.getByText('Follow-up answer.').first()).toBeVisible();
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
      route.fulfill({ json: owned({ data: [alpha, beta] }) })
    );
  });

  test('shows a cached conversation without a skeleton and revalidates in the background', async ({
    page,
  }) => {
    let alphaLoads = 0;
    await page.route(`**/api/ai/unified-chat/conversations/knowledge/${alpha.id}`, (route) => {
      alphaLoads += 1;
      return route.fulfill({
        json: owned(conversation(alpha, alphaLoads === 1 ? 'Alpha answer v1' : 'Alpha answer v2')),
      });
    });
    await page.route(`**/api/ai/unified-chat/conversations/performance/${beta.id}`, (route) =>
      route.fulfill({ json: owned(conversation(beta, 'Beta answer')) })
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
        await route.fulfill({ json: owned(conversation(alpha, 'Alpha answer v2')) });
      }
    );
    const revalidation = page.waitForRequest((request) =>
      request.url().endsWith(`/conversations/knowledge/${alpha.id}`)
    );
    await page.getByRole('button', { name: /^Alpha thread/ }).click();
    // The revalidation is on the wire (and held) while the cached messages are on screen.
    await revalidation;
    await expect(page.getByText('Alpha answer v1')).toBeVisible();
    await expect(skeleton(page)).toHaveCount(0);
    const revalidated = page.waitForResponse((response) =>
      response.url().endsWith(`/conversations/knowledge/${alpha.id}`)
    );
    release();
    await revalidated;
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
      route.fulfill({ json: owned(conversation(alpha, 'Alpha answer')) })
    );
    await page.route(
      `**/api/ai/unified-chat/conversations/performance/${beta.id}`,
      async (route) => {
        await held;
        await route.fulfill({ json: owned(conversation(beta, 'Beta answer')) });
      }
    );
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^Alpha thread/ }).click();
    await expect(page.getByText('Alpha answer')).toBeVisible();
    const betaRead = page.waitForRequest((request) =>
      request.url().endsWith(`/conversations/performance/${beta.id}`)
    );
    await page.getByRole('button', { name: /^Beta thread/ }).click();
    await betaRead;
    await expect(skeleton(page).first()).toBeVisible();
    await expect(page.getByText('Alpha answer')).toHaveCount(0);
    const betaLoaded = page.waitForResponse((response) =>
      response.url().endsWith(`/conversations/performance/${beta.id}`)
    );
    release();
    await betaLoaded;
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
        await route
          .fulfill({ json: owned(conversation(alpha, 'Alpha late answer')) })
          .catch(() => {});
        served();
      }
    );
    await page.route(`**/api/ai/unified-chat/conversations/performance/${beta.id}`, (route) =>
      route.fulfill({ json: owned(conversation(beta, 'Beta answer')) })
    );
    await page.goto('/ai-chat');
    const alphaRead = page.waitForRequest((request) =>
      request.url().endsWith(`/conversations/knowledge/${alpha.id}`)
    );
    await page.getByRole('button', { name: /^Alpha thread/ }).click();
    await alphaRead;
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
        await route
          .fulfill({ json: owned(conversation(alpha, 'Alpha late answer')) })
          .catch(() => {});
        served();
      }
    );
    await page.goto('/ai-chat');
    const alphaRead = page.waitForRequest((request) =>
      request.url().endsWith(`/conversations/knowledge/${alpha.id}`)
    );
    await page.getByRole('button', { name: /^Alpha thread/ }).click();
    await alphaRead;
    await expect(skeleton(page).first()).toBeVisible();
    await page.getByRole('button', { name: 'New conversation' }).click();
    await expect(page.getByRole('heading', { name: 'What can I help with?' })).toBeVisible();
    release();
    await lateServed;
    await expect(page.getByText('Alpha late answer')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'What can I help with?' })).toBeVisible();
  });

  test('a held history read cannot drop the latest streamed turn', async ({ page }) => {
    const thread = { ...savedKnowledge, id: '44444444-4444-4444-8444-444444444444' };
    const turns = [
      { question: 'First question', answer: 'Answer one.' },
      { question: 'Second question', answer: 'Answer two.' },
    ];
    const persisted = (count: number) =>
      turns.slice(0, count).flatMap((turn, index) => [
        { id: `s-u${index}`, role: 'user', content: turn.question },
        { id: `s-a${index}`, role: 'assistant', content: turn.answer, status: 'complete' },
      ]);
    // Every history read is held until the test releases it with the rows the server has by then.
    const reads: Array<{ release: (rows: number) => void; done: Promise<void> }> = [];
    await page.route(`**/api/ai/unified-chat/conversations/unified/${thread.id}*`, (route) => {
      let release: (rows: number) => void = () => {};
      const gate = new Promise<number>((resolve) => {
        release = resolve;
      });
      let finished: () => void = () => {};
      const done = new Promise<void>((resolve) => {
        finished = resolve;
      });
      reads.push({ release: (rows) => release(rows), done });
      return gate.then(async (rows) => {
        // A superseded read may already be aborted; fulfilling it then throws, which is fine.
        await route
          .fulfill({
            json: owned({
              data: { context: 'unified', conversation: thread, messages: persisted(rows) },
            }),
          })
          .catch(() => {});
        finished();
      });
    });
    let sent = 0;
    await page.route('**/api/ai/unified-chat', async (route) => {
      const turn = turns[sent];
      sent += 1;
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: `${[
          'data: {"type":"unified_context","context":"knowledge"}',
          `data: {"type":"unified_conversation","id":"${thread.id}","context":"unified"}`,
          `data: {"type":"content","text":"${turn?.answer ?? ''}"}`,
          `data: {"type":"done","threadId":"${thread.id}","conversationId":"${thread.id}","context":"unified"}`,
        ].join('\n\n')}\n\n`,
      });
    });
    await page.goto('/ai-chat');
    const conversation = page.getByRole('region', { name: 'AI conversation' });
    const ask = async (text: string) => {
      await page.getByLabel('Ask the AI assistant').fill(text);
      await page.getByRole('button', { name: 'Send question' }).click();
    };

    await ask(turns[0]?.question ?? '');
    await expect(conversation.getByText('Answer one.')).toBeVisible();
    // The history read for the new thread is on the wire and held.
    await expect.poll(() => reads.length).toBeGreaterThan(0);
    const readsBeforeSecondSend = reads.length;

    await ask(turns[1]?.question ?? '');
    await expect(conversation.getByText('Answer two.')).toBeVisible();
    // The read started after the second save is held too.
    await expect.poll(() => reads.length).toBeGreaterThan(readsBeforeSecondSend);

    // Older reads answer first with only turn 1 persisted: they must not erase turn 2.
    for (const read of reads.slice(0, readsBeforeSecondSend)) read.release(1);
    await Promise.all(reads.slice(0, readsBeforeSecondSend).map((read) => read.done));
    await expect(conversation.getByText('Answer one.')).toHaveCount(1);
    await expect(conversation.getByText('Answer two.')).toHaveCount(1);

    // The newest read carries both turns; both stay, once each.
    const newest = reads.slice(readsBeforeSecondSend);
    for (const read of newest) read.release(2);
    await Promise.all(newest.map((read) => read.done));
    await expect(conversation.getByText('Answer one.')).toHaveCount(1);
    await expect(conversation.getByText('Answer two.')).toHaveCount(1);
    await expect(conversation.getByText('Second question')).toHaveCount(1);
  });

  test('a Business Second Brain thread is re-read, not shown from the cache, when reopened', async ({
    page,
  }) => {
    const bsbThread = {
      id: '55555555-5555-4555-8555-555555555555',
      context: 'unified',
      title: 'Meeting thread',
      updatedAt: '2026-12-04T00:00:00.000Z',
    };
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: owned({ data: [bsbThread, alpha] }) })
    );
    await page.route(`**/api/ai/unified-chat/conversations/knowledge/${alpha.id}`, (route) =>
      route.fulfill({ json: owned(conversation(alpha, 'Alpha answer')) })
    );
    let reads = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      `**/api/ai/unified-chat/conversations/unified/${bsbThread.id}*`,
      async (route) => {
        reads += 1;
        const first = reads === 1;
        if (!first) await held;
        await route.fulfill({
          json: owned({
            data: {
              context: 'unified',
              conversation: bsbThread,
              messages: [
                {
                  id: `bsb-${reads}`,
                  role: 'assistant',
                  context: first ? 'bsb' : 'combined',
                  content: first ? 'Confidential BSB excerpt' : 'Access to this source was removed',
                  redacted: !first,
                  createdAt: '2026-12-04T00:00:00Z',
                },
              ],
            },
          }),
        });
      }
    );
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^Meeting thread/ }).click();
    await expect(page.getByText('Confidential BSB excerpt')).toBeVisible();
    await page.getByRole('button', { name: /^Alpha thread/ }).click();
    await expect(page.getByText('Alpha answer')).toBeVisible();

    // Coming back must not render the old excerpt while access is rechecked.
    const reread = page.waitForRequest((request) =>
      request.url().includes(`/conversations/unified/${bsbThread.id}`)
    );
    await page.getByRole('button', { name: /^Meeting thread/ }).click();
    await reread;
    await expect(page.getByText('Confidential BSB excerpt')).toHaveCount(0);
    await expect(skeleton(page).first()).toBeVisible();
    const answered = page.waitForResponse((response) =>
      response.url().includes(`/conversations/unified/${bsbThread.id}`)
    );
    release();
    await answered;
    await expect(page.getByText('Confidential BSB excerpt')).toHaveCount(0);
    expect(reads).toBe(2);
  });

  test('picking the open Business Second Brain thread again hides its excerpt during the recheck', async ({
    page,
  }) => {
    const bsbThread = {
      id: '66666666-6666-4666-8666-666666666667',
      context: 'unified',
      title: 'Meeting thread',
      updatedAt: '2026-12-04T00:00:00.000Z',
    };
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: owned({ data: [bsbThread, alpha] }) })
    );
    let reads = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      `**/api/ai/unified-chat/conversations/unified/${bsbThread.id}*`,
      async (route) => {
        reads += 1;
        const first = reads === 1;
        if (!first) await held;
        await route.fulfill({
          json: owned({
            data: {
              context: 'unified',
              conversation: bsbThread,
              messages: [
                {
                  id: `bsb-${reads}`,
                  role: 'assistant',
                  context: first ? 'bsb' : 'combined',
                  content: first ? 'Confidential BSB excerpt' : 'Access to this source was removed',
                  redacted: !first,
                  createdAt: '2026-12-04T00:00:00Z',
                },
              ],
            },
          }),
        });
      }
    );
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^Meeting thread/ }).click();
    await expect(page.getByText('Confidential BSB excerpt')).toBeVisible();

    // Clicking the row that is already open re-reads it; the old excerpt must not stay on screen.
    const reread = page.waitForRequest((request) =>
      request.url().includes(`/conversations/unified/${bsbThread.id}`)
    );
    await page.getByRole('button', { name: /^Meeting thread/ }).click();
    await reread;
    await expect(page.getByText('Confidential BSB excerpt')).toHaveCount(0);
    await expect(skeleton(page).first()).toBeVisible();
    const answered = page.waitForResponse((response) =>
      response.url().includes(`/conversations/unified/${bsbThread.id}`)
    );
    release();
    await answered;
    await expect(page.getByText('Confidential BSB excerpt')).toHaveCount(0);
    expect(reads).toBe(2);
  });
});
