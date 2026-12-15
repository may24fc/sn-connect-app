import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryStore, deliveryRow } from '../fixtures/telegram-delivery-store';

const TICKET_ID = '00000000-0000-4000-8000-0000000000aa';
const ALEX_ID = '00000000-0000-4000-8000-00000000a1e0';

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  createSupabaseAdminClient: vi.fn(),
  sendCommunityTelegramMessage: vi.fn(),
  consumeRateLimit: vi.fn(),
  ticketAdmin: { from: vi.fn() },
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: mocks.after,
}));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: mocks.createSupabaseAdminClient,
  createSupabaseServerClient: vi.fn(),
}));
vi.mock('@/lib/telegram', () => ({
  sendCommunityTelegramMessage: mocks.sendCommunityTelegramMessage,
}));
vi.mock('@/lib/api/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/rate-limit')>()),
  consumeRateLimit: mocks.consumeRateLimit,
}));
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/notifications/create-notification', () => ({
  createNotification: vi.fn(),
  getUserDisplayName: vi.fn(async () => 'Alex Rivera'),
  getUserIdsByRoles: vi.fn(async () => []),
}));
vi.mock('@/app/api/tickets/_lib', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/api/tickets/_lib')>()),
  getTicketAuthedContext: vi.fn(async () => ({
    ok: true,
    context: {
      supabase: {},
      supabaseAdmin: mocks.ticketAdmin,
      user: { id: ALEX_ID },
      role: 'super_admin',
      isItHandler: true,
    },
  })),
  getEmployeeProfilesByUserId: vi.fn(async () => new Map()),
}));

import { PATCH } from '@/app/api/tickets/[id]/route';
import { POST } from '@/app/api/tickets/route';
import { RATE_LIMITS } from '@/lib/api/rate-limit';

const ticketRow = {
  id: TICKET_ID,
  title: 'Printer offline',
  description: 'The second-floor printer is offline.',
  team: 'it',
  category: 'hardware_software',
  feature_area: 'other',
  priority: 'medium',
  status: 'new',
  submitted_by: ALEX_ID,
  created_by: ALEX_ID,
  assigned_to: null,
  assigned_by: null,
  resolution_summary: null,
  has_attachments: false,
};

/** Any chain on `tickets` ends in the fixed ticket row. */
function ticketsTable(row: Record<string, unknown>) {
  const chain: Record<string, unknown> = {};
  for (const method of ['insert', 'update', 'select', 'eq', 'is']) chain[method] = () => chain;
  chain.single = async () => ({ data: row, error: null });
  chain.maybeSingle = async () => ({ data: row, error: null });
  return chain;
}

function jsonRequest(url: string, method: string, body: unknown) {
  return new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const createBody = {
  title: 'Printer offline',
  description: 'The second-floor printer is offline.',
  team: 'it',
  category: 'hardware_software',
  featureArea: 'other',
};

function createTicket() {
  return POST(jsonRequest('http://localhost/api/tickets', 'POST', createBody), {
    params: Promise.resolve({}),
  });
}

function updateTicket() {
  return PATCH(
    jsonRequest(`http://localhost/api/tickets/${TICKET_ID}`, 'PATCH', { status: 'in_progress' }),
    { params: Promise.resolve({ id: TICKET_ID }) }
  );
}

async function runAfterTask() {
  const task = mocks.after.mock.calls[0]?.[0] as () => Promise<void>;
  await task();
}

describe('ticket saves deliver Telegram progress inline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TELEGRAM_COMMUNITY_CHAT_ID', '-1009999999999');
    vi.stubEnv('TELEGRAM_TICKET_PROGRESS_TOPIC_ID', '42');
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', 'community-bot-token-marker');
    mocks.ticketAdmin.from.mockImplementation(() => ticketsTable(ticketRow));
    mocks.sendCommunityTelegramMessage.mockResolvedValue({ sent: true, messageId: 11 });
    mocks.consumeRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ['create', createTicket, 201],
    ['update', updateTicket, 200],
  ])('schedules delivery after a %s and posts the pending row', async (_label, save, status) => {
    const store = createDeliveryStore([deliveryRow({ id: 'e1', ticket_id: TICKET_ID })]);
    mocks.createSupabaseAdminClient.mockReturnValue(store.client);

    const response = await save();

    expect(response.status).toBe(status);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();

    await runAfterTask();
    expect(mocks.sendCommunityTelegramMessage).toHaveBeenCalledTimes(1);
    expect(store.rows[0]?.status).toBe('sent');
    expect(mocks.consumeRateLimit).toHaveBeenCalledWith(RATE_LIMITS.ticketTelegramInline, ALEX_ID);
  });

  it.each([
    ['create', createTicket, 201],
    ['update', updateTicket, 200],
  ])('a Telegram failure never fails the %s', async (_label, save, status) => {
    const store = createDeliveryStore([deliveryRow({ id: 'e1', ticket_id: TICKET_ID })]);
    store.failNextSelect();
    mocks.createSupabaseAdminClient.mockReturnValue(store.client);

    const response = await save();
    expect(response.status).toBe(status);
    await expect(runAfterTask()).resolves.toBeUndefined();
    expect(mocks.sendCommunityTelegramMessage).not.toHaveBeenCalled();
  });

  it('still saves when after() itself throws', async () => {
    mocks.after.mockImplementationOnce(() => {
      throw new Error('after() called outside a request scope');
    });

    const response = await createTicket();

    expect(response.status).toBe(201);
  });
});
