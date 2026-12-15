import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryStore, deliveryRow } from '../fixtures/telegram-delivery-store';

const mocks = vi.hoisted(() => ({
  createSupabaseAdminClient: vi.fn(),
  createSupabaseServerClient: vi.fn(),
  sendCommunityTelegramMessage: vi.fn(),
  consumeRateLimit: vi.fn(),
  getUser: vi.fn(),
  profile: { role: 'super_admin', status: 'active', deleted_at: null } as Record<
    string,
    unknown
  > | null,
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: mocks.createSupabaseAdminClient,
  createSupabaseServerClient: mocks.createSupabaseServerClient,
}));
vi.mock('@/lib/telegram', () => ({
  sendCommunityTelegramMessage: mocks.sendCommunityTelegramMessage,
}));
vi.mock('@/lib/api/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/rate-limit')>()),
  consumeRateLimit: mocks.consumeRateLimit,
}));

import { POST as retryPost } from '@/app/api/admin/telegram-ticket-deliveries/[id]/retry/route';
import { GET as sweep } from '@/app/api/cron/telegram-ticket-sweep/route';

const EVENT_ID = '00000000-0000-4000-8000-00000000e001';
const ADMIN_ID = '00000000-0000-4000-8000-0000000000a1';
const CRON_SECRET = randomUUID();

/** The caller's own session client: `users` reads go through RLS, never the service role. */
function sessionClient() {
  const users = {
    select: () => users,
    eq: () => users,
    maybeSingle: async () => ({ data: mocks.profile, error: null }),
  };
  return {
    auth: { getUser: mocks.getUser },
    from: (table: string) => {
      if (table !== 'users') throw new Error(`Unexpected session table ${table}`);
      return users;
    },
  };
}

