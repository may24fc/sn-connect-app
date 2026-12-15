import { createSupabaseAdminClient, createSupabaseServerClient } from '@/lib/supabase/server';
import { deliverTicketEvent, isTicketDeliveryConfigured } from '@/lib/telegram-community';
import { NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';

const paramsSchema = z.object({ id: z.string().uuid() });

/**
 * Super-admin retry of one failed Telegram ticket delivery, delivered inline. The row is reset to
 * `pending`, then `deliverTicketEvent` claims and posts it; a concurrent sweep cannot double-post.
 */

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const admin = createSupabaseAdminClient();
  const { data: profile } = await admin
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
  const { id } = parsedParams.data;
  if (!isTicketDeliveryConfigured()) {
    return NextResponse.json(
      { error: 'Telegram ticket delivery is not configured' },
      { status: 503 }
    );
  }
  const { data: delivery, error } = await admin
    .from('telegram_ticket_delivery_events')
    .update({ status: 'pending', last_error: null })
    .eq('id', id)
    .eq('status', 'failed')
    .select('id')
    .maybeSingle();
  if (error) return NextResponse.json({ error: 'Failed to prepare retry' }, { status: 500 });
  if (!delivery)
    return NextResponse.json(
      { error: 'Only failed delivery events can be retried' },
      { status: 409 }
    );

  try {
    const outcome = await deliverTicketEvent(delivery.id);
    return NextResponse.json({ ok: true, status: 'sent' in outcome ? 'sent' : 'skipped' });
  } catch {
    console.error('[Telegram Tickets] Retry delivery failed', { code: 'retry_send_failed' });
    return NextResponse.json(
      { error: 'Telegram delivery failed; the event can be retried again' },
      { status: 502 }
    );
  }
}
