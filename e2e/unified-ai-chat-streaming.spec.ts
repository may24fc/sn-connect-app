import type { Page } from '@playwright/test';
import {
  STREAM_ERROR_MESSAGES,
  type StreamEvent,
  encodeStreamEvent,
} from '../apps/web/src/lib/ai/rag/stream-events';
import { owned } from './ai-chat-owner';
import { expect, test } from './fixtures';

/**
 * ui-mocked: the unified chat reading the v2 stream protocol.
 *
 * `route.fulfill` can only send a whole body at once, so the answer stream is replaced inside the
 * page: `fetch('/api/ai/unified-chat', { method: 'POST' })` returns a ReadableStream the test feeds
 * one frame at a time (and can end, drop, or leave open for Stop). Every other API call is still
 * stubbed with `page.route`. This proves rendering and interaction only; the server side of the
 * protocol is covered by the route's own tests.
 */

const THREAD = '44444444-4444-4444-8444-444444444444';
const TURN = '55555555-5555-4555-8555-555555555555';
const DOC = '66666666-6666-4666-8666-666666666666';
const NOTE = '77777777-7777-4777-8777-777777777777';
const HANDBOOK = '88888888-8888-4888-8888-888888888888';
const GUIDE_URL = 'https://docs.example.test/handbook';

const sources = [
  { n: 1, kind: 'knowledge', sourceId: DOC, title: 'Leave policy', locator: 'Section 2' },
  { n: 2, kind: 'bsb', sourceId: NOTE, title: 'Team sync, 30 Nov', locator: 'Part 1' },
  { n: 3, kind: 'knowledge', sourceId: HANDBOOK, title: `Handbook ${GUIDE_URL}`, locator: 'p. 4' },
];

const ANSWER_PARTS = [
  'Employees get ten days of leave [1]. ',
  'The team agreed to review it again [2] and an unsupported claim [9]. ',
  `Read [the handbook](${GUIDE_URL}) or [another site](https://evil.example.test/phish).`,
];

type Frame = Record<string, unknown>;
type StreamHandle = {
  /** A v2 frame, written by the server's own encoder (which validates it) as the route would. */
  frame: (event: Frame) => Promise<void>;
  /** A frame sent as written: v1 frames and deliberately invalid ones. */
  raw: (event: Frame) => Promise<void>;
  end: () => Promise<void>;
  drop: () => Promise<void>;
  opened: () => Promise<void>;
  bodies: () => Promise<Array<Record<string, unknown>>>;
};

interface SseWindow {
  __sse: {
    /** Writes already-encoded SSE text. */
    write: (text: string) => void;
    end: () => void;
    drop: () => void;
    isOpen: () => boolean;
    bodies: Array<Record<string, unknown>>;
  };
}

async function signIn(page: Page, theme: 'light' | 'dark' = 'light') {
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
}

/** Replaces the answer request with a stream the test controls (see the file comment). */
async function installStream(page: Page): Promise<StreamHandle> {
  await page.addInitScript(() => {
    const realFetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const bodies: Array<Record<string, unknown>> = [];
    (window as unknown as SseWindow).__sse = {
      bodies,
      isOpen: () => controller !== null,
      write: (text) => controller?.enqueue(encoder.encode(text)),
      end: () => controller?.close(),
      drop: () => controller?.error(new TypeError('network error')),
    };
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const isAnswer =
        init?.method === 'POST' && new URL(url, location.href).pathname === '/api/ai/unified-chat';
      if (!isAnswer) return realFetch(input, init);
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(started) {
          controller = started;
          signal?.addEventListener('abort', () => {
            try {
              started.error(new DOMException('The operation was aborted.', 'AbortError'));
            } catch {
              /* already closed */
            }
          });
        },
      });
      return Promise.resolve(
        new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      );
    };
  });
  return {
    // Success-path fixtures are the server's own bytes, so a contract change fails the test here.
    frame: (event) =>
      page.evaluate(
        (text) => (window as unknown as SseWindow).__sse.write(text),
        encodeStreamEvent(event as StreamEvent)
      ),
    raw: (event) =>
      page.evaluate(
        (text) => (window as unknown as SseWindow).__sse.write(text),
        `data: ${JSON.stringify(event)}\n\n`
      ),
    end: () => page.evaluate(() => (window as unknown as SseWindow).__sse.end()),
    drop: () => page.evaluate(() => (window as unknown as SseWindow).__sse.drop()),
    opened: async () => {
      await page.waitForFunction(() => (window as unknown as SseWindow).__sse.isOpen());
    },
    bodies: () => page.evaluate(() => (window as unknown as SseWindow).__sse.bodies),
  };
}

type Persisted = { value: boolean };

async function stubConversationReads(page: Page, answerText: string, persisted: Persisted) {
  await page.route('**/api/ai/unified-chat/conversations', (route) =>
    route.fulfill({
      json: owned({
        data: persisted.value
          ? [
              {
                id: THREAD,
                context: 'unified',
                title: 'How much leave do I get?',
                updatedAt: '2026-12-12T00:00:00.000Z',
              },
            ]
          : [],
      }),
    })
  );
  await page.route(`**/api/ai/unified-chat/conversations/unified/${THREAD}*`, (route) =>
    route.fulfill({
      json: owned({
        data: {
          context: 'unified',
          conversation: { id: THREAD, context: 'unified', title: 'How much leave do I get?' },
          messages: [
            { id: 't1:q', role: 'user', content: 'How much leave do I get?' },
            {
              id: 't1:a',
              role: 'assistant',
              content: answerText,
              status: 'complete',
              answerVersion: 2,
              sources,
              validCitations: [1, 2],
            },
          ],
        },
      }),
    })
  );
}

const meta = { type: 'meta', threadId: THREAD, turnId: TURN, intent: 'lookup' };
const done = { type: 'done', threadId: THREAD, turnId: TURN, usesBsb: false };

const chat = (page: Page) => page.getByRole('region', { name: 'AI conversation' });
const thinking = (page: Page) => chat(page).getByRole('status').filter({ hasText: 'Thinking…' });
const chips = (page: Page) => chat(page).locator('button[data-citation]');
const ask = async (page: Page, question = 'How much leave do I get?') => {
  await page.getByLabel('Ask the AI assistant').fill(question);
  await page.getByRole('button', { name: 'Send question' }).click();
};
const cleanedAnswer = ANSWER_PARTS.join('').replace(' and an unsupported claim [9]', '');

/** Streams the whole answer up to (not including) `citations-final`. */
async function streamDraft(page: Page, stream: StreamHandle) {
  await stream.frame(meta);
  await stream.frame({ type: 'status', phase: 'searching', label: 'Searching 3 sources…' });
  await stream.frame({ type: 'sources', sources });
  for (const part of ANSWER_PARTS) await stream.frame({ type: 'delta', text: part });
  await expect(chat(page).getByText('another site')).toBeVisible();
}