function retry(id = EVENT_ID) {
  return retryPost(
    new Request(`http://localhost/api/admin/telegram-ticket-deliveries/${id}/retry`, {
      method: 'POST',
    }),
    { params: Promise.resolve({ id }) }
  );
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('POST /api/admin/telegram-ticket-deliveries/[id]/retry', () => {
  let store: ReturnType<typeof createDeliveryStore>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TELEGRAM_COMMUNITY_CHAT_ID', '-1009999999999');
    vi.stubEnv('TELEGRAM_TICKET_PROGRESS_TOPIC_ID', '42');
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', 'community-bot-token-marker');
    vi.stubEnv('CRON_SECRET', CRON_SECRET);
    mocks.profile = { role: 'super_admin', status: 'active', deleted_at: null };
    mocks.getUser.mockResolvedValue({ data: { user: { id: ADMIN_ID } } });
    mocks.createSupabaseServerClient.mockImplementation(async () => sessionClient());
    mocks.sendCommunityTelegramMessage.mockResolvedValue({ sent: true, messageId: 77 });
    mocks.consumeRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    store = createDeliveryStore([
      deliveryRow({ id: EVENT_ID, status: 'failed', attempts: 8, last_error: 'telegram_http_4xx' }),
    ]);
    mocks.createSupabaseAdminClient.mockReturnValue(store.client);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('delivers a failed event inline in one claim, past the automatic attempt cap', async () => {
    const response = await retry();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, status: 'sent' });
    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(1);
    expect(store.rows[0]).toMatchObject({ status: 'sent', attempts: 9, telegram_message_id: 77 });
  });

  it('returns 401 without a session and never builds the service-role client', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null } });

    const response = await retry();

    expect(response.status).toBe(401);
    expect(mocks.createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it.each([
    ['an admin', { role: 'admin', status: 'active', deleted_at: null }],
    ['an employee', { role: 'employee', status: 'active', deleted_at: null }],
    ['an inactive super-admin', { role: 'super_admin', status: 'inactive', deleted_at: null }],
    ['a terminated super-admin', { role: 'super_admin', status: 'terminated', deleted_at: null }],
    ['a user RLS hides (deleted)', null],
  ])(
    'returns 403 for %s without ever building the service-role client',
    async (_label, profile) => {
      mocks.profile = profile;

      const response = await retry();

      expect(response.status).toBe(403);
      expect(mocks.createSupabaseAdminClient).not.toHaveBeenCalled();
      expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
      expect(store.rows[0]).toMatchObject({ status: 'failed', attempts: 8 });
    }
  );

  it('returns 400 for a malformed id', async () => {
    const response = await retry('not-a-uuid');

    expect(response.status).toBe(400);
    expect(mocks.createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('returns 503 and leaves the row untouched when the forum is not configured', async () => {
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', '');

    const response = await retry();

    expect(response.status).toBe(503);
    expect(store.rows[0]).toMatchObject({ status: 'failed', attempts: 8 });
  });

  it('returns 409 when the event is not failed', async () => {
    store.rows[0]!.status = 'sent';

    const response = await retry();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'already_done' });
    expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
  });

  it('returns 502 with a fixed code and keeps the event retryable when Telegram refuses', async () => {
    mocks.sendCommunityTelegramMessage.mockResolvedValue({
      sent: false,
      error: 'telegram_http_4xx',
    });

    const response = await retry();

    expect(response.status).toBe(502);
    expect(store.rows[0]).toMatchObject({
      status: 'failed',
      attempts: 9,
      last_error: 'telegram_http_4xx',
    });
    expect(console.error).toHaveBeenCalledWith('[Telegram Tickets] Retry delivery failed', {
      code: 'send_failed',
    });
  });

  it('returns 429 and refunds the attempt when Telegram rate limits', async () => {
    mocks.sendCommunityTelegramMessage.mockResolvedValue({
      sent: false,
      error: 'telegram_rate_limited',
    });

    const response = await retry();

    expect(response.status).toBe(429);
    expect(store.rows[0]).toMatchObject({ status: 'failed', attempts: 8 });
  });

  it('never tells the admin to retry when the post went out but was not recorded', async () => {
    store.failUpdates((values) => values.status === 'sent', 10);

    const response = await retry();
    const body = (await response.json()) as { error: string; code: string };

    expect(response.status).toBe(500);
    expect(body.code).toBe('sent_unrecorded');
    expect(body.error).toContain('Do not retry');
  });

  it('answers 500 "do not retry yet" when the failure itself cannot be recorded', async () => {
    store.failUpdates((values) => values.status === 'failed', 1);
    mocks.sendCommunityTelegramMessage.mockResolvedValue({
      sent: false,
      error: 'telegram_http_5xx',
    });

    const response = await retry();
    const body = (await response.json()) as { error: string; code: string };

    expect(response.status).toBe(500);
    expect(body).toEqual({
      code: 'outcome_unrecorded',
      error: 'Status not recorded; it will be recovered automatically, do not retry yet',
    });
    expect(store.rows[0]).toMatchObject({ status: 'sending', attempts: 9 });
  });

  it('recovers an interrupted retry at attempts = 8 instead of stranding the row (B1)', async () => {
    const hung = deferred<{ sent: boolean }>();
    mocks.sendCommunityTelegramMessage.mockImplementationOnce(() => hung.promise);

    // The retry claims failed -> sending in one step, then its invocation dies mid-send.
    void retry();
    await vi.waitFor(() => expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(1));
    expect(store.rows[0]).toMatchObject({ status: 'sending', attempts: 9 });
    // Never `pending`: there is no intermediate state the sweep cannot see.
    store.rows[0]!.updated_at = new Date(Date.now() - 20 * 60_000).toISOString();

    // The daily sweep recovers it to `failed`. At 9 attempts it is past the automatic cap.
    const sweepResponse = await sweep(
      new NextRequest('http://localhost/api/cron/telegram-ticket-sweep', {
        headers: { authorization: `Bearer ${CRON_SECRET}` },
      })
    );
    await expect(sweepResponse.json()).resolves.toMatchObject({ recovered: 1, selected: 0 });
    expect(store.rows[0]).toMatchObject({ status: 'failed', attempts: 9 });

    // So a super-admin can still retry it.
    mocks.sendCommunityTelegramMessage.mockResolvedValue({ sent: true, messageId: 78 });
    const second = await retry();
    expect(second.status).toBe(200);
    expect(store.rows[0]).toMatchObject({ status: 'sent', attempts: 10, telegram_message_id: 78 });
  });
});
