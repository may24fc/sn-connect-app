import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryStore, deliveryRow } from '../fixtures/telegram-delivery-store';

const mocks = vi.hoisted(() => ({
  createSupabaseAdminClient: vi.fn(),
  sendCommunityTelegramMessage: vi.fn(),
  consumeRateLimit: vi.fn(),
  after: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: mocks.createSupabaseAdminClient,
}));
vi.mock('@/lib/telegram', () => ({
  sendCommunityTelegramMessage: mocks.sendCommunityTelegramMessage,
}));
vi.mock('@/lib/api/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/rate-limit')>()),
  consumeRateLimit: mocks.consumeRateLimit,
}));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: mocks.after,
}));

import { RATE_LIMITS } from '@/lib/api/rate-limit';
import {
  INLINE_TICKET_DELIVERY_LIMIT,
  TICKET_DELIVERY_SEND_TIMEOUT_MS,
  TicketDeliveryNotConfiguredError,
  claimTicketDelivery,
  deliverPendingTicketEvents,
  deliverTicketEvent,
  recoverStalledTicketDeliveries,
  scheduleTicketDelivery,
} from '@/lib/telegram-community';

const TICKET_A = '00000000-0000-4000-8000-0000000000aa';
const TICKET_B = '00000000-0000-4000-8000-0000000000bb';
const ALEX_ID = '00000000-0000-4000-8000-00000000a1e0';
const FAR = () => Date.now() + 60_000;

type Store = ReturnType<typeof createDeliveryStore>;
type AdminClient = Parameters<typeof claimTicketDelivery>[0];

function useStore(store: Store) {
  mocks.createSupabaseAdminClient.mockReturnValue(store.client);
}