/** Resolves after the page has rendered two more frames, so work queued by a handler has run. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );

test.describe.configure({ timeout: 120_000 });

test.describe('unified chat, v2 stream', () => {
  test('shimmer and status line until the first delta, then a draft, then the checked answer', async ({
    page,
  }) => {
    const persisted: Persisted = { value: false };
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, cleanedAnswer, persisted);
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();

    // Waiting: shimmer text, no spinner, announced once.
    await expect(thinking(page)).toHaveCount(1);
    await expect(thinking(page).locator('svg')).toHaveCount(0);

    await stream.frame(meta);
    await stream.frame({ type: 'status', phase: 'searching', label: 'Searching 3 sources…' });
    await expect(chat(page).getByText('Searching 3 sources…')).toBeVisible();
    // The status line uses the same shimmer; both stay until text starts.
    await expect(thinking(page)).toBeVisible();
    expect(
      await chat(page)
        .getByText('Searching 3 sources…')
        .evaluate((element) => getComputedStyle(element).animationName)
    ).toBe('text-shimmer');
    // Sources are not shown before there is an answer to attach them to.
    await stream.frame({ type: 'sources', sources });
    await expect(chat(page).getByRole('button', { name: /^Sources/ })).toHaveCount(0);

    // First delta: the waiting state ends. The text is a visibly provisional draft.
    await stream.frame({ type: 'delta', text: ANSWER_PARTS[0] ?? '' });
    await expect(chat(page).getByText('Employees get ten days of leave [1].')).toBeVisible();
    await expect(thinking(page)).toHaveCount(0);
    await expect(chat(page).getByText('Searching 3 sources…')).toHaveCount(0);
    await expect(chat(page).getByTestId('draft-note')).toContainText(
      'checked when the answer finishes'
    );
    await expect(chips(page)).toHaveCount(0);

    // More text arrives progressively; markers and links stay inert while it is a draft.
    await stream.frame({ type: 'delta', text: ANSWER_PARTS[1] ?? '' });
    await stream.frame({ type: 'delta', text: ANSWER_PARTS[2] ?? '' });
    await expect(chat(page).getByText('another site')).toBeVisible();
    await expect(chat(page).getByText('and an unsupported claim [9]')).toBeVisible();
    await expect(chat(page).locator('a')).toHaveCount(0);
    await expect(chips(page)).toHaveCount(0);

    // citations-final: the draft is checked. Valid markers become chips, the rest disappear.
    await stream.frame({ type: 'citations-final', valid: [1, 2], removed: [9] });
    await expect(chips(page)).toHaveCount(2);
    await expect(chips(page).nth(0)).toHaveAccessibleName('Source 1: Leave policy');
    // The server removes the marker, not the sentence around it.
    await expect(chat(page).getByText('[9]')).toHaveCount(0);
    await expect(chat(page).getByText('and an unsupported claim.')).toBeVisible();
    await expect(chat(page).getByTestId('draft-note')).toHaveCount(0);
    // Only the link whose exact URL appears in a source sent this turn is live.
    await expect(chat(page).locator('a')).toHaveCount(1);
    await expect(chat(page).getByRole('link', { name: 'the handbook' })).toHaveAttribute(
      'href',
      GUIDE_URL
    );
    await expect(chat(page).getByRole('link', { name: 'another site' })).toHaveCount(0);
    await expect(chat(page).getByText('another site')).toBeVisible();

    // The answer's kind label and the Sources list with a badge per kind.
    await expect(chat(page).getByText('Documents · Meeting notes', { exact: true })).toBeVisible();
    const toggle = chat(page).getByRole('button', { name: 'Sources (3)' });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    // A chip opens the matching source.
    await chips(page).nth(1).click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const second = chat(page).locator('[data-source-n="2"]');
    await expect(second).toBeFocused();
    await expect(second).toContainText('Meeting notes');
    await expect(second).toContainText('Team sync, 30 Nov');
    await expect(chat(page).locator('[data-source-n="1"]')).toContainText('Documents');

    // Persist, then finish. The reload (server-confirmed) replaces the local turn with the saved one.
    persisted.value = true;
    const reload = page.waitForResponse((response) =>
      response.url().includes(`/conversations/unified/${THREAD}`)
    );
    await stream.frame(done);
    await stream.end();
    await reload;
    await expect(
      chat(page).getByText('Employees get ten days of leave', { exact: false })
    ).toBeVisible();
    await expect(chips(page)).toHaveCount(2);
    await expect(page.getByRole('button', { name: /^How much leave do I get\?/ })).toBeVisible();

    const [body] = await stream.bodies();
    expect(body).toMatchObject({ message: 'How much leave do I get?', context: 'auto' });
    expect(body).not.toHaveProperty('scopeHint');
    expect(body).not.toHaveProperty('threadId');
  });

  test('send is server-confirmed: no history read while streaming, one after the stream ends', async ({
    page,
  }) => {
    const persisted: Persisted = { value: false };
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, cleanedAnswer, persisted);
    const reads: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/ai/unified-chat/conversations/unified/')) {
        reads.push(request.url());
      }
    });
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();
    await streamDraft(page, stream);
    await stream.frame({ type: 'citations-final', valid: [1, 2], removed: [9] });
    await expect(chips(page)).toHaveCount(2);
    expect(reads).toEqual([]);

    persisted.value = true;
    await stream.frame(done);
    await stream.end();
    await expect.poll(() => reads.length).toBeGreaterThan(0);
    await expect(chips(page)).toHaveCount(2);
  });

  test('an answer with no valid citation is replaced whole by the server text', async ({
    page,
  }) => {
    const abstention = 'I could not find that in the sources you can access.';
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, abstention, { value: true });
    await page.goto('/ai-chat');
    await ask(page, 'What is the parental leave policy in Narnia?');
    await stream.opened();
    await stream.frame(meta);
    await stream.frame({ type: 'delta', text: 'A confident but unsupported answer [7].' });
    await expect(chat(page).getByText('A confident but unsupported answer')).toBeVisible();
    await stream.frame({
      type: 'citations-final',
      valid: [],
      removed: [7],
      replaceText: abstention,
    });
    await expect(chat(page).getByText(abstention)).toBeVisible();
    await expect(chat(page).getByText('A confident but unsupported answer')).toHaveCount(0);
    await expect(chat(page).getByText('[7]')).toHaveCount(0);
    await expect(chips(page)).toHaveCount(0);
    await expect(chat(page).getByTestId('draft-note')).toHaveCount(0);
    await stream.frame(done);
    await stream.end();
  });

  test('a markdown code span keeps its brackets and never becomes a chip', async ({ page }) => {
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, 'x', { value: false });
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();
    await stream.frame(meta);
    await stream.frame({ type: 'sources', sources });
    await stream.frame({
      type: 'delta',
      text: 'Cite with `[1]` like this [1].\n\n```\nitems[1] = 2;\n```\n',
    });
    await stream.frame({ type: 'citations-final', valid: [1], removed: [] });
    await expect(chips(page)).toHaveCount(1);
    await expect(chat(page).locator('p code', { hasText: '[1]' })).toBeVisible();
    await expect(chat(page).locator('pre')).toContainText('items[1] = 2;');
    await expect(chat(page).locator('pre button, code button')).toHaveCount(0);
    await stream.frame(done);
    await stream.end();
  });

  test.describe('persistence is confirmed by done', () => {
    const reads = (page: Page) => {
      const seen: string[] = [];
      page.on('request', (request) => {
        const url = request.url();
        if (request.method() === 'GET' && url.includes('/api/ai/unified-chat/conversations')) {
          seen.push(url);
        }
      });
      return seen;
    };

    test('a stream that ends after citations-final without done keeps the answer, says it is not saved and refetches nothing', async ({
      page,
    }) => {
      await signIn(page);
      const stream = await installStream(page);
      await stubConversationReads(page, cleanedAnswer, { value: false });
      const seen = reads(page);
      await page.goto('/ai-chat');
      await expect.poll(() => seen.length).toBeGreaterThan(0);
      await ask(page);
      await stream.opened();
      await streamDraft(page, stream);
      await stream.frame({ type: 'citations-final', valid: [1, 2], removed: [9] });
      await expect(chips(page)).toHaveCount(2);
      const before = seen.length;
      await stream.end();

      await expect(chat(page).getByRole('alert')).toContainText("couldn't be saved");
      await expect(chat(page).getByText('Not saved', { exact: true })).toBeVisible();
      // The validated answer stays exactly as shown, and nothing was read that could replace it.
      await expect(chips(page)).toHaveCount(2);
      await expect(chat(page).getByText('Employees get ten days of leave')).toBeVisible();
      await settle(page);
      expect(seen.length).toBe(before);

      // The thread was not selected: the next question does not name it.
      await ask(page, 'And sick leave?');
      await stream.opened();
      const bodies = await stream.bodies();
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).not.toHaveProperty('threadId');
      await stream.end();
    });

    test('a done for a different turn is not a confirmation', async ({ page }) => {
      await signIn(page);
      const stream = await installStream(page);
      await stubConversationReads(page, cleanedAnswer, { value: false });
      await page.goto('/ai-chat');
      await ask(page);
      await stream.opened();
      await streamDraft(page, stream);
      await stream.frame({ type: 'citations-final', valid: [1, 2], removed: [9] });
      await stream.frame({ ...done, turnId: '99999999-9999-4999-8999-999999999999' });
      await stream.end();
      await expect(chat(page).getByRole('alert')).toContainText("couldn't be saved");
      await expect(chips(page)).toHaveCount(2);
    });

    test('a done before citations-final is not a receipt, even when citations-final follows it', async ({
      page,
    }) => {
      await signIn(page);
      const stream = await installStream(page);
      await stubConversationReads(page, cleanedAnswer, { value: false });
      const seen = reads(page);
      await page.goto('/ai-chat');
      await expect.poll(() => seen.length).toBeGreaterThan(0);
      await ask(page);
      await stream.opened();
      await stream.frame(meta);
      await stream.frame({ type: 'delta', text: 'Early receipt answer.' });
      await stream.frame(done);
      // The final frame arrives AFTER the early receipt; the receipt must not count backwards.
      await stream.frame({ type: 'citations-final', valid: [], removed: [] });
      const before = seen.length;
      await stream.end();
      await expect(chat(page).getByRole('alert')).toContainText("couldn't be saved");
      await expect(chat(page).getByText('Early receipt answer.')).toBeVisible();
      await settle(page);
      expect(seen.length).toBe(before);
    });

    test('a matching done is terminal success even if the transport fails afterwards', async ({
      page,
    }) => {
      await signIn(page);
      const stream = await installStream(page);
      await stubConversationReads(page, cleanedAnswer, { value: true });
      const seen = reads(page);
      await page.goto('/ai-chat');
      await ask(page);
      await stream.opened();
      await streamDraft(page, stream);
      await stream.frame({ type: 'citations-final', valid: [1, 2], removed: [9] });
      await stream.frame(done);
      await stream.drop();
      // Saved: no error, the answer stays, and the thread was read back as the saved history.
      await expect
        .poll(() => seen.filter((url) => url.includes(`/unified/${THREAD}`)).length)
        .toBeGreaterThan(0);
      await expect(chat(page).getByRole('alert')).toHaveCount(0);
      await expect(chat(page).getByText('Not saved', { exact: true })).toHaveCount(0);
      await expect(chips(page)).toHaveCount(2);
      await ask(page, 'And sick leave?');
      await stream.opened();
      expect((await stream.bodies())[1]).toMatchObject({ threadId: THREAD });
    });

    test('an error frame after citations-final is "not saved", with no thread selected and nothing refetched', async ({
      page,
    }) => {
      await signIn(page);
      const stream = await installStream(page);
      await stubConversationReads(page, cleanedAnswer, { value: false });
      const seen = reads(page);
      await page.goto('/ai-chat');
      await expect.poll(() => seen.length).toBeGreaterThan(0);
      await ask(page);
      await stream.opened();
      await streamDraft(page, stream);
      await stream.frame({ type: 'citations-final', valid: [1, 2], removed: [9] });
      const before = seen.length;
      await stream.frame({
        type: 'error',
        code: 'internal',
        message: STREAM_ERROR_MESSAGES.internal,
      });
      await expect(chat(page).getByRole('alert')).toContainText("couldn't be saved");
      await expect(chat(page).getByText('Not saved', { exact: true })).toBeVisible();
      // Not a failed answer: it keeps its text and chips, and is not marked "Answer failed".
      await expect(chips(page)).toHaveCount(2);
      await expect(chat(page).getByText('Answer failed')).toHaveCount(0);
      await stream.end();
      await settle(page);
      expect(seen.length).toBe(before);
      await ask(page, 'And sick leave?');
      await stream.opened();
      expect((await stream.bodies())[1]).not.toHaveProperty('threadId');
    });
  });

  test('once finalized, late deltas, sources and a second citations-final change nothing', async ({
    page,
  }) => {
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, cleanedAnswer, { value: false });
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();
    await streamDraft(page, stream);
    await stream.frame({ type: 'citations-final', valid: [1, 2], removed: [9] });
    await expect(chips(page)).toHaveCount(2);
    await stream.frame({ type: 'delta', text: ' LATE DELTA' });
    await stream.frame({ type: 'sources', sources: sources.slice(0, 1) });
    await stream.frame({
      type: 'citations-final',
      valid: [1],
      removed: [],
      replaceText: 'LATE REPLACEMENT',
    });
    await stream.raw({ type: 'content', text: ' LATE V1 TEXT' });
    // Frozen already, before the receipt: nothing changes the validated answer.
    await settle(page);
    await expect(chat(page).getByText('Sources (3)')).toBeVisible();
    await expect(chips(page)).toHaveCount(2);
    await expect(chat(page)).not.toContainText('LATE');
    await stream.frame(done);
    await stream.end();
    await expect(chat(page).getByText('Sources (3)')).toBeVisible();
    await expect(chat(page)).not.toContainText('LATE');
  });

  test('Stop drops text that is still waiting for its animation frame', async ({ page }) => {
    await page.addInitScript(() => {
      const realRaf = window.requestAnimationFrame.bind(window);
      const queue: FrameRequestCallback[] = [];
      const state = { hold: false, queued: 0 };
      (window as unknown as { __raf: unknown }).__raf = state;
      window.requestAnimationFrame = (callback) => {
        if (!state.hold) return realRaf(callback);
        queue.push(callback);
        state.queued += 1;
        return -queue.length;
      };
      (window as unknown as { __rafRelease: () => void }).__rafRelease = () => {
        state.hold = false;
        for (const callback of queue.splice(0)) realRaf(callback);
      };
    });
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, 'x', { value: false });
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();
    await stream.frame(meta);
    await stream.frame({ type: 'delta', text: 'Shown before Stop.' });
    await expect(chat(page).getByText('Shown before Stop.')).toBeVisible();

    // From here on animation frames are held, so the next delta waits in the batcher.
    await page.evaluate(() => {
      (window as unknown as { __raf: { hold: boolean } }).__raf.hold = true;
    });
    await stream.frame({ type: 'delta', text: ' Queued after.' });
    await page.waitForFunction(
      () => (window as unknown as { __raf: { queued: number } }).__raf.queued > 0
    );
    await page.getByRole('button', { name: 'Stop answering' }).click();
    await expect(chat(page).getByText('Stopped', { exact: true })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __rafRelease: () => void }).__rafRelease());
    await settle(page);
    await expect(chat(page).getByText('Shown before Stop.')).toBeVisible();
    await expect(chat(page)).not.toContainText('Queued after');
  });

  test.describe('failure states', () => {
    test('an error frame clears the draft and shows the fixed server message', async ({ page }) => {
      await signIn(page);
      const stream = await installStream(page);
      await stubConversationReads(page, 'x', { value: false });
      await page.goto('/ai-chat');
      await ask(page);
      await stream.opened();
      await stream.frame(meta);
      await stream.frame({ type: 'sources', sources });
      await stream.frame({ type: 'delta', text: 'Half an answ' });
      await expect(chat(page).getByText('Half an answ')).toBeVisible();
      await stream.frame({
        type: 'error',
        code: 'timeout',
        message: 'The answer took too long. Please try again.',
      });
      // The server closes the stream after an error frame.
      await stream.end();
      await expect(
        chat(page).getByRole('alert').filter({ hasText: 'took too long' })
      ).toBeVisible();
      await expect(chat(page).getByText('Half an answ')).toHaveCount(0);
      await expect(chat(page).getByText('Answer failed')).toBeVisible();
      // No sources or chips are shown for an answer that failed.
      await expect(chat(page).getByRole('button', { name: /^Sources/ })).toHaveCount(0);
      await expect(chips(page)).toHaveCount(0);
      // The question comes back for a retry, and the composer is usable again.
      await expect(page.getByLabel('Ask the AI assistant')).toHaveValue('How much leave do I get?');
      await expect(page.getByLabel('Ask the AI assistant')).toBeEnabled();
    });

    test('a stream that ends before citations-final is not treated as an answer', async ({
      page,
    }) => {
      await signIn(page);
      const stream = await installStream(page);
      await stubConversationReads(page, 'x', { value: false });
      await page.goto('/ai-chat');
      await ask(page);
      await stream.opened();
      await stream.frame(meta);
      await stream.frame({ type: 'delta', text: 'A draft that is cut off [1]' });
      await expect(chat(page).getByText('A draft that is cut off')).toBeVisible();
      await stream.end();
      await expect(
        page.getByRole('alert').filter({ hasText: 'connection was interrupted' })
      ).toBeVisible();
      await expect(chat(page).getByText('A draft that is cut off')).toHaveCount(0);
      await expect(chat(page).getByText('Answer failed')).toBeVisible();
      await expect(chips(page)).toHaveCount(0);
      await expect(page.getByLabel('Ask the AI assistant')).toHaveValue('How much leave do I get?');
    });

    test('a network failure mid-stream shows a fixed message, not the browser error', async ({
      page,
    }) => {
      await signIn(page);
      const stream = await installStream(page);
      await stubConversationReads(page, 'x', { value: false });
      await page.goto('/ai-chat');
      await ask(page);
      await stream.opened();
      await stream.frame({ type: 'delta', text: 'Partial' });
      await expect(chat(page).getByText('Partial')).toBeVisible();
      await stream.drop();
      await expect(chat(page).getByRole('alert')).toHaveText(
        'The connection was interrupted. Please try again.'
      );
      await expect(chat(page).getByText('Partial')).toHaveCount(0);
    });

    test('Stop keeps the partial text as a labelled, unchecked draft', async ({ page }) => {
      await signIn(page);
      const stream = await installStream(page);
      await stubConversationReads(page, 'x', { value: false });
      await page.goto('/ai-chat');
      await ask(page);
      await stream.opened();
      await stream.frame(meta);
      await stream.frame({ type: 'sources', sources });
      await stream.frame({ type: 'delta', text: 'Employees get ten days [1] and more' });
      await expect(chat(page).getByText('Employees get ten days [1] and more')).toBeVisible();
      await page.getByRole('button', { name: 'Stop answering' }).click();
      await expect(chat(page).getByText('Stopped', { exact: true })).toBeVisible();
      await expect(chat(page).getByText('Employees get ten days [1] and more')).toBeVisible();
      await expect(chat(page).getByTestId('draft-note')).toContainText('unchecked draft');
      // Never final: no chips, no live links, and no error alert.
      await expect(chips(page)).toHaveCount(0);
      await expect(chat(page).getByRole('alert')).toHaveCount(0);
      await expect(page.getByLabel('Ask the AI assistant')).toBeEnabled();
      await expect(page.getByRole('button', { name: 'Stop answering' })).toHaveCount(0);
      // Regression: the click on Stop must not submit the form and send the question again.
      await expect(page.getByLabel('Ask the AI assistant')).toHaveValue('How much leave do I get?');
      expect(await stream.bodies()).toHaveLength(1);
      await expect(
        chat(page).locator('p').filter({ hasText: 'How much leave do I get?' })
      ).toHaveCount(1);
    });
  });

  test('a late status frame never brings the status line back over written text', async ({
    page,
  }) => {
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, 'x', { value: false });
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();
    await stream.frame({ type: 'delta', text: 'Written' });
    await stream.frame({ type: 'status', phase: 'writing', label: 'Writing the answer…' });
    await expect(chat(page).getByText('Written')).toBeVisible();
    await expect(chat(page).getByText('Writing the answer…')).toHaveCount(0);
    await stream.end();
  });
});

test.describe('unified chat, controls', () => {
  test('the source selector and the "All available knowledge" badge are gone', async ({ page }) => {
    await signIn(page);
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: owned({ data: [] }) })
    );
    await page.goto('/ai-chat');
    await expect(page.getByLabel('Ask the AI assistant')).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Choose AI sources' })).toHaveCount(0);
    await expect(page.getByText('All available knowledge')).toHaveCount(0);
    await expect(page.getByRole('combobox')).toHaveCount(0);
  });

  test('the reflection period popover sets the period that is sent with the question', async ({
    page,
  }) => {
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, 'x', { value: false });
    await page.goto('/ai-chat');
    const trigger = page.getByRole('button', { name: /^Reflection period/ });
    await expect(trigger).toBeVisible();
    await trigger.click();
    const popover = page.getByRole('dialog');
    await popover.getByLabel('Reflection month').fill('2026-10');
    await popover.getByRole('combobox', { name: 'Earlier months to include' }).click();
    await page.getByRole('option', { name: '+2 earlier months' }).click();
    await expect(trigger).toHaveAccessibleName('Reflection period: 2026-10 +2');
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);

    await ask(page);
    await stream.opened();
    const [body] = await stream.bodies();
    expect(body).toMatchObject({ periodKey: '2026-10', monthsBack: 2, context: 'auto' });
    await stream.end();
  });

  test('a question sends no period until the user has chosen one', async ({ page }) => {
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, 'x', { value: false });
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();
    const [body] = await stream.bodies();
    expect(body).not.toHaveProperty('periodKey');
    expect(body).not.toHaveProperty('monthsBack');
    await stream.end();
  });

  test('the ?context= deep link becomes a scope hint for the first question', async ({ page }) => {
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, 'x', { value: false });
    await page.goto('/ai-chat?context=performance&periodKey=2026-11');
    await ask(page, 'Who is pending?');
    await stream.opened();
    const [body] = await stream.bodies();
    // v1 reads `context`, v2 reads `scopeHint`; the period travels with a reflection hint.
    expect(body).toMatchObject({
      scopeHint: 'performance',
      context: 'performance',
      periodKey: '2026-11',
    });
    await stream.end();
  });
});

test.describe('unified chat, v1 stream (until the v1 path is removed)', () => {
  test('still reads a v1 content frame and keeps a v1 citation list', async ({ page }) => {
    await signIn(page);
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: owned({ data: [] }) })
    );
    await page.route('**/api/ai/unified-chat', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: `${[
          'data: {"type":"unified_context","context":"knowledge"}',
          'data: {"type":"sources","sources":[{"id":1,"sourceName":"Leave policy","exactQuote":"Ten days of leave.","context":"knowledge"}]}',
          'data: {"type":"content","text":"Ten days [1]."}',
          'data: {"type":"done"}',
        ].join('\n\n')}\n\n`,
      })
    );
    await page.goto('/ai-chat');
    await ask(page);
    await expect(chat(page).getByText('Ten days [1].')).toBeVisible();
    // A v1 answer is not a draft: no draft note, markers stay literal, the old Sources list works.
    await expect(chat(page).getByTestId('draft-note')).toHaveCount(0);
    await expect(chips(page)).toHaveCount(0);
    await chat(page).getByRole('button', { name: 'Sources (1)' }).click();
    await expect(chat(page).getByText('Ten days of leave.')).toBeVisible();
    // The answer's label and the source's own context label.
    await expect(chat(page).getByText('Knowledge base')).toHaveCount(2);
  });
});

test.describe('unified chat, accessibility and motion', () => {
  test('under reduced motion the waiting and status text are static', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, 'x', { value: false });
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();
    await stream.frame({ type: 'status', phase: 'searching', label: 'Searching 3 sources…' });
    for (const label of ['Thinking…', 'Searching 3 sources…']) {
      const element = chat(page).getByText(label);
      await expect(element).toBeVisible();
      const style = await element.evaluate((node) => {
        const computed = getComputedStyle(node);
        return { animation: computed.animationName, image: computed.backgroundImage };
      });
      expect(style).toEqual({ animation: 'none', image: 'none' });
    }
    await stream.frame({ type: 'delta', text: 'Done.' });
    await stream.end();
  });
});

for (const theme of ['light', 'dark'] as const) {
  for (const [name, size] of [
    ['1440', { width: 1440, height: 900 }],
    ['390', { width: 390, height: 844 }],
  ] as const) {
    test(`screenshots: draft, final answer and sources, ${theme} ${name}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      await signIn(page, theme);
      const stream = await installStream(page);
      await stubConversationReads(page, cleanedAnswer, { value: false });
      await page.goto('/ai-chat');
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^((?!dark).)*$/);
      await ask(page);
      await stream.opened();
      await stream.frame(meta);
      await stream.frame({ type: 'status', phase: 'searching', label: 'Searching 3 sources…' });
      await expect(chat(page).getByText('Searching 3 sources…')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`1-waiting-${theme}-${name}.png`) });

      await stream.frame({ type: 'sources', sources });
      for (const part of ANSWER_PARTS) await stream.frame({ type: 'delta', text: part });
      await expect(chat(page).getByTestId('draft-note')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`2-draft-${theme}-${name}.png`) });

      await stream.frame({ type: 'citations-final', valid: [1, 2], removed: [9] });
      await expect(chips(page)).toHaveCount(2);
      await chips(page).nth(1).click();
      await expect(chat(page).locator('[data-source-n="2"]')).toBeFocused();
      await page.screenshot({ path: testInfo.outputPath(`3-final-sources-${theme}-${name}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
        false
      );
      await stream.end();
    });
  }
}

test('screenshot: the reflection period popover and the stopped state, 390', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  const stream = await installStream(page);
  await stubConversationReads(page, 'x', { value: false });
  await page.goto('/ai-chat');
  await page.getByRole('button', { name: /^Reflection period/ }).click();
  const popover = page.getByRole('dialog');
  await expect(popover).toBeVisible();
  await popover.getByLabel('Reflection month').fill('2026-12');
  // The month input (with the browser's own picker button) stays inside its bordered field, and
  // the field stays inside the popover: a fixed-width input used to push past both.
  const [inputRight, fieldRight, dialogRight] = await popover
    .getByLabel('Reflection month')
    .evaluate((input) => {
      const right = (el: Element | null) => el?.getBoundingClientRect().right ?? Number.NaN;
      return [right(input), right(input.closest('label')), right(input.closest('[role="dialog"]'))];
    });
  expect(inputRight).toBeLessThanOrEqual(fieldRight);
  expect(fieldRight).toBeLessThanOrEqual(dialogRight);
  await page.screenshot({ path: testInfo.outputPath('period-popover-390.png') });
  await page.keyboard.press('Escape');
  await ask(page);
  await stream.opened();
  await stream.frame({ type: 'sources', sources });
  await stream.frame({ type: 'delta', text: 'Employees get ten days [1] and' });
  await page.getByRole('button', { name: 'Stop answering' }).click();
  await expect(chat(page).getByText('Stopped', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('stopped-390.png') });
});

test.describe('citation chip typography', () => {
  test.use({ deviceScaleFactor: 2 });

  test('a chip sits flush against the punctuation that follows it', async ({ page }, testInfo) => {
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, cleanedAnswer, { value: false });
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();
    await streamDraft(page, stream);
    await stream.frame({ type: 'citations-final', valid: [1, 2], removed: [9] });
    await expect(chips(page)).toHaveCount(2);

    const gap = await chips(page)
      .first()
      .evaluate((chip) => {
        const next = chip.nextSibling;
        if (!next || next.nodeType !== Node.TEXT_NODE) return Number.NaN;
        const range = document.createRange();
        range.setStart(next, 0);
        range.setEnd(next, 1);
        return range.getBoundingClientRect().left - chip.getBoundingClientRect().right;
      });
    const margins = await chips(page).evaluateAll((cs) =>
      cs.map((chip) => getComputedStyle(chip).marginLeft)
    );
    expect(margins).toEqual(['0px', '0px']);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(0.5);

    // The chip uses the app's `text-xs` step (the draft note's size), not a one-off pixel size.
    const [chipSize, stepSize] = await chips(page)
      .first()
      .evaluate((chip) => {
        const probe = document.createElement('span');
        probe.className = 'text-xs';
        document.body.append(probe);
        const step = getComputedStyle(probe).fontSize;
        probe.remove();
        return [getComputedStyle(chip).fontSize, step];
      });
    expect(chipSize).toBe(stepSize);

    await chat(page)
      .locator('p')
      .filter({ hasText: 'Employees get ten days of leave' })
      .screenshot({ path: testInfo.outputPath('chip-before-punctuation.png') });
  });
});

test.describe('unified chat, an open thread keeps its period', () => {
  test('a follow-up on a saved thread sends no new period and the control says so', async ({
    page,
  }) => {
    await signIn(page);
    const stream = await installStream(page);
    await stubConversationReads(page, cleanedAnswer, { value: true });
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^How much leave do I get\?/ }).click();
    await expect(chat(page).getByText('Employees get ten days of leave')).toBeVisible();

    // The control shows the rule instead of a choice the server would ignore.
    const trigger = page.getByRole('button', { name: /^Reflection period/ });
    await trigger.click();
    const popover = page.getByRole('dialog');
    await expect(popover.getByTestId('period-fixed')).toContainText('keeps the period it started');
    await expect(popover.getByLabel('Reflection month')).toHaveCount(0);
    await page.keyboard.press('Escape');

    await ask(page, 'And sick leave?');
    await stream.opened();
    const [body] = await stream.bodies();
    expect(body).toMatchObject({ threadId: THREAD });
    expect(body).not.toHaveProperty('periodKey');
    expect(body).not.toHaveProperty('monthsBack');
    await stream.end();
  });

  // PR4's shape: `reflectionPeriod` is `{ periodKey, monthsBack }` once stored, `null` while unset.
  type StoredPeriod = { periodKey: string; monthsBack: number } | null | undefined;
  const periodThread = (reflectionPeriod: StoredPeriod) => ({
    id: THREAD,
    context: 'unified',
    title: 'Reflection trends',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...(reflectionPeriod === undefined ? {} : { reflectionPeriod }),
  });

  async function openPeriodThread(page: Page, reflectionPeriod: StoredPeriod) {
    await signIn(page);
    const item = periodThread(reflectionPeriod);
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: owned({ data: [item] }) })
    );
    await page.route(`**/api/ai/unified-chat/conversations/unified/${THREAD}*`, (route) =>
      route.fulfill({
        json: owned({
          data: {
            context: 'unified',
            conversation: item,
            messages: [{ id: 'a1', role: 'assistant', content: 'One teammate is pending.' }],
          },
        }),
      })
    );
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^Reflection trends/ }).click();
    await expect(page.getByText('One teammate is pending.')).toBeVisible();
    const trigger = page.getByRole('button', { name: /^Reflection period/ });
    await trigger.click();
    return trigger;
  }

  test('a unified thread with a stored period shows it, read-only', async ({ page }) => {
    const trigger = await openPeriodThread(page, { periodKey: '2026-10', monthsBack: 2 });
    await expect(trigger).toHaveAccessibleName(
      'Reflection period: 2026-10 +2 for this conversation'
    );
    await expect(page.getByTestId('period-fixed')).toContainText('2026-10 +2');
    await expect(page.getByTestId('period-unset')).toHaveCount(0);
    await expect(page.getByLabel('Reflection month')).toHaveCount(0);
  });

  test('a unified thread whose period is not set yet says the first reflection question sets it', async ({
    page,
  }) => {
    await openPeriodThread(page, null);
    await expect(page.getByTestId('period-unset')).toContainText(
      'first question about 5% Reflections'
    );
    await expect(page.getByTestId('period-fixed')).not.toContainText(
      'Period for this conversation'
    );
  });

  test('a unified thread whose period the server did not report shows neither a value nor "not set"', async ({
    page,
  }) => {
    await openPeriodThread(page, undefined);
    await expect(page.getByTestId('period-fixed')).toBeVisible();
    await expect(page.getByTestId('period-unset')).toHaveCount(0);
    await expect(page.getByTestId('period-fixed')).not.toContainText(
      'Period for this conversation'
    );
  });
});

test.describe('unified chat, v1 frames', () => {
  test('an empty v1 sources frame does not decide the protocol, and v2 frames after v1 are ignored', async ({
    page,
  }) => {
    await signIn(page);
    const stream = await installStream(page);
    // The history read after `done` returns the same text, so the check cannot race it.
    await stubConversationReads(page, 'Old style answer.', { value: false });
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();
    // Valid in both protocols, so it says nothing about which one this response speaks.
    await stream.raw({ type: 'sources', sources: [] });
    await stream.raw({ type: 'unified_context', context: 'knowledge' });
    await stream.raw({ type: 'content', text: 'Old style answer.' });
    // One protocol per response: a v2 frame in the middle of a v1 one is ignored.
    await stream.frame({ type: 'delta', text: ' V2 TEXT' });
    await stream.raw({ type: 'done', conversationId: THREAD, context: 'unified' });
    await stream.raw({ type: 'content', text: ' LATE V1 TEXT' });
    await stream.end();
    await expect(chat(page).getByText('Old style answer.')).toBeVisible();
    await expect(chat(page)).not.toContainText('V2 TEXT');
    await expect(chat(page)).not.toContainText('LATE V1 TEXT');
    await expect(chat(page).getByTestId('draft-note')).toHaveCount(0);
  });
});

/**
 * Criterion 14 (switching conversations) for v2 threads: cached reopening, revalidation, a
 * superseded response, and a meeting-note answer that cites nothing. Reloaded v2 rows carry
 * `answerVersion: 2`, `sources` and the server's `usesBsb` flag.
 */
test.describe('unified chat, switching v2 threads', () => {
  const alpha = {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    context: 'unified',
    title: 'Alpha thread',
    updatedAt: '2026-12-02T00:00:00.000Z',
  };
  const beta = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    context: 'unified',
    title: 'Beta thread',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const thread = (item: typeof alpha, text: string, extra: Record<string, unknown> = {}) => ({
    data: {
      context: 'unified',
      conversation: item,
      messages: [
        {
          id: `${item.id}:a`,
          role: 'assistant',
          content: text,
          status: 'complete',
          answerVersion: 2,
          sources: [
            { n: 1, kind: 'knowledge', sourceId: DOC, title: 'Leave policy', locator: 'p. 2' },
          ],
          validCitations: [1],
          ...extra,
        },
      ],
    },
  });
  const read = (item: typeof alpha) => `**/api/ai/unified-chat/conversations/unified/${item.id}*`;
  const skeleton = (page: Page) => chat(page).locator('[class*="shimmer"]');
  const open = (page: Page, item: typeof alpha) =>
    page.getByRole('button', { name: new RegExp(`^${item.title}`) }).click();

  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: owned({ data: [alpha, beta] }) })
    );
  });

  test('a cached thread shows at once, with its chips, and revalidates in the background', async ({
    page,
  }) => {
    let alphaReads = 0;
    await page.route(read(alpha), (route) => {
      alphaReads += 1;
      return route.fulfill({
        json: owned(
          thread(
            alpha,
            alphaReads === 1 ? 'Alpha says ten days [1].' : 'Alpha now says eleven days [1].'
          )
        ),
      });
    });
    await page.route(read(beta), (route) =>
      route.fulfill({ json: owned(thread(beta, 'Beta says two weeks [1].')) })
    );
    await page.goto('/ai-chat');
    await open(page, alpha);
    await expect(chat(page).getByText('Alpha says ten days')).toBeVisible();
    await expect(chips(page)).toHaveCount(1);
    await open(page, beta);
    await expect(chat(page).getByText('Beta says two weeks')).toBeVisible();
    await expect(chat(page).getByText('Alpha says ten days')).toHaveCount(0);

    // Hold the revalidation: the cached answer is on screen, with no skeleton, until it lands.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(read(alpha), async (route) => {
      await held;
      await route.fulfill({ json: owned(thread(alpha, 'Alpha now says eleven days [1].')) });
    });
    const revalidation = page.waitForRequest((request) =>
      request.url().includes(`/unified/${alpha.id}`)
    );
    await open(page, alpha);
    await revalidation;
    await expect(chat(page).getByText('Alpha says ten days')).toBeVisible();
    await expect(chips(page)).toHaveCount(1);
    await expect(skeleton(page)).toHaveCount(0);
    const answered = page.waitForResponse((response) =>
      response.url().includes(`/unified/${alpha.id}`)
    );
    release();
    await answered;
    await expect(chat(page).getByText('Alpha now says eleven days')).toBeVisible();
    await expect(chat(page).getByText('Alpha says ten days')).toHaveCount(0);
  });

  test('a superseded read never shows its data under the thread that replaced it', async ({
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
    await page.route(read(alpha), async (route) => {
      await held;
      await route.fulfill({ json: owned(thread(alpha, 'Alpha late answer [1].')) }).catch(() => {});
      served();
    });
    await page.route(read(beta), (route) =>
      route.fulfill({ json: owned(thread(beta, 'Beta answer [1].')) })
    );
    await page.goto('/ai-chat');
    const alphaRead = page.waitForRequest((request) =>
      request.url().includes(`/unified/${alpha.id}`)
    );
    await open(page, alpha);
    await alphaRead;
    await open(page, beta);
    await expect(chat(page).getByText('Beta answer')).toBeVisible();
    release();
    await lateServed;
    await expect(chat(page).getByText('Alpha late answer')).toHaveCount(0);
    await expect(chat(page).getByText('Beta answer')).toBeVisible();
    await expect(chips(page)).toHaveCount(1);
  });

  test('an answer that used meeting notes without citing one is re-read, not shown from the cache', async ({
    page,
  }) => {
    let reads = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(read(alpha), async (route) => {
      reads += 1;
      const first = reads === 1;
      if (!first) await held;
      // The server's flag marks the turn; the answer cites no meeting note (a catalog reply).
      await route.fulfill({
        json: owned(
          thread(
            alpha,
            first ? 'Confidential notes listing' : 'Access to this source was removed',
            first ? { usesBsb: true } : { usesBsb: true, redacted: true }
          )
        ),
      });
    });
    await page.route(read(beta), (route) =>
      route.fulfill({ json: owned(thread(beta, 'Beta answer [1].')) })
    );
    await page.goto('/ai-chat');
    await open(page, alpha);
    await expect(chat(page).getByText('Confidential notes listing')).toBeVisible();
    await open(page, beta);
    await expect(chat(page).getByText('Beta answer')).toBeVisible();

    const reread = page.waitForRequest((request) => request.url().includes(`/unified/${alpha.id}`));
    await open(page, alpha);
    await reread;
    await expect(chat(page).getByText('Confidential notes listing')).toHaveCount(0);
    await expect(skeleton(page).first()).toBeVisible();
    const answered = page.waitForResponse((response) =>
      response.url().includes(`/unified/${alpha.id}`)
    );
    release();
    await answered;
    await expect(chat(page).getByText('Confidential notes listing')).toHaveCount(0);
    expect(reads).toBe(2);
  });

  test('a thread that gains meeting-note content while streaming is re-read, not cached, when reopened', async ({
    page,
  }) => {
    const created = { ...alpha, id: THREAD, title: 'List my meeting notes' };
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: owned({ data: [created, alpha, beta] }) })
    );
    const stream = await installStream(page);
    await page.route(read(beta), (route) =>
      route.fulfill({ json: owned(thread(beta, 'Beta answer [1].')) })
    );
    // The reload of the new thread carries the flag and no meeting-note citation (a catalog reply).
    let reads = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(read(created), async (route) => {
      reads += 1;
      if (reads > 1) await held;
      await route.fulfill({
        json: owned(thread(created, 'Catalog: three notes.', { usesBsb: true, sources: [] })),
      });
    });
    await page.goto('/ai-chat');
    await ask(page, 'List my meeting notes');
    await stream.opened();
    await stream.frame(meta);
    await stream.frame({ type: 'delta', text: 'Catalog: three notes.' });
    await stream.frame({ type: 'citations-final', valid: [], removed: [] });
    await stream.frame({ ...done, usesBsb: true });
    await stream.end();
    await expect.poll(() => reads).toBe(1);
    await expect(chat(page).getByText('Catalog: three notes.')).toBeVisible();

    await open(page, beta);
    await expect(chat(page).getByText('Beta answer')).toBeVisible();
    // Coming back must not show the cached listing while access is rechecked.
    const reread = page.waitForRequest((request) => request.url().includes(`/unified/${THREAD}`));
    await open(page, created);
    await reread;
    await expect(chat(page).getByText('Catalog: three notes.')).toHaveCount(0);
    await expect(skeleton(page).first()).toBeVisible();
    release();
    await expect(chat(page).getByText('Catalog: three notes.')).toBeVisible();
  });

  const longThread = { ...alpha, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', title: 'Long thread' };
  const longRoute = async (page: Page, turns: number, nextCursor: string | null) => {
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: owned({ data: [longThread, alpha] }) })
    );
    const requests: string[] = [];
    await page.route(`**/api/ai/unified-chat/conversations/unified/${longThread.id}*`, (route) => {
      requests.push(new URL(route.request().url()).search);
      return route.fulfill({
        json: owned({
          data: {
            context: 'unified',
            conversation: longThread,
            messages: Array.from({ length: turns }, (_, index) => {
              const n = String(index).padStart(2, '0');
              return [
                { id: `q${n}`, role: 'user', content: `Question ${n}` },
                {
                  id: `a${n}`,
                  role: 'assistant',
                  content: `Answer ${n}`,
                  answerVersion: 2,
                  sources: [],
                  validCitations: [],
                },
              ];
            }).flat(),
            nextCursor,
          },
        }),
      });
    });
    return requests;
  };

  test('a 51-turn thread is requested once, with limit=500, and shown whole', async ({ page }) => {
    const requests = await longRoute(page, 51, null);
    await page.goto('/ai-chat');
    await open(page, longThread);
    await expect(chat(page).getByText('Answer 50', { exact: true })).toBeVisible();
    const questions = chat(page).getByText(/^Question \d\d$/);
    await expect(questions).toHaveCount(51);
    expect(await questions.allTextContents()).toEqual(
      Array.from({ length: 51 }, (_, index) => `Question ${String(index).padStart(2, '0')}`)
    );
    expect(requests).toEqual(['?limit=500']);
    await expect(chat(page).getByTestId('history-capped')).toHaveCount(0);
  });

  test('a thread longer than the 500 limit shows what it got and says it is the most recent part', async ({
    page,
  }) => {
    const requests = await longRoute(page, 3, 'opaque-cursor');
    await page.goto('/ai-chat');
    await open(page, longThread);
    await expect(chat(page).getByText('Answer 02', { exact: true })).toBeVisible();
    await expect(chat(page).getByTestId('history-capped')).toHaveText(
      'Only the most recent messages in this conversation are shown.'
    );
    // The cursor is never followed.
    await settle(page);
    expect(requests).toEqual(['?limit=500']);
  });

  /** A just-saved thread whose history reload is held until the test releases it. */
  async function savedThreadWithHeldReload(page: Page) {
    const created = { ...alpha, id: THREAD, title: 'How much leave do I get?' };
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({ json: owned({ data: [created, alpha, beta] }) })
    );
    await page.route(read(beta), (route) =>
      route.fulfill({ json: owned(thread(beta, 'Beta answer [1].')) })
    );
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let served = () => {};
    const servedOnce = new Promise<void>((resolve) => {
      served = resolve;
    });
    let reads = 0;
    await page.route(read(created), async (route) => {
      reads += 1;
      await gate;
      await route
        .fulfill({ json: owned(thread(created, 'Server copy of the saved answer [1].')) })
        .catch(() => {});
      served();
    });
    const stream = await installStream(page);
    await page.goto('/ai-chat');
    await ask(page);
    await stream.opened();
    await streamDraft(page, stream);
    await stream.frame({ type: 'citations-final', valid: [1, 2], removed: [9] });
    await stream.frame(done);
    await stream.end();
    await expect.poll(() => reads).toBeGreaterThan(0);
    return { created, release, served: servedOnce };
  }

  test('while the post-save reload is held, the local answer stays on screen, once', async ({
    page,
  }) => {
    const { release } = await savedThreadWithHeldReload(page);
    await expect(chat(page).getByText('Employees get ten days of leave')).toBeVisible();
    await expect(chips(page)).toHaveCount(2);
    await expect(skeleton(page)).toHaveCount(0);
    await expect(chat(page).getByText('Not saved', { exact: true })).toHaveCount(0);
    release();
    await expect(chat(page).getByText('Server copy of the saved answer')).toBeVisible();
    // The held reload covers the turn: the local copy is replaced, not shown beside it.
    await expect(chat(page).getByText('Employees get ten days of leave')).toHaveCount(0);
    await expect(chat(page).getByText('How much leave do I get?', { exact: true })).toHaveCount(0);
  });

  test('switching away while the post-save reload is held never shows its data under another thread', async ({
    page,
  }) => {
    const { created, release, served } = await savedThreadWithHeldReload(page);
    await open(page, beta);
    await expect(chat(page).getByText('Beta answer')).toBeVisible();
    await expect(chat(page).getByText('Employees get ten days of leave')).toHaveCount(0);
    release();
    await served;
    await settle(page);
    await expect(chat(page).getByText('Beta answer')).toBeVisible();
    await expect(chat(page).getByText('Server copy of the saved answer')).toHaveCount(0);
    // Coming back, the saved thread shows its own data.
    await open(page, created);
    await expect(chat(page).getByText('Server copy of the saved answer')).toBeVisible();
    await expect(chat(page).getByText('Beta answer')).toHaveCount(0);
  });
});

test.describe('unified chat, pre-unified conversations are read-only', () => {
  const MONTH = '2026-10';
  const legacyKnowledge = {
    id: '22222222-2222-4222-8222-222222222222',
    context: 'knowledge',
    title: 'Policy question',
    updatedAt: '2026-12-02T00:00:00.000Z',
  };
  const legacyReflection = {
    id: '11111111-1111-4111-8111-111111111111',
    context: 'performance',
    title: 'Reflection trends',
    periodKey: MONTH,
    monthsBack: 3,
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const unifiedThread = {
    id: THREAD,
    context: 'unified',
    title: 'Leave thread',
    updatedAt: '2026-12-03T00:00:00.000Z',
  };

  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await page.route('**/api/ai/unified-chat/conversations', (route) =>
      route.fulfill({
        json: owned({ data: [unifiedThread, legacyKnowledge, legacyReflection] }),
      })
    );
    for (const item of [legacyKnowledge, legacyReflection]) {
      await page.route(
        `**/api/ai/unified-chat/conversations/${item.context}/${item.id}*`,
        (route) =>
          route.fulfill({
            json: owned({
              data: {
                context: item.context,
                conversation: item,
                messages: [{ id: `${item.id}-a`, role: 'assistant', content: `Old ${item.title}` }],
              },
            }),
          })
      );
    }
    await page.route(`**/api/ai/unified-chat/conversations/unified/${THREAD}*`, (route) =>
      route.fulfill({
        json: owned({
          data: {
            context: 'unified',
            conversation: unifiedThread,
            messages: [{ id: 'u1', role: 'assistant', content: 'A unified answer.' }],
          },
        }),
      })
    );
  });

  test('a knowledge conversation opens read-only and continues in a new unified chat', async ({
    page,
  }) => {
    const stream = await installStream(page);
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^Policy question/ }).click();
    await expect(chat(page).getByText('Old Policy question')).toBeVisible();
    const notice = page.getByTestId('read-only-notice');
    await expect(notice).toContainText('earlier version of the assistant and is read-only');
    await expect(page.getByLabel('Ask the AI assistant')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Send question' })).toBeHidden();

    await notice.getByRole('button', { name: 'Continue in a new chat' }).click();
    await expect(page.getByRole('heading', { name: 'What can I help with?' })).toBeVisible();
    await expect(page.getByTestId('read-only-notice')).toHaveCount(0);
    await ask(page, 'And part-time staff?');
    await stream.opened();
    const [body] = await stream.bodies();
    // A new unified thread: no thread id, and no bare conversation id (v2 would reject it).
    expect(body).toMatchObject({ message: 'And part-time staff?', scopeHint: 'knowledge' });
    expect(body).not.toHaveProperty('threadId');
    expect(body).not.toHaveProperty('conversationId');
    await stream.end();
  });

  test('a reflection conversation continues in a new chat with its source hint and period', async ({
    page,
  }) => {
    const stream = await installStream(page);
    await page.goto('/ai-chat');
    await page.getByRole('button', { name: /^Reflection trends/ }).click();
    await expect(chat(page).getByText('Old Reflection trends')).toBeVisible();
    await expect(page.getByTestId('read-only-notice')).toBeVisible();
    await page.getByRole('button', { name: 'Continue in a new chat' }).click();
    await ask(page, 'Any update?');
    await stream.opened();
    const [body] = await stream.bodies();
    expect(body).toMatchObject({
      scopeHint: 'performance',
      periodKey: MONTH,
      monthsBack: 3,
    });
    expect(body).not.toHaveProperty('threadId');
    expect(body).not.toHaveProperty('conversationId');
    await stream.end();
  });

  test.describe('when the server refuses a follow-up with its stable code', () => {
    test.use({
      allowedResponses: [[/^400 POST \/api\/ai\/unified-chat$/], { scope: 'test' }],
    });

    test('the thread turns read-only with a fixed message', async ({ page }) => {
      await page.route('**/api/ai/unified-chat', (route) =>
        route.fulfill({
          status: 400,
          json: { error: 'Invalid chat request', code: 'legacy_conversation_read_only' },
        })
      );
      await page.goto('/ai-chat');
      await page.getByRole('button', { name: /^Leave thread/ }).click();
      await expect(chat(page).getByText('A unified answer.')).toBeVisible();
      await expect(page.getByLabel('Ask the AI assistant')).toBeVisible();
      await ask(page, 'A follow-up');
      await expect(chat(page).getByRole('alert')).toContainText('read-only');
      await expect(page.getByTestId('read-only-notice')).toBeVisible();
      await expect(page.getByLabel('Ask the AI assistant')).toBeHidden();
      await expect(page.getByRole('button', { name: 'Continue in a new chat' })).toBeEnabled();
    });
  });
});
