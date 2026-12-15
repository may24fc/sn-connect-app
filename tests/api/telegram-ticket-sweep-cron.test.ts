import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryStore, deliveryRow } from '../fixtures/telegram-delivery-store';

const mocks = vi.hoisted(() => ({
  createSupabaseAdminClient: vi.fn(),
  sendCommunityTelegramMessage: vi.fn(),
  consumeRateLimit: vi.fn(),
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

import { GET } from '@/app/api/cron/telegram-ticket-sweep/route';

const SECRET = randomUUID();
const URL = 'http://localhost/api/cron/telegram-ticket-sweep';

function req(headers: Record<string, string> = {}, url = URL) {
  return new NextRequest(url, { headers });
}

describe('GET /api/cron/telegram-ticket-sweep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('CRON_SECRET', SECRET);
    vi.stubEnv('TELEGRAM_COMMUNITY_CHAT_ID', '-1009999999999');
    vi.stubEnv('TELEGRAM_TICKET_PROGRESS_TOPIC_ID', '42');
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', 'community-bot-token-marker');
    mocks.sendCommunityTelegramMessage.mockResolvedValue({ sent: true, messageId: 9 });
    mocks.consumeRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ['no header', {}],
    ['a wrong secret', { authorization: 'Bearer not-the-secret' }],
  ])('refuses %s with 401 and never touches the database', async (_label, headers) => {
    const response = await GET(req(headers));

    expect(response.status).toBe(401);
    expect(mocks.createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('refuses every request when CRON_SECRET is not configured', async () => {
    vi.stubEnv('CRON_SECRET', '');

    const response = await GET(req({ authorization: 'Bearer ' }));

    expect(response.status).toBe(401);
    expect(mocks.createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('rejects unexpected query parameters', async () => {
    const response = await GET(req({ authorization: `Bearer ${SECRET}` }, `${URL}?limit=500`));

    expect(response.status).toBe(400);
    expect(mocks.createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('delivers at most 50 pending or failed rows per run, oldest first', async () => {
    const rows = Array.from({ length: 60 }, (_, index) =>
      deliveryRow({
        id: `e${String(index).padStart(2, '0')}`,
        ticket_id: randomUUID(),
        status: index % 2 === 0 ? 'pending' : 'failed',
        attempts: index % 2 === 0 ? 0 : 3,
        created_at: new Date(Date.UTC(2026, 11, 15, 0, index)).toISOString(),
      })
    );
    const store = createDeliveryStore([
      ...rows,
      deliveryRow({
        id: 'exhausted',
        status: 'failed',
        attempts: 8,
        created_at: '2026-12-14T00:00:00.000Z',
      }),
      deliveryRow({
        id: 'in-flight',
        status: 'sending',
        attempts: 1,
        created_at: '2026-12-14T00:00:00.000Z',
        updated_at: new Date().toISOString(),
      }),
    ]);
    mocks.createSupabaseAdminClient.mockReturnValue(store.client);

    const response = await GET(req({ authorization: `Bearer ${SECRET}` }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      selected: 50,
      sent: 50,
      skipped: 0,
      failed: 0,
      deferred: 0,
      recovered: 0,
    });
    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(50);
    const statusOf = (id: string) => store.rows.find((row) => row.id === id)?.status;
    expect(statusOf('e00')).toBe('sent');
    expect(statusOf('e49')).toBe('sent');
    expect(statusOf('e50')).toBe('pending');
    expect(statusOf('exhausted')).toBe('failed');
    expect(statusOf('in-flight')).toBe('sending');
  });

  it('returns rows stalled in sending for 15 minutes to failed, then retries them', async () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const store = createDeliveryStore([
      deliveryRow({ id: 'stalled', status: 'sending', attempts: 2, updated_at: minutesAgo(16) }),
      deliveryRow({ id: 'dead', status: 'sending', attempts: 8, updated_at: minutesAgo(60) }),
      deliveryRow({ id: 'recent', status: 'sending', attempts: 1, updated_at: minutesAgo(5) }),
    ]);
    mocks.createSupabaseAdminClient.mockReturnValue(store.client);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await GET(req({ authorization: `Bearer ${SECRET}` }));

    await expect(response.json()).resolves.toMatchObject({ recovered: 2, selected: 1, sent: 1 });
    expect(warnSpy).toHaveBeenCalledWith('[Telegram Tickets] Stalled deliveries recovered', {
      recovered: 2,
    });
    const rowOf = (id: string) => store.rows.find((row) => row.id === id);
    // Recovery keeps the attempt the claim already counted; the retry adds one more.
    expect(rowOf('stalled')).toMatchObject({ status: 'sent', attempts: 3 });
    // A row that keeps dying ages out: recovered to failed, but past the attempt limit.
    expect(rowOf('dead')).toMatchObject({ status: 'failed', attempts: 8 });
    expect(rowOf('dead')?.last_error).toBe('stalled_in_sending');
    expect(rowOf('recent')).toMatchObject({ status: 'sending', attempts: 1 });
    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    'TELEGRAM_COMMUNITY_CHAT_ID',
    'TELEGRAM_TICKET_PROGRESS_TOPIC_ID',
    'TELEGRAM_COMMUNITY_BOT_TOKEN',
  ])('exits without touching rows when %s is missing', async (variable) => {
    vi.stubEnv(variable, '');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await GET(req({ authorization: `Bearer ${SECRET}` }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ skipped: 'not_configured' });
    expect(mocks.createSupabaseAdminClient).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith('[Telegram Tickets] Sweep skipped', {
      code: 'not_configured',
    });
  });

  it('ages out an unroutable row: one attempt per run until it stops taking a slot', async () => {
    const store = createDeliveryStore([
      deliveryRow({
        id: 'unroutable',
        event_type: 'resolution_reply',
        payload: { reference: 'AB12CD34', title: 'Printer offline' },
        created_at: '2026-12-14T00:00:00.000Z',
      }),
    ]);
    mocks.createSupabaseAdminClient.mockReturnValue(store.client);
    const attemptsAfterEachRun: number[] = [];

    for (let run = 0; run < 9; run += 1) {
      await GET(req({ authorization: `Bearer ${SECRET}` }));
      attemptsAfterEachRun.push(store.rows[0]?.attempts ?? -1);
    }
    const tenth = await GET(req({ authorization: `Bearer ${SECRET}` }));

    expect(attemptsAfterEachRun).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 8]);
    expect(store.rows[0]).toMatchObject({ status: 'failed', last_error: 'unroutable_event' });
    await expect(tenth.json()).resolves.toMatchObject({ selected: 0 });
    expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
  });

  it('stops at the shared bot budget and leaves the rest pending for the next run', async () => {
    const store = createDeliveryStore(
      Array.from({ length: 30 }, (_, index) =>
        deliveryRow({ id: `e${index}`, ticket_id: randomUUID() })
      )
    );
    mocks.createSupabaseAdminClient.mockReturnValue(store.client);
    let budget = 20;
    mocks.consumeRateLimit.mockImplementation(async () => {
      budget -= 1;
      return { allowed: budget >= 0, retryAfterSeconds: budget >= 0 ? 0 : 3 };
    });

    const response = await GET(req({ authorization: `Bearer ${SECRET}` }));

    await expect(response.json()).resolves.toMatchObject({ selected: 30, sent: 20, deferred: 10 });
    expect(store.rows.filter((row) => row.status === 'pending' && row.attempts === 0)).toHaveLength(
      10
    );
  });

  it('starts no row after 35 s, and every started row finishes inside the budget', async () => {
    const store = createDeliveryStore(
      Array.from({ length: 10 }, (_, index) =>
        deliveryRow({ id: `e${index}`, ticket_id: randomUUID() })
      )
    );
    mocks.createSupabaseAdminClient.mockReturnValue(store.client);
    // Each Telegram call takes 12 s on a fake clock: rows start at 0, 12, 24 and 36 s.
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    mocks.sendCommunityTelegramMessage.mockImplementation(async () => {
      clock += 12_000;
      return { sent: true, messageId: 9 };
    });

    const response = await GET(req({ authorization: `Bearer ${SECRET}` }));

    await expect(response.json()).resolves.toMatchObject({ sent: 3, deferred: 7 });
    expect(store.rows.filter((row) => row.status === 'sending')).toHaveLength(0);
  });

  it('answers 500 with a fixed message when the batch cannot be loaded', async () => {
    const store = createDeliveryStore([deliveryRow({ id: 'e1' })]);
    store.failNextSelect();
    mocks.createSupabaseAdminClient.mockReturnValue(store.client);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(req({ authorization: `Bearer ${SECRET}` }));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Telegram ticket sweep failed' });
    expect(errorSpy).toHaveBeenCalledWith('[Telegram Tickets] Sweep failed', {
      code: 'sweep_failed',
    });
  });
});
