import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryStore, deliveryRow } from '../fixtures/telegram-delivery-store';

const mocks = vi.hoisted(() => ({
  createSupabaseAdminClient: vi.fn(),
  createSupabaseServerClient: vi.fn(),
  sendCommunityTelegramMessage: vi.fn(),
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

import { POST } from '@/app/api/admin/telegram-ticket-deliveries/[id]/retry/route';

const EVENT_ID = '00000000-0000-4000-8000-00000000e001';
const ADMIN_ID = '00000000-0000-4000-8000-0000000000a1';

function usersTable() {
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: async () => ({ data: mocks.profile, error: null }),
  };
  return chain;
}

function adminClientFor(store: ReturnType<typeof createDeliveryStore>) {
  return {
    from: (table: string) => (table === 'users' ? usersTable() : store.client.from(table)),
  };
}

function retry(id = EVENT_ID) {
  return POST(
    new Request(`http://localhost/api/admin/telegram-ticket-deliveries/${id}/retry`, {
      method: 'POST',
    }),
    { params: Promise.resolve({ id }) }
  );
}

describe('POST /api/admin/telegram-ticket-deliveries/[id]/retry', () => {
  let store: ReturnType<typeof createDeliveryStore>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TELEGRAM_COMMUNITY_CHAT_ID', '-1009999999999');
    vi.stubEnv('TELEGRAM_TICKET_PROGRESS_TOPIC_ID', '42');
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', 'community-bot-token-marker');
    mocks.profile = { role: 'super_admin', status: 'active', deleted_at: null };
    mocks.getUser.mockResolvedValue({ data: { user: { id: ADMIN_ID } } });
    mocks.createSupabaseServerClient.mockResolvedValue({ auth: { getUser: mocks.getUser } });
    mocks.sendCommunityTelegramMessage.mockResolvedValue({ sent: true, messageId: 77 });
    store = createDeliveryStore([
      deliveryRow({ id: EVENT_ID, status: 'failed', attempts: 8, last_error: 'Bad Request' }),
    ]);
    mocks.createSupabaseAdminClient.mockReturnValue(adminClientFor(store));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('delivers a failed event inline, even past the sweep attempt limit', async () => {
    const response = await retry();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, status: 'sent' });
    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(1);
    expect(store.rows[0]).toMatchObject({ status: 'sent', attempts: 9, telegram_message_id: 77 });
  });

  it('returns 401 without a session', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null } });

    const response = await retry();

    expect(response.status).toBe(401);
    expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['an admin', { role: 'admin', status: 'active', deleted_at: null }],
    ['an inactive super-admin', { role: 'super_admin', status: 'inactive', deleted_at: null }],
    ['a deleted super-admin', { role: 'super_admin', status: 'active', deleted_at: '2026-12-01' }],
  ])('returns 403 for %s and leaves the row untouched', async (_label, profile) => {
    mocks.profile = profile;

    const response = await retry();

    expect(response.status).toBe(403);
    expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
    expect(store.rows[0]?.status).toBe('failed');
  });

  it('returns 400 for a malformed id', async () => {
    const response = await retry('not-a-uuid');

    expect(response.status).toBe(400);
    expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
  });

  it('returns 503 and leaves the row untouched when the forum is not configured', async () => {
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', '');

    const response = await retry();

    expect(response.status).toBe(503);
    expect(store.rows[0]).toMatchObject({ status: 'failed', attempts: 8 });
    expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
  });

  it('returns 409 when the event is not failed', async () => {
    store.rows[0]!.status = 'sent';

    const response = await retry();

    expect(response.status).toBe(409);
    expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
  });

  it('returns 502 and keeps the event retryable when Telegram rejects it', async () => {
    mocks.sendCommunityTelegramMessage.mockResolvedValue({ sent: false, error: 'Bad Request' });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await retry();

    expect(response.status).toBe(502);
    expect(store.rows[0]?.status).toBe('failed');
    expect(errorSpy).toHaveBeenCalledWith('[Telegram Tickets] Retry delivery failed', {
      code: 'retry_send_failed',
    });
  });
});
