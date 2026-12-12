import type { Page } from '@playwright/test';
import { owned } from './ai-chat-owner';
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
  // Resolves when the DELETE for a conversation has reached the (held) route handler.
  const startedDeletes = new Map<string, () => void>();
  const deleteStarted = new Map<string, Promise<void>>();
  for (const item of [alpha, beta, gamma]) {
    deleteStarted.set(
      item.id,
      new Promise<void>((resolve) => {
        startedDeletes.set(item.id, resolve);
      })
    );
  }
  const state = {
    listRequests: 0,
    deleteStarted: (id: string) => deleteStarted.get(id) ?? Promise.resolve(),
  };
  await page.route('**/api/ai/unified-chat/conversations', (route) => {
    state.listRequests += 1;
    return route.fulfill({
      json: owned({ data: [alpha, beta, gamma].filter((item) => !committed.has(item.id)) }),
    });
  });
  for (const item of [alpha, beta, gamma]) {
    await page.route(`**/api/ai/unified-chat/conversations/unified/${item.id}*`, async (route) => {
      const plan = behaviour[item.id];
      if (route.request().method() !== 'DELETE' || !plan) {
        return route.fulfill({
          json: owned({
            data: {
              context: 'unified',
              conversation: item,
              messages: [
                { id: `${item.id}-q`, role: 'user', content: `Question in ${item.title}` },
                { id: `${item.id}-a`, role: 'assistant', content: `Answer in ${item.title}` },
              ],
            },
          }),
        });
      }
      startedDeletes.get(item.id)?.();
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
    // Both DELETEs must be on the wire (and held) before anything is released.
    await Promise.all([state.deleteStarted(alpha.id), state.deleteStarted(beta.id)]);
    await expect(history.getByRole('button', { name: /^Alpha thread/ })).toHaveCount(0);
    await expect(history.getByRole('button', { name: /^Beta thread/ })).toHaveCount(0);
    const requestsBeforeSettling = state.listRequests;

    // Alpha commits first while Beta's DELETE is still in flight. A list refetch now would
    // return Beta, because the fake server has not committed Beta's delete yet.
    const alphaDeleted = page.waitForResponse(
      (response) =>
        response.request().method() === 'DELETE' && response.url().includes(`/unified/${alpha.id}`)
    );
    gates.alpha.release();
    await alphaDeleted;
    // The response is complete; a later request on the wire proves it was handled before Beta is
    // released.
    const marker = page.waitForResponse(
      (response) =>
        response.url().includes('/conversations/unified/') && response.request().method() === 'GET'
    );
    await history.getByRole('button', { name: /^Gamma thread/ }).click();
    await marker;
    expect(state.listRequests).toBe(requestsBeforeSettling);

    // After the last delete settles the list is reconciled once with the server: wait for that
    // list GET to complete instead of for network idle.
    const reconciled = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        response.url().endsWith('/unified-chat/conversations')
    );
    gates.beta.release();
    await reconciled;
    expect(state.listRequests).toBeGreaterThan(requestsBeforeSettling);
    await expect(history.getByRole('button', { name: /^Gamma thread/ })).toBeVisible();
    await expect(history.getByRole('button', { name: /^(Alpha|Beta) thread/ })).toHaveCount(0);
    expect(await reappeared(page)).toEqual([]);
  });

  test('a failed delete returns only that conversation while another delete succeeds', async ({
    page,
  }) => {
    const gates = { alpha: deferred(), beta: deferred() };
    const state = await setup(page, {
      [alpha.id]: { gate: gates.alpha, status: 500 },
      [beta.id]: { gate: gates.beta, status: 204 },
    });
    await page.goto('/ai-chat');
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    await expect(history.getByRole('button', { name: /^Gamma thread/ })).toBeVisible();
    await deleteViaMenu(page, 'Alpha thread');
    await deleteViaMenu(page, 'Beta thread');
    await Promise.all([state.deleteStarted(alpha.id), state.deleteStarted(beta.id)]);
    gates.alpha.release();
    await expect(page.getByRole('alert').filter({ hasText: 'Could not delete' })).toBeVisible();
    // Alpha is back in its place; Beta, whose delete is still in flight, is not resurrected.
    await expect(history.getByRole('button', { name: /^Alpha thread/ })).toBeVisible();
    await expect(history.getByRole('button', { name: /^Beta thread/ })).toHaveCount(0);
    // Synchronize on mutation settlement: the list GET that follows the last DELETE.
    const reconciled = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        response.url().endsWith('/unified-chat/conversations')
    );
    gates.beta.release();
    await reconciled;
    await expect(history.getByRole('button', { name: /^Beta thread/ })).toHaveCount(0);
    await expect(history.getByRole('button', { name: /^Alpha thread/ })).toBeVisible();
    await expect(history.getByRole('button', { name: /^Gamma thread/ })).toBeVisible();
    // Two failed deletes keep their stable order: Alpha, Gamma.
    const order = await history.getByRole('button', { name: /thread/ }).allTextContents();
    expect(order.filter((text) => !text.startsWith('Actions'))[0]).toMatch(/^Alpha thread/);
  });

  test('deleting the open conversation clears it and the next send starts a new thread', async ({
    page,
  }) => {
    const gate = deferred();
    gate.release();
    await setup(page, { [alpha.id]: { gate, status: 204 } });
    const bodies: Array<Record<string, unknown>> = [];
    await page.route('**/api/ai/unified-chat', async (route) => {
      bodies.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: `${[
          'data: {"type":"unified_context","context":"knowledge"}',
          'data: {"type":"content","text":"Fresh answer."}',
          'data: {"type":"done"}',
        ].join('\n\n')}\n\n`,
      });
    });
    await page.goto('/ai-chat');
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    const chat = page.getByRole('region', { name: 'AI conversation' });
    await history.getByRole('button', { name: /^Alpha thread/ }).click();
    await expect(chat.getByText('Answer in Alpha thread')).toBeVisible();

    await deleteViaMenu(page, 'Alpha thread');
    await expect(history.getByRole('button', { name: /^Alpha thread/ })).toHaveCount(0);
    // The deleted thread's transcript is gone and the empty state is back.
    await expect(chat.getByText('Answer in Alpha thread')).toHaveCount(0);
    await expect(chat.getByText('Question in Alpha thread')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'What can I help with?' })).toBeVisible();

    // The next send must not point at the deleted thread.
    await page.getByLabel('Ask the AI assistant').fill('Something new');
    await page.getByRole('button', { name: 'Send question' }).click();
    await expect(chat.getByText('Fresh answer.')).toBeVisible();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ message: 'Something new' });
    expect(bodies[0]).not.toHaveProperty('threadId');
    expect(bodies[0]).not.toHaveProperty('conversationId');
    expect(JSON.stringify(bodies[0])).not.toContain(alpha.id);
  });

  test('the composer is disabled while the open conversation is being deleted', async ({
    page,
  }) => {
    const gate = deferred();
    const state = await setup(page, { [alpha.id]: { gate, status: 204 } });
    await page.goto('/ai-chat');
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    await history.getByRole('button', { name: /^Alpha thread/ }).click();
    const composer = page.getByLabel('Ask the AI assistant');
    await expect(composer).toBeEnabled();

    await deleteViaMenu(page, 'Alpha thread');
    await state.deleteStarted(alpha.id);
    // The thread is still selected until the server confirms, but nothing can be sent to it.
    await expect(composer).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Send question' })).toBeDisabled();

    const deleted = page.waitForResponse(
      (response) => response.request().method() === 'DELETE' && response.url().endsWith(alpha.id)
    );
    gate.release();
    await deleted;
    // Confirmed: the deleted thread is cleared and the new-chat composer is usable again.
    await expect(page.getByRole('heading', { name: 'What can I help with?' })).toBeVisible();
    await expect(composer).toBeEnabled();
  });

  test('a failed delete of the open conversation re-enables its composer', async ({ page }) => {
    const gate = deferred();
    const state = await setup(page, { [alpha.id]: { gate, status: 500 } });
    await page.goto('/ai-chat');
    const history = page.getByRole('complementary', { name: 'Conversation history' });
    await history.getByRole('button', { name: /^Alpha thread/ }).click();
    await deleteViaMenu(page, 'Alpha thread');
    await state.deleteStarted(alpha.id);
    await expect(page.getByLabel('Ask the AI assistant')).toBeDisabled();
    gate.release();
    await expect(page.getByRole('alert').filter({ hasText: 'Could not delete' })).toBeVisible();
    await expect(history.getByRole('button', { name: /^Alpha thread/ })).toBeVisible();
    await expect(page.getByLabel('Ask the AI assistant')).toBeEnabled();
  });
});
