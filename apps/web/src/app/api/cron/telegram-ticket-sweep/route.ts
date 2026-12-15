import { isAuthorizedCronRequest } from '@/lib/storage/uhp-staging-sweep';
import { deliverPendingTicketEvents } from '@/lib/telegram-community';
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
 * with fewer than 8 attempts. Rows stuck in `sending` are not recovered (there is no staleness
 * rule). The service role is used only after the constant-time `CRON_SECRET` check. Responses
 * and logs carry counts only.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCronRequest(request.headers.get('authorization'), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const query = querySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!query.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

  try {
    const result = await deliverPendingTicketEvents({
      limit: TICKET_SWEEP_BATCH_LIMIT,
      deadline: Date.now() + SWEEP_TIME_BUDGET_MS,
    });
    console.info('[Telegram Tickets] Sweep complete', result);
    return NextResponse.json(result);
  } catch {
    console.error('[Telegram Tickets] Sweep failed', { code: 'sweep_load_failed' });
    return NextResponse.json({ error: 'Telegram ticket sweep failed' }, { status: 500 });
  }
}
