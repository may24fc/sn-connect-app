import { createSupabaseServerClient } from '@/lib/supabase/server';
import {
  type TicketDeliveryOutcome,
  consumeBotSendBudget,
  deliverTicketEvent,
  isTicketDeliveryConfigured,
} from '@/lib/telegram-community';
import { NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const maxDuration = 30;

/** Work budget inside `maxDuration`; a send only starts with room for its completion write. */
const RETRY_BUDGET_MS = 25_000;

const paramsSchema = z.object({ id: z.string().uuid() });

const RETRY_RESPONSES: Record<
  Exclude<TicketDeliveryOutcome, 'sent'>,
  { status: number; error: string }
> = {
  already_done: { status: 409, error: 'Only failed delivery events can be retried' },
  not_retryable: { status: 409, error: 'Only failed delivery events can be retried' },
  lost_claim: { status: 409, error: 'This delivery is already being handled' },
  superseded: { status: 409, error: 'This delivery is already being handled' },
  send_failed: { status: 502, error: 'Telegram delivery failed; the event can be retried again' },
  rate_limited: { status: 429, error: 'Telegram is rate limiting posts; try again in a minute' },
  bot_budget_exhausted: {
    status: 429,
    error: 'Telegram is rate limiting posts; try again in a minute',
  },
  outcome_unrecorded: {
    status: 500,
    error: 'Status not recorded; it will be recovered automatically, do not retry yet',
  },
  // Not reachable for a single-row retry (no shared throttle set), mapped for completeness.
  destination_throttled: {
    status: 429,
    error: 'Telegram is rate limiting posts; try again in a minute',
  },
  unroutable: { status: 422, error: 'This event cannot be routed to Telegram' },
  sent_unrecorded: {
    status: 500,
    error: 'Posted to Telegram, but the delivery record could not be updated. Do not retry.',
  },
  db_error: { status: 500, error: 'Failed to retry delivery' },
  out_of_time: { status: 503, error: 'Retry timed out before sending; try again' },
};

/**
 * Super-admin retry of one failed Telegram ticket delivery, delivered inline. The caller's role is
 * read with their own session (RLS); the service-role client is created only after that check.
 * The row is claimed in one compare-and-set, `failed` -> `sending`, overriding the automatic
 * attempt cap, so an interrupted retry leaves a `sending` row that stale recovery returns to
 * `failed`, never a row no path can pick up.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { data: profile } = await supabase
    .from('users')
    .select('role,status,deleted_at')
    .eq('id', user.id)
    .maybeSingle();
  if (
    !profile ||
    profile.role !== 'super_admin' ||
    profile.deleted_at ||
    ['inactive', 'terminated'].includes(profile.status)
  ) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const parsedParams = paramsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid delivery id' }, { status: 400 });
  }
  if (!isTicketDeliveryConfigured()) {
    return NextResponse.json(
      { error: 'Telegram ticket delivery is not configured' },
      { status: 503 }
    );
  }

  // deliverTicketEvent creates the service-role client: reached only by a verified super-admin.
  let outcome: TicketDeliveryOutcome;
  try {
    outcome = await deliverTicketEvent(parsedParams.data.id, {
      manual: true,
      deadline: Date.now() + RETRY_BUDGET_MS,
      sendGate: consumeBotSendBudget,
    });
  } catch {
    console.error('[Telegram Tickets] Retry delivery failed', { code: 'retry_failed' });
    return NextResponse.json({ error: 'Failed to retry delivery' }, { status: 500 });
  }

  if (outcome === 'sent') return NextResponse.json({ ok: true, status: 'sent' });
  if (
    outcome === 'send_failed' ||
    outcome === 'sent_unrecorded' ||
    outcome === 'outcome_unrecorded' ||
    outcome === 'db_error'
  ) {
    console.error('[Telegram Tickets] Retry delivery failed', { code: outcome });
  }
  const { status, error } = RETRY_RESPONSES[outcome];
  return NextResponse.json({ error, code: outcome }, { status });
}
