import type { Page } from '@playwright/test';
import { owned } from './ai-chat-owner';
import { expect, test } from './fixtures';

// ui-mocked: proves how MarkdownContent renders AI answers in real screens, not the API.

const thread = {
  id: '44444444-4444-4444-8444-444444444444',
  context: 'unified',
  title: 'Leave policy overview',
  updatedAt: '2026-12-10T00:00:00.000Z',
};

const answer = [
  '# Leave policy overview',
  '',
  'Full-time staff accrue **20 days** of annual leave a year, and unused days carry over [1]. Part-time staff accrue *pro rata*. The old ~~10-day cap~~ no longer applies.',
  '',
  '## How to request leave',
  '',
  '1. Open the leave form in the portal.',
  '2. Pick the dates and the leave type:',
  '   - Annual leave',
  '   - Sick leave, with a medical certificate after `2` days',
  '3. Submit it for manager approval.',
  '',
  '### Entitlements',
  '',
  '| Leave type | Days per year | Needs approval |',
  '| :--- | ---: | :---: |',
  '| Annual | 20 | Yes |',
  '| Sick | 10 | No |',
  '| Long service | 60 after 10 years | Yes |',
  '',
  '- [x] Read the policy',
  '- [ ] Book your leave',
  '',
  '```',
  'Leave balance = accrued - taken + carried over',
  '```',
  '',
  '> Managers must respond within five business days.',
  '',
  '---',
  '',
  'See the [full policy](https://example.com/leave-policy) or [your requests](/leave). ![chart](https://tracker.example/pixel.png)',
  '',
  'Blocked links stay text: [sign out](/auth/sign-out) and [run script](javascript:alert(1)).',
].join('\n');

// Only the subset the old parser supported, as saved summaries contain.
const summaryMarkdown = [
  '## Overall themes',
  '',
  'Most teammates focused on **client follow-ups** and `CRM` hygiene this month.',
  '',
  '- Faster response times on support tickets',
  '- More consistent weekly planning',
  '',
  '### Risks',
  '',
  '> Two teammates flagged workload as a concern.',
].join('\n');

test.describe.configure({ timeout: 180_000 });

async function signIn(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.addInitScript((selectedTheme) => {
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
    localStorage.setItem('theme', selectedTheme);
  }, theme);
}

async function expectNoPageOverflow(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
    false
  );
}

for (const theme of ['light', 'dark'] as const) {
  test(`renders a markdown answer in the AI chat (${theme})`, async ({ page, capture }) => {
    await signIn(page, theme);
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: owned({ data: [thread] }) })
    );
    await page.route(`**/api/ai/unified-chat/conversations/unified/${thread.id}*`, (route) =>
      route.fulfill({
        json: owned({
          data: {
            context: 'unified',
            conversation: thread,
            messages: [
              {
                id: 'q1',
                role: 'user',
                content: 'Summarize the leave policy',
                createdAt: '2026-12-10T00:00:00.000Z',
              },
              {
                id: 'a1',
                role: 'assistant',
                context: 'knowledge',
                content: answer,
                // A link is live only when its URL is in a source of the turn (D12/D13), and a
                // validated `[1]` is a chip, not literal text.
                answerVersion: 2,
                validCitations: [1],
                sources: [
                  {
                    n: 1,
                    kind: 'knowledge',
                    sourceId: '55555555-5555-4555-8555-555555555555',
                    title: 'https://example.com/leave-policy',
                    locator: 'Leave',
                  },
                ],
                createdAt: '2026-12-10T00:00:01.000Z',
              },
            ],
          },
        }),
      })
    );

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/ai-chat');
      await expect(page.locator('html')).toHaveClass(new RegExp(theme));
      if (width < 1024) {
        await page.getByRole('button', { name: 'Show conversation history' }).click();
      }
      const history = page.getByRole('complementary', { name: 'Conversation history' });
      await history.getByRole('button', { name: /^Leave policy overview/ }).click();

      const conversation = page.getByRole('region', { name: 'AI conversation' });
      await expect(
        conversation.getByRole('heading', { level: 1, name: 'Leave policy overview' })
      ).toBeVisible();
      await expect(conversation.getByRole('columnheader', { name: 'Days per year' })).toBeVisible();
      await expect(conversation.locator('ol > li')).toHaveCount(3);
      await expect(conversation.locator('ol li > ul > li')).toHaveCount(2);
      await expect(conversation.locator('pre')).toContainText('Leave balance');
      await expect(conversation.locator('blockquote')).toContainText('five business days');
      await expect(conversation.getByText(/unused days carry over/)).toBeVisible();
      await expect(conversation.getByRole('button', { name: /^Source 1/ })).toBeVisible();
      const external = conversation.getByRole('link', { name: 'full policy' });
      await expect(external).toHaveAttribute('target', '_blank');
      await expect(external).toHaveAttribute('rel', 'noopener noreferrer');
      // Only a URL that a source names is live: an internal path the model wrote is plain text.
      await expect(conversation.getByRole('link', { name: 'your requests' })).toHaveCount(0);
      await expect(conversation.getByText('your requests', { exact: true })).toBeVisible();
      await expect(conversation.locator('img')).toHaveCount(0);
      for (const blocked of ['sign out', 'run script']) {
        await expect(conversation.getByRole('link', { name: blocked })).toHaveCount(0);
        await expect(conversation.getByText(blocked, { exact: true })).toBeVisible();
      }

      // The conversation scrolls inside its own pane, so capture its top and its bottom.
      await conversation.locator('h1').scrollIntoViewIfNeeded();
      await capture(`ai-markdown-chat-${theme}-${width}-top`);
      // The blocked links are the answer's last line, so this shows the table, tasks, code,
      // quote, rule, allowed links and blocked links.
      await conversation.getByText('run script', { exact: true }).scrollIntoViewIfNeeded();
      await capture(`ai-markdown-chat-${theme}-${width}`);
      await expectNoPageOverflow(page);
    }
  });
}

test('keeps a saved evaluation summary readable (5% reflection review)', async ({
  page,
  capture,
}) => {
  await signIn(page, 'light');
  await page.route('**/api/performance/**', (route) => route.fulfill({ json: { data: [] } }));
  await page.route('**/api/performance/evaluation-summaries?**', (route) =>
    route.fulfill({
      json: {
        data: {
          summary: {
            evaluationKind: 'five_percent',
            periodKey: '2026-12',
            summaryMarkdown,
            totalSubmissionsAnalyzed: 6,
            sentimentDistribution: null,
            sourceSnapshotHash: 'hash',
            generatedAt: '2026-12-10T00:00:00.000Z',
            generatedBy: null,
            isStale: false,
          },
          totalSubmissionsAnalyzed: 6,
          hasSourceData: true,
        },
      },
    })
  );

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/admin/performance/monthly-self-evaluations?tab=five-percent');
    await page.getByRole('button', { name: 'View AI Summary' }).click({ timeout: 90_000 });
    await expect(page.getByRole('heading', { level: 2, name: 'Overall themes' })).toBeVisible();
    await expect(page.getByText('client follow-ups')).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'Faster response' })).toBeVisible();
    await expect(page.locator('blockquote')).toContainText('workload');
    await capture(`ai-markdown-summary-light-${width}`);
    await expectNoPageOverflow(page);
  }
});
