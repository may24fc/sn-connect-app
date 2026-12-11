import type { Route } from '@playwright/test';
import { expect, test } from './fixtures';

// Regression spec for concurrent optimistic deletes (docs/apps/web/architecture/optimistic-ui.md,
// "Standard mutation contract"). Two deletes are started back to back while their DELETE
// responses are held. The first is released before the second. A MutationObserver in the page
// records, after every DOM change, which deleted titles are rendered. A deleted notification
// must never reappear, and the list must not be refetched until both deletes have settled.

const notifications = [
  { id: 'notification-a', title: 'Concurrent delete A' },
  { id: 'notification-b', title: 'Concurrent delete B' },
  { id: 'notification-c', title: 'Kept notification C' },
];

function record(id: string, title: string) {
  return {
    id,
    user_id: 'emp-1',
    type: 'system',
    title,
    message: 'Concurrency check',
    link: null,
    is_read: false,
    read_at: null,
    metadata: {},
    created_at: '2026-12-10T00:00:00.000Z',
    expires_at: null,
  };
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`two quick notification deletes never reappear at ${viewport.width}px`, async ({
    page,
    capture,
  }) => {
    // The first visit compiles /notifications in `next dev`.
    test.setTimeout(300_000);
    await page.setViewportSize(viewport);
    await page.addInitScript(() => {
      localStorage.setItem(
        'auth_user',
        JSON.stringify({
          id: 'emp-1',
          name: 'Sample Employee',
          email: 'employee@example.com',
          role: 'employee',
          isOnboardingComplete: true,
        })
      );
    });

    let server = [...notifications];
    const events: Array<string> = [];
    const heldDeletes = new Map<string, Route>();

    await page.route('**/api/notifications?*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'DELETE') {
        const id = url.searchParams.get('id') ?? '';
        events.push(`delete-sent:${id}`);
        heldDeletes.set(id, route);
        return;
      }
      events.push('list-get');
      await route.fulfill({
        json: {
          data: server.map((item) => record(item.id, item.title)),
          unreadCount: server.length,
          pagination: { page: 1, pageSize: 20, total: server.length, totalPages: 1 },
        },
      });
    });

    async function release(id: string) {
      await expect.poll(() => heldDeletes.has(id)).toBe(true);
      server = server.filter((item) => item.id !== id);
      events.push(`delete-done:${id}`);
      const received = page.waitForResponse(
        (response) => response.request().method() === 'DELETE' && response.url().includes(id)
      );
      await heldDeletes.get(id)?.fulfill({ json: { success: true } });
      await received;
      // Let the client run the mutation's settle callbacks (and, before the fix, the refetch
      // they started) before the next step.
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      );
    }

    await page.goto('/notifications', { timeout: 180_000 });
    for (const item of notifications) {
      await expect(page.getByText(item.title, { exact: true })).toBeVisible({ timeout: 90_000 });
    }

    // Record, after every DOM change, whether each deleted title is rendered.
    await page.evaluate(
      (titles) => {
        const w = window as unknown as { __presence: Array<Array<boolean>> };
        w.__presence = [];
        const snapshot = () => {
          const text = document.body.textContent ?? '';
          w.__presence.push(titles.map((title) => text.includes(title)));
        };
        new MutationObserver(snapshot).observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
        });
      },
      [notifications[0].title, notifications[1].title]
    );

    for (const item of notifications.slice(0, 2)) {
      const row = page.locator('.group', { hasText: item.title });
      await row.hover();
      await row.getByRole('button', { name: 'Delete notification' }).click();
      await expect(page.getByText(item.title, { exact: true })).toHaveCount(0);
    }

    await release('notification-a');
    // A has settled while B is still pending: B must stay hidden.
    await expect(page.getByText(notifications[1].title, { exact: true })).toHaveCount(0);

    await release('notification-b');
    // The last delete to settle reconciles the list.
    await expect
      .poll(() => events.slice(events.indexOf('delete-done:notification-b')).includes('list-get'))
      .toBe(true);
    await expect(page.getByText(notifications[2].title, { exact: true })).toBeVisible();

    const between = events.slice(
      events.indexOf('delete-done:notification-a'),
      events.indexOf('delete-done:notification-b')
    );
    expect(between, 'no list refetch while a delete is still pending').not.toContain('list-get');

    const presence = await page.evaluate(
      () => (window as unknown as { __presence: Array<Array<boolean>> }).__presence
    );
    for (const [index, item] of notifications.slice(0, 2).entries()) {
      const firstGone = presence.findIndex((row) => !row[index]);
      expect(firstGone, `${item.title} was removed`).toBeGreaterThanOrEqual(0);
      expect(
        presence.slice(firstGone).some((row) => row[index]),
        `${item.title} reappeared after it was deleted`
      ).toBe(false);
    }
    await capture(`optimistic-concurrent-deletes-${viewport.width}`);
  });
}
