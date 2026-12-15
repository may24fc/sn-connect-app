import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryStore, deliveryRow } from '../fixtures/telegram-delivery-store';

const mocks = vi.hoisted(() => ({
  createSupabaseAdminClient: vi.fn(),
  sendCommunityTelegramMessage: vi.fn(),
  after: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: mocks.createSupabaseAdminClient,
}));
vi.mock('@/lib/telegram', () => ({
  sendCommunityTelegramMessage: mocks.sendCommunityTelegramMessage,
}));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: mocks.after,
}));

import {
  INLINE_TICKET_DELIVERY_LIMIT,
  TICKET_DELIVERY_SEND_TIMEOUT_MS,
  TicketDeliveryNotConfiguredError,
  deliverPendingTicketEvents,
  deliverTicketEvent,
  scheduleTicketDelivery,
} from '@/lib/telegram-community';

const TICKET_A = '00000000-0000-4000-8000-0000000000aa';
const TICKET_B = '00000000-0000-4000-8000-0000000000bb';

function useStore(store: ReturnType<typeof createDeliveryStore>) {
  mocks.createSupabaseAdminClient.mockReturnValue(store.client);
}

describe('Telegram ticket delivery without Inngest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TELEGRAM_COMMUNITY_CHAT_ID', '-1009999999999');
    vi.stubEnv('TELEGRAM_TICKET_PROGRESS_TOPIC_ID', '42');
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', 'community-bot-token-marker');
    mocks.sendCommunityTelegramMessage.mockResolvedValue({ sent: true, messageId: 501 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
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

    const result = await deliverPendingTicketEvents({ ticketId: TICKET_A, limit: 10 });

    expect(result).toEqual({ selected: 2, sent: 2, skipped: 0, failed: 0 });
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
    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(2);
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
    expect(outcomes).toEqual(expect.arrayContaining([{ sent: true }, { skipped: true }]));
    expect(store.rows[0]).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('treats a repeat delivery of a sent row as a no-op', async () => {
    const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
    useStore(store);

    await deliverTicketEvent('e1');
    const repeat = await deliverTicketEvent('e1');

    expect(repeat).toEqual({ skipped: true });
    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(1);
  });

  it('respects the limit, skips exhausted rows, and continues past a failed send', async () => {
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
      .mockResolvedValueOnce({ sent: false, error: 'Bad Request' })
      .mockResolvedValueOnce({ sent: true, messageId: 7 });

    const result = await deliverPendingTicketEvents({ limit: 2 });

    expect(result).toEqual({ selected: 2, sent: 1, skipped: 0, failed: 1 });
    expect(store.rows.map((row) => [row.id, row.status])).toEqual([
      ['old', 'failed'],
      ['e1', 'failed'],
      ['e2', 'sent'],
      ['e3', 'pending'],
    ]);
  });

  it('stops starting new rows once the deadline has passed', async () => {
    const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
    useStore(store);

    const result = await deliverPendingTicketEvents({ limit: 10, deadline: Date.now() - 1 });

    expect(result).toEqual({ selected: 1, sent: 0, skipped: 0, failed: 0 });
    expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
  });

  it('exits before touching any row when the forum is not configured', async () => {
    vi.stubEnv('TELEGRAM_COMMUNITY_CHAT_ID', '');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await deliverPendingTicketEvents({ ticketId: TICKET_A, limit: 10 });

    expect(result).toEqual({ selected: 0, sent: 0, skipped: 0, failed: 0, notConfigured: true });
    expect(mocks.createSupabaseAdminClient).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith('[Telegram Tickets] Delivery skipped', {
      code: 'not_configured',
    });
    warnSpy.mockRestore();
  });

  it('never charges an attempt for missing config when called directly', async () => {
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', '');
    const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
    useStore(store);

    await expect(deliverTicketEvent('e1')).rejects.toBeInstanceOf(TicketDeliveryNotConfiguredError);
    expect(store.rows[0]).toMatchObject({ status: 'pending', attempts: 0 });
  });

  describe('scheduleTicketDelivery', () => {
    it('registers bounded delivery with after() and runs it after the response', async () => {
      const store = createDeliveryStore(
        Array.from({ length: INLINE_TICKET_DELIVERY_LIMIT + 2 }, (_, index) =>
          deliveryRow({
            id: `e${index}`,
            created_at: `2026-12-15T01:${String(index).padStart(2, '0')}:00.000Z`,
          })
        )
      );
      useStore(store);

      scheduleTicketDelivery(TICKET_A);
      expect(mocks.after).toHaveBeenCalledTimes(1);
      expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();

      const task = mocks.after.mock.calls[0]?.[0] as () => Promise<void>;
      await task();

      expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(
        INLINE_TICKET_DELIVERY_LIMIT
      );
      expect(store.rows.filter((row) => row.status === 'pending')).toHaveLength(2);
    });

    it('swallows a database failure inside the after() task', async () => {
      const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
      store.failNextSelect();
      useStore(store);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      scheduleTicketDelivery(TICKET_A);
      const task = mocks.after.mock.calls[0]?.[0] as () => Promise<void>;

      await expect(task()).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith('[Telegram Tickets] Inline delivery failed');
      errorSpy.mockRestore();
    });

    it('does not throw when after() is unavailable', () => {
      mocks.after.mockImplementationOnce(() => {
        throw new Error('after() called outside a request scope');
      });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      expect(() => scheduleTicketDelivery(TICKET_A)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledWith(
        '[Telegram Tickets] Could not schedule inline delivery'
      );
      errorSpy.mockRestore();
    });
  });
});