const asAdmin = (store: Store) => store.client as unknown as AdminClient;

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe('Telegram ticket delivery without Inngest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TELEGRAM_COMMUNITY_CHAT_ID', '-1009999999999');
    vi.stubEnv('TELEGRAM_TICKET_PROGRESS_TOPIC_ID', '42');
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', 'community-bot-token-marker');
    mocks.sendCommunityTelegramMessage.mockResolvedValue({ sent: true, messageId: 501 });
    mocks.consumeRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('delivers a ticket’s pending rows and marks them sent', async () => {
    const store = createDeliveryStore([
      deliveryRow({ id: 'e1', created_at: '2026-12-15T01:00:00.000Z' }),
      deliveryRow({
        id: 'e2',
        status: 'failed',
        attempts: 2,
        created_at: '2026-12-15T01:01:00.000Z',
      }),
      deliveryRow({ id: 'e3', ticket_id: TICKET_B }),
      deliveryRow({ id: 'e4', status: 'sent' }),
    ]);
    useStore(store);

    const result = await deliverPendingTicketEvents({
      ticketId: TICKET_A,
      limit: 10,
      deadline: FAR(),
    });

    expect(result).toEqual({ selected: 2, sent: 2, skipped: 0, failed: 0, deferred: 0 });
    expect(store.rows.find((row) => row.id === 'e1')).toMatchObject({
      status: 'sent',
      attempts: 1,
      telegram_message_id: 501,
    });
    expect(store.rows.find((row) => row.id === 'e2')).toMatchObject({
      status: 'sent',
      attempts: 3,
    });
    expect(store.rows.find((row) => row.id === 'e3')?.status).toBe('pending');
    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: '-1009999999999', messageThreadId: 42 }),
      { timeoutMs: TICKET_DELIVERY_SEND_TIMEOUT_MS }
    );
  });

  it('lets only one of two racing deliveries post the same row', async () => {
    const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
    useStore(store);

    const outcomes = await Promise.all([deliverTicketEvent('e1'), deliverTicketEvent('e1')]);

    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(1);
    expect(outcomes.sort()).toEqual(['lost_claim', 'sent']);
    expect(store.rows[0]).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('treats a repeat delivery of a sent row as a no-op', async () => {
    const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
    useStore(store);

    await deliverTicketEvent('e1');
    const repeat = await deliverTicketEvent('e1');

    expect(repeat).toBe('already_done');
    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(1);
  });

  it('stores a fixed code, respects the limit, skips capped rows, and moves past a failure', async () => {
    const store = createDeliveryStore([
      deliveryRow({
        id: 'old',
        status: 'failed',
        attempts: 8,
        created_at: '2026-12-15T00:00:00.000Z',
      }),
      deliveryRow({ id: 'e1', created_at: '2026-12-15T01:00:00.000Z' }),
      deliveryRow({ id: 'e2', created_at: '2026-12-15T01:01:00.000Z' }),
      deliveryRow({ id: 'e3', created_at: '2026-12-15T01:02:00.000Z' }),
    ]);
    useStore(store);
    mocks.sendCommunityTelegramMessage
      .mockResolvedValueOnce({ sent: false, error: 'telegram_http_4xx' })
      .mockResolvedValueOnce({ sent: true, messageId: 7 });

    const result = await deliverPendingTicketEvents({ limit: 2, deadline: FAR() });

    expect(result).toEqual({ selected: 2, sent: 1, skipped: 0, failed: 1, deferred: 0 });
    expect(store.rows.map((row) => [row.id, row.status, row.last_error])).toEqual([
      ['old', 'failed', null],
      ['e1', 'failed', 'telegram_http_4xx'],
      ['e2', 'sent', null],
      ['e3', 'pending', null],
    ]);
  });

  describe('time budget', () => {
    it('starts no row after startBefore and leaves the rest untouched', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1' }), deliveryRow({ id: 'e2' })]);
      useStore(store);

      const result = await deliverPendingTicketEvents({
        limit: 10,
        deadline: FAR(),
        startBefore: Date.now() - 1,
      });

      expect(result).toMatchObject({ selected: 2, sent: 0, deferred: 2 });
      expect(store.rows.every((row) => row.status === 'pending' && row.attempts === 0)).toBe(true);
    });

    it('never claims a row without time for a send and its completion write', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
      useStore(store);

      const outcome = await deliverTicketEvent('e1', { deadline: Date.now() + 5_000 });

      expect(outcome).toBe('out_of_time');
      expect(store.rows[0]).toMatchObject({ status: 'pending', attempts: 0 });
      expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
    });
  });

  describe('configuration', () => {
    it('exits before touching any row when the forum is not configured', async () => {
      vi.stubEnv('TELEGRAM_COMMUNITY_CHAT_ID', '');

      const result = await deliverPendingTicketEvents({
        ticketId: TICKET_A,
        limit: 10,
        deadline: FAR(),
      });

      expect(result).toMatchObject({ selected: 0, notConfigured: true });
      expect(mocks.createSupabaseAdminClient).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith('[Telegram Tickets] Delivery skipped', {
        code: 'not_configured',
      });
    });

    it('never charges an attempt for missing config when called directly', async () => {
      vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', '');
      const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
      useStore(store);

      await expect(deliverTicketEvent('e1')).rejects.toBeInstanceOf(
        TicketDeliveryNotConfiguredError
      );
      expect(store.rows[0]).toMatchObject({ status: 'pending', attempts: 0 });
    });
  });

  describe('compare-and-set claim (S1)', () => {
    it('refuses a 9th attempt: a worker that read 7 loses once another took the 8th', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1', status: 'failed', attempts: 7 })]);

      expect(await claimTicketDelivery(asAdmin(store), { id: 'e1', observedAttempts: 7 })).toBe(
        'claimed'
      );
      store.rows[0]!.status = 'failed';
      // A second worker read attempts = 7 before the first claim; its compare-and-set misses.
      expect(await claimTicketDelivery(asAdmin(store), { id: 'e1', observedAttempts: 7 })).toBe(
        'lost'
      );
      // Re-reading gives 8, which the automatic cap refuses.
      expect(await claimTicketDelivery(asAdmin(store), { id: 'e1', observedAttempts: 8 })).toBe(
        'lost'
      );
      expect(store.rows[0]).toMatchObject({ status: 'failed', attempts: 8 });
    });

    it('lets a manual claim override the cap, but only from failed', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1', status: 'failed', attempts: 8 })]);
      const claim = (observedAttempts: number) =>
        claimTicketDelivery(asAdmin(store), { id: 'e1', observedAttempts, manual: true });

      expect(await claim(8)).toBe('claimed');
      expect(store.rows[0]).toMatchObject({ status: 'sending', attempts: 9 });
      expect(await claim(9)).toBe('lost');
    });

    it('reports a database error on the claim as db_error, not as a lost claim', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
      store.failUpdates((values) => values.status === 'sending', 1);
      useStore(store);

      expect(await deliverTicketEvent('e1')).toBe('db_error');
      expect(console.error).toHaveBeenCalledWith('[Telegram Tickets] Delivery claim failed', {
        code: 'claim_failed',
      });
      expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
    });
  });

  describe('unroutable rows', () => {
    const unroutable = (attempts = 0) =>
      deliveryRow({
        id: 'u1',
        event_type: 'resolution_reply',
        payload: { reference: 'AB12CD34', title: 'Printer offline' },
        attempts,
      });

    it('charges one attempt with a fixed code', async () => {
      const store = createDeliveryStore([unroutable(2)]);
      useStore(store);

      expect(await deliverTicketEvent('u1')).toBe('unroutable');
      expect(store.rows[0]).toMatchObject({
        status: 'failed',
        attempts: 3,
        last_error: 'unroutable_event',
      });
    });

    it('checks the write: a database error is db_error and logged by code', async () => {
      const store = createDeliveryStore([unroutable()]);
      store.failUpdates((values) => values.last_error === 'unroutable_event', 1);
      useStore(store);

      expect(await deliverTicketEvent('u1')).toBe('db_error');
      expect(store.rows[0]).toMatchObject({ status: 'pending', attempts: 0 });
      expect(console.error).toHaveBeenCalledWith('[Telegram Tickets] Unroutable mark failed', {
        code: 'unroutable_write_failed',
      });
    });
  });

  describe('completion writes (B2)', () => {
    it('retries the sent write after Telegram accepted the post', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
      store.failUpdates((values) => values.status === 'sent', 2);
      useStore(store);

      expect(await deliverTicketEvent('e1')).toBe('sent');
      expect(store.rows[0]).toMatchObject({ status: 'sent', telegram_message_id: 501 });
      expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(1);
    });

    it('reports sent_unrecorded, not sent, when the sent write keeps failing', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
      store.failUpdates((values) => values.status === 'sent', 10);
      useStore(store);

      expect(await deliverTicketEvent('e1')).toBe('sent_unrecorded');
      expect(store.rows[0]).toMatchObject({ status: 'sending', attempts: 1 });
      expect(console.error).toHaveBeenCalledWith('[Telegram Tickets] Sent but not recorded', {
        code: 'sent_unrecorded',
      });
    });

    it('logs a failed failure-write by code and still reports send_failed', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
      store.failUpdates((values) => values.status === 'failed', 1);
      useStore(store);
      mocks.sendCommunityTelegramMessage.mockResolvedValue({
        sent: false,
        error: 'telegram_http_5xx',
      });

      expect(await deliverTicketEvent('e1')).toBe('send_failed');
      expect(console.error).toHaveBeenCalledWith('[Telegram Tickets] Failure not recorded', {
        code: 'failure_write_failed',
      });
    });
  });

  it('fences a worker that resumes after its row was recovered and re-claimed (S2)', async () => {
    const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
    useStore(store);
    const slowSend = deferred<{ sent: boolean; messageId?: number }>();
    mocks.sendCommunityTelegramMessage
      .mockImplementationOnce(() => slowSend.promise)
      .mockResolvedValueOnce({ sent: true, messageId: 902 });

    // Worker A claims (attempts 1) and hangs inside the Telegram call.
    const workerA = deliverTicketEvent('e1');
    await flush();
    expect(store.rows[0]).toMatchObject({ status: 'sending', attempts: 1 });

    // 16 minutes later the sweep recovers the row, and worker B claims (attempts 2) and sends.
    expect(await recoverStalledTicketDeliveries(Date.now() + 16 * 60_000)).toBe(1);
    expect(await deliverTicketEvent('e1')).toBe('sent');

    // Worker A's send finally succeeds: its fenced write (attempts = 1) matches nothing.
    slowSend.resolve({ sent: true, messageId: 901 });
    expect(await workerA).toBe('superseded');
    expect(store.rows[0]).toMatchObject({ status: 'sent', attempts: 2, telegram_message_id: 902 });
  });

  describe('rate limits', () => {
    it('treats a Telegram 429 as non-final: attempt refunded, run stops, rest deferred', async () => {
      const store = createDeliveryStore([
        deliveryRow({ id: 'e1', attempts: 3, status: 'failed' }),
        deliveryRow({ id: 'e2', created_at: '2026-12-15T02:00:00.000Z' }),
      ]);
      useStore(store);
      mocks.sendCommunityTelegramMessage.mockResolvedValue({
        sent: false,
        error: 'telegram_rate_limited',
      });

      const result = await deliverPendingTicketEvents({ limit: 10, deadline: FAR() });

      expect(result).toMatchObject({ selected: 2, sent: 0, failed: 0, deferred: 2 });
      expect(store.rows[0]).toMatchObject({
        status: 'failed',
        attempts: 3,
        last_error: 'telegram_rate_limited',
      });
      expect(store.rows[1]).toMatchObject({ status: 'pending', attempts: 0 });
      expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(1);
    });

    it('leaves rows untouched when the shared bot budget is spent', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1' }), deliveryRow({ id: 'e2' })]);
      useStore(store);
      const sendGate = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      const result = await deliverPendingTicketEvents({ limit: 10, deadline: FAR(), sendGate });

      expect(result).toMatchObject({ sent: 1, deferred: 1 });
      expect(store.rows[1]).toMatchObject({ status: 'pending', attempts: 0 });
    });
  });

  describe('scheduleTicketDelivery', () => {
    const runAfterTask = () => (mocks.after.mock.calls[0]?.[0] as () => Promise<void>)();

    it('runs at most 3 rows after the response, on the user and bot budgets', async () => {
      const store = createDeliveryStore(
        Array.from({ length: INLINE_TICKET_DELIVERY_LIMIT + 2 }, (_, index) =>
          deliveryRow({
            id: `e${index}`,
            created_at: `2026-12-15T01:${String(index).padStart(2, '0')}:00.000Z`,
          })
        )
      );
      useStore(store);

      scheduleTicketDelivery(TICKET_A, ALEX_ID);
      expect(mocks.after).toHaveBeenCalledTimes(1);
      expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
      await runAfterTask();

      expect(INLINE_TICKET_DELIVERY_LIMIT).toBe(3);
      expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(3);
      expect(store.rows.filter((row) => row.status === 'pending')).toHaveLength(2);
      expect(mocks.consumeRateLimit).toHaveBeenCalledWith(
        RATE_LIMITS.ticketTelegramInline,
        ALEX_ID
      );
      expect(
        mocks.consumeRateLimit.mock.calls.filter(
          ([policy]) => policy === RATE_LIMITS.telegramCommunityBot
        )
      ).toHaveLength(3);
    });

    it('over the per-user budget: skips delivery, rows stay pending, fixed code logged', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
      useStore(store);
      mocks.consumeRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 30 });

      scheduleTicketDelivery(TICKET_A, ALEX_ID);
      await runAfterTask();

      expect(store.rows[0]).toMatchObject({ status: 'pending', attempts: 0 });
      expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith('[Telegram Tickets] Inline delivery deferred', {
        code: 'user_budget_exhausted',
      });
    });

    it('swallows a database failure inside the after() task', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
      store.failNextSelect();
      useStore(store);

      scheduleTicketDelivery(TICKET_A, ALEX_ID);

      await expect(runAfterTask()).resolves.toBeUndefined();
      expect(console.error).toHaveBeenCalledWith('[Telegram Tickets] Inline delivery failed');
    });

    it('does not throw when after() is unavailable', () => {
      mocks.after.mockImplementationOnce(() => {
        throw new Error('after() called outside a request scope');
      });

      expect(() => scheduleTicketDelivery(TICKET_A, ALEX_ID)).not.toThrow();
      expect(console.error).toHaveBeenCalledWith(
        '[Telegram Tickets] Could not schedule inline delivery'
      );
    });
  });
});
