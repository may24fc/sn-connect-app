import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryStore, deliveryRow } from '../fixtures/telegram-delivery-store';

const mocks = vi.hoisted(() => ({
  createSupabaseAdminClient: vi.fn(),
  sendCommunityTelegramMessage: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: mocks.createSupabaseAdminClient,
}));
vi.mock('@/lib/telegram', () => ({
  sendCommunityTelegramMessage: mocks.sendCommunityTelegramMessage,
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
    mocks.sendCommunityTelegramMessage.mockResolvedValue({ sent: true, messageId: 9 });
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
    });
    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(50);
    const statusOf = (id: string) => store.rows.find((row) => row.id === id)?.status;
    expect(statusOf('e00')).toBe('sent');
    expect(statusOf('e49')).toBe('sent');
    expect(statusOf('e50')).toBe('pending');
    expect(statusOf('exhausted')).toBe('failed');
    expect(statusOf('in-flight')).toBe('sending');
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
      code: 'sweep_load_failed',
    });
  });
});
