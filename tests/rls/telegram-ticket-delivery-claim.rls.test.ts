import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  claimTicketDelivery,
  completeTicketDelivery,
} from '../../apps/web/src/lib/telegram-community';
import { serviceClient } from './local-supabase';

/**
 * Real Postgres check (LOCAL stack only) of the Telegram ticket delivery compare-and-set:
 * concurrent claims through supabase-js produce exactly one winner, the automatic cap holds,
 * and the fenced completion write ignores a stale claim. The test creates its own IT ticket;
 * the outbox trigger adds its `created` row, and deleting the ticket cascades to it.
 */

const service = serviceClient();
type AdminClient = Parameters<typeof claimTicketDelivery>[0];
const admin = service as unknown as AdminClient;

let ticketId: string;
let eventId: string;

async function row() {
  const { data, error } = await service
    .from('telegram_ticket_delivery_events')
    .select('status, attempts, telegram_message_id')
    .eq('id', eventId)
    .single();
  if (error) throw error;
  return data as { status: string; attempts: number; telegram_message_id: number | null };
}

async function setRow(values: { status: string; attempts: number }) {
  const { error } = await service
    .from('telegram_ticket_delivery_events')
    .update(values)
    .eq('id', eventId);
  if (error) throw error;
}

beforeAll(async () => {
  const { data: user, error: userError } = await service
    .from('users')
    .select('id')
    .is('deleted_at', null)
    .limit(1)
    .single();
  if (userError) throw userError;

  const { data: ticket, error: ticketError } = await service
    .from('tickets')
    .insert({
      title: 'Printer offline (claim test)',
      description: 'Fixture for the Telegram delivery claim test.',
      team: 'it',
      category: 'hardware_software',
      feature_area: 'other',
      priority: 'low',
      status: 'new',
      submitted_by: user.id,
      created_by: user.id,
    })
    .select('id')
    .single();
  if (ticketError) throw ticketError;
  ticketId = ticket.id as string;

  const { data: event, error: eventError } = await service
    .from('telegram_ticket_delivery_events')
    .select('id')
    .eq('ticket_id', ticketId)
    .eq('event_type', 'created')
    .single();
  if (eventError) throw eventError;
  eventId = event.id as string;
});

afterAll(async () => {
  if (ticketId) await service.from('tickets').delete().eq('id', ticketId);
});

describe('Telegram ticket delivery compare-and-set (local stack)', () => {
  it('gives exactly one of several concurrent claims the row', async () => {
    await setRow({ status: 'pending', attempts: 0 });

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        claimTicketDelivery(admin, { id: eventId, observedAttempts: 0 })
      )
    );

    expect(results.filter((result) => result === 'claimed')).toHaveLength(1);
    expect(results.filter((result) => result === 'lost')).toHaveLength(4);
    expect(await row()).toMatchObject({ status: 'sending', attempts: 1 });
  });

  it('fences completion: a stale claim matches no row, the current one writes', async () => {
    await setRow({ status: 'sending', attempts: 2 });

    const stale = await completeTicketDelivery(
      admin,
      { id: eventId, claimedAttempts: 1 },
      { status: 'sent', last_error: null, telegram_message_id: 901 }
    );
    const current = await completeTicketDelivery(
      admin,
      { id: eventId, claimedAttempts: 2 },
      { status: 'sent', last_error: null, telegram_message_id: 902 }
    );

    expect([stale, current]).toEqual(['fenced', 'written']);
    expect(await row()).toMatchObject({ status: 'sent', attempts: 2, telegram_message_id: 902 });
  });

  it('holds the automatic cap at 8, which only a manual claim overrides', async () => {
    await setRow({ status: 'failed', attempts: 8 });

    expect(await claimTicketDelivery(admin, { id: eventId, observedAttempts: 8 })).toBe('lost');
    expect(
      await claimTicketDelivery(admin, { id: eventId, observedAttempts: 8, manual: true })
    ).toBe('claimed');
    expect(await row()).toMatchObject({ status: 'sending', attempts: 9 });
  });
});
