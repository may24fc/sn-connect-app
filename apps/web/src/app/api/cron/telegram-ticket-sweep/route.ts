import { isAuthorizedCronRequest } from '@/lib/storage/uhp-staging-sweep';
import {
  consumeBotSendBudget,
  deliverPendingTicketEvents,
  isTicketDeliveryConfigured,
  recoverStalledTicketDeliveries,
} from '@/lib/telegram-community';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/** Rows considered per run, oldest first; the shared bot budget (20 a minute) sends fewer. */
const TICKET_SWEEP_BATCH_LIMIT = 50;
/** No new row starts after this, measured from the start of the request. */
const STOP_STARTING_ROWS_MS = 35_000;
/**
 * Hard end for any step, inside the 60 s `maxDuration`. A step only starts with room for one
 * capped send (10 s) and its completion write, so a row begun at 35 s ends by about 50 s.
 */
const WORK_DEADLINE_MS = 55_000;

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
    const started = Date.now();
    const recovered = await recoverStalledTicketDeliveries(started);
    if (recovered > 0)
      console.warn('[Telegram Tickets] Stalled deliveries recovered', { recovered });
    const result = await deliverPendingTicketEvents({
      limit: TICKET_SWEEP_BATCH_LIMIT,
      startBefore: started + STOP_STARTING_ROWS_MS,
      deadline: started + WORK_DEADLINE_MS,
      sendGate: consumeBotSendBudget,
    });
    console.info('[Telegram Tickets] Sweep complete', { ...result, recovered });
    return NextResponse.json({ ...result, recovered });
  } catch {
    console.error('[Telegram Tickets] Sweep failed', { code: 'sweep_failed' });
    return NextResponse.json({ error: 'Telegram ticket sweep failed' }, { status: 500 });
  }
}
