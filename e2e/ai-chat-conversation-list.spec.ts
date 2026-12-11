import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * ui-mocked: optimistic rename/delete on the conversation list. The fake server only "commits" a
 * DELETE when its (delayed) response is released, so a list refetch that started before a later
 * DELETE committed would return that conversation again. Neither may ever reappear in the DOM.
 */
const conversation = (name: string) => ({
  id: `${name.charCodeAt(0).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`,
  context: 'unified' as const,
  title: `${name} thread`,
  updatedAt: '2026-12-02T00:00:00.000Z',
});
const alpha = conversation('Alpha');
const beta = conversation('Beta');
const gamma = conversation('Gamma');

type Deferred = { promise: Promise<void>; release: () => void };
function deferred(): Deferred {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function setup(page: Page, behaviour: Record<string, { gate: Deferred; status: number }>) {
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
  const committed = new Set<string>();
  const state = { listRequests: 0 };
  await page.route('**/api/ai/unified-chat/conversations', (route) => {
    state.listRequests += 1;
    return route.fulfill({
      json: { data: [alpha, beta, gamma].filter((item) => !committed.has(item.id)) },
    });
  });
  for (const item of [alpha, beta, gamma]) {
    await page.route(`**/api/ai/unified-chat/conversations/unified/${item.id}`, async (route) => {
      const plan = behaviour[item.id];
      if (route.request().method() !== 'DELETE' || !plan) {
        return route.fulfill({
          json: { data: { context: 'unified', conversation: item, messages: [] } },
        });
      }
      await plan.gate.promise;
      if (plan.status < 400) committed.add(item.id);
      return route.fulfill(
        plan.status < 400
          ? { status: plan.status, body: '' }
          : { status: plan.status, json: { error: 'Delete failed' } }
      );
    });
  }
  return state;
}

/** Records every moment a conversation that left the list is rendered again. */
async function watchForReappearing(page: Page) {
  await page.evaluate(() => {
    const aside = document.querySelector('aside[aria-label="Conversation history"]');
    const w = window as unknown as { __reappeared: string[] };
    w.__reappeared = [];
    const names = ['Alpha', 'Beta', 'Gamma'];
    const gone = new Set<string>();
    const check = () => {
      const labels = [...(aside?.querySelectorAll('button') ?? [])].map((b) => b.textContent ?? '');
      for (const name of names) {
        const present = labels.some((label) => label.startsWith(`${name} thread`));
        if (!present) gone.add(name);
        else if (gone.has(name)) w.__reappeared.push(name);
      }
    };
    check();
    new MutationObserver(check).observe(aside as Node, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
}

const reappeared = (page: Page) =>
  page.evaluate(() => (window as unknown as { __reappeared: string[] }).__reappeared);

async function deleteViaMenu(page: Page, title: string) {
  await page.getByRole('button', { name: `Actions for ${title}` }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
}

test.describe('conversation list mutations', () => {
  test.use({
    allowedResponses: [[/^500 DELETE \/api\/ai\/unified-chat\/conversations\//], { scope: 'test' }],
  });

  test('two quick deletes with delayed responses never bring either conversation back', async ({
    page,
  }) => {
    const gates = { alpha: deferred(), beta: deferred() };
    const state = await setup(page, {
      [alpha.id]: { gate: gates.alpha, status: 204 },
      [beta.id]: { gate: gates.beta, status: 204 },
    });
    await page.goto('/ai-chat');
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    await expect(history.getByRole('button', { name: /^Gamma thread/ })).toBeVisible();
    await watchForReappearing(page);

    await deleteViaMenu(page, 'Alpha thread');
    await deleteViaMenu(page, 'Beta thread');
    await expect(history.getByRole('button', { name: /^Alpha thread/ })).toHaveCount(0);
    await expect(history.getByRole('button', { name: /^Beta thread/ })).toHaveCount(0);
    const requestsBeforeSettling = state.listRequests;

    // Alpha commits first while Beta's DELETE is still in flight. A list refetch now would
    // return Beta, because the fake server has not committed Beta's delete yet.
    gates.alpha.release();
    // A later request on the wire proves Alpha's response was handled before Beta is released.
    const marker = page
      .waitForRequest(/\/conversations\/unified\/.*/, { timeout: 15_000 })
      .catch(() => null);
    await history.getByRole('button', { name: /^Gamma thread/ }).click();
    await marker;
    expect(state.listRequests).toBe(requestsBeforeSettling);

    gates.beta.release();
    // After the last delete settles the list is reconciled once with the server.
    await expect.poll(() => state.listRequests).toBeGreaterThan(requestsBeforeSettling);
    await expect(history.getByRole('button', { name: /^Gamma thread/ })).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expect(history.getByRole('button', { name: /^(Alpha|Beta) thread/ })).toHaveCount(0);
    expect(await reappeared(page)).toEqual([]);
  });

  test('a failed delete returns only that conversation while another delete succeeds', async ({
    page,
  }) => {
    const gates = { alpha: deferred(), beta: deferred() };
    await setup(page, {
      [alpha.id]: { gate: gates.alpha, status: 500 },
      [beta.id]: { gate: gates.beta, status: 204 },
    });
    await page.goto('/ai-chat');
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    await expect(history.getByRole('button', { name: /^Gamma thread/ })).toBeVisible();
    await deleteViaMenu(page, 'Alpha thread');
    await deleteViaMenu(page, 'Beta thread');
    gates.alpha.release();
    await expect(page.getByRole('alert').filter({ hasText: 'Could not delete' })).toBeVisible();
    // Alpha is back in its place; Beta, whose delete is still in flight, is not resurrected.
    await expect(history.getByRole('button', { name: /^Alpha thread/ })).toBeVisible();
    await expect(history.getByRole('button', { name: /^Beta thread/ })).toHaveCount(0);
    gates.beta.release();
    await expect(history.getByRole('button', { name: /^Beta thread/ })).toHaveCount(0);
    await expect(history.getByRole('button', { name: /^Alpha thread/ })).toBeVisible();
    await expect(history.getByRole('button', { name: /^Gamma thread/ })).toBeVisible();
  });

  test('deleting the open conversation starts a new chat', async ({ page }) => {
    const gate = deferred();
    gate.release();
    await setup(page, { [alpha.id]: { gate, status: 204 } });
    await page.goto('/ai-chat');
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    await history.getByRole('button', { name: /^Alpha thread/ }).click();
    await deleteViaMenu(page, 'Alpha thread');
    await expect(history.getByRole('button', { name: /^Alpha thread/ })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'What can I help with?' })).toBeVisible();
  });
});
