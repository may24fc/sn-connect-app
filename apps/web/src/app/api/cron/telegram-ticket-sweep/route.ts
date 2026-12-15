import { isAuthorizedCronRequest } from '@/lib/storage/uhp-staging-sweep';
import {
  deliverPendingTicketEvents,
  isTicketDeliveryConfigured,
  recoverStalledTicketDeliveries,
} from '@/lib/telegram-community';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/** Rows attempted per run, oldest first. */
const TICKET_SWEEP_BATCH_LIMIT = 50;
/**
 * No new row starts after this budget. Each Telegram send is capped at 10 s, so the last row
 * still finishes inside `maxDuration`.
 */
const SWEEP_TIME_BUDGET_MS = 40_000;

/** The cron sends no query parameters; anything else is rejected. */
const querySchema = z.object({}).strict();

/**
 * Daily Vercel cron: the backstop for Telegram ticket progress posts. Ticket saves deliver their
 * own events inline (`scheduleTicketDelivery`); this retries anything left `pending` or `failed`
 * with fewer than 8 attempts. Order: exit untouched if the forum is not configured, then return
 * rows stuck in `sending` for 15 minutes to `failed`, then deliver. The service role is used only
 * after the constant-time `CRON_SECRET` check. Responses and logs carry counts only.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCronRequest(request.headers.get('authorization'), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const query = querySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!query.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

  if (!isTicketDeliveryConfigured()) {
    console.warn('[Telegram Tickets] Sweep skipped', { code: 'not_configured' });
    return NextResponse.json({ skipped: 'not_configured' });
  }

  try {
    const deadline = Date.now() + SWEEP_TIME_BUDGET_MS;
    const recovered = await recoverStalledTicketDeliveries();
    if (recovered > 0)
      console.warn('[Telegram Tickets] Stalled deliveries recovered', { recovered });
    const result = await deliverPendingTicketEvents({ limit: TICKET_SWEEP_BATCH_LIMIT, deadline });
    console.info('[Telegram Tickets] Sweep complete', { ...result, recovered });
    return NextResponse.json({ ...result, recovered });
  } catch {
    console.error('[Telegram Tickets] Sweep failed', { code: 'sweep_failed' });
    return NextResponse.json({ error: 'Telegram ticket sweep failed' }, { status: 500 });
  }
}
