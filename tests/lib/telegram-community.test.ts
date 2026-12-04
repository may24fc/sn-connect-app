import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: vi.fn() }));
vi.mock('@/lib/telegram', () => ({ sendCommunityTelegramMessage: vi.fn() }));
vi.mock('@/lib/inngest/client', () => ({ inngest: { send: vi.fn() } }));

import { MAX_SHARED_RESOLUTION_LENGTH, buildTicketDeliveryMessage } from '@/lib/telegram-community';

const config = { chatId: '-1001234567890', progressTopicId: 42 };
const basePayload = {
  reference: 'AA63F8B4',
  title: 'Feature Request: Ad Spend',
  category: 'feature_request',
  featureArea: 'other',
  occurredAt: '2026-12-02T03:00:00.000Z',
};

describe('buildTicketDeliveryMessage', () => {
  it('includes a shared resolution summary in the Resolved feed post', () => {
    const message = buildTicketDeliveryMessage(
      'resolved',
      { ...basePayload, resolutionSummary: 'LinkedIn and TikTok tabs are live.' },
      basePayload.occurredAt,
      config
    );

    expect(message).toMatchObject({ chatId: config.chatId, messageThreadId: 42 });
    expect(message?.replyToMessageId).toBeUndefined();
    expect(message?.text).toContain('Ticket AA63F8B4 — Resolved');
    expect(message?.text).toContain('Resolution:\nLinkedIn and TikTok tabs are live.');
  });

  it('keeps the Resolved feed post summary-free when the resolver did not opt in', () => {
    const message = buildTicketDeliveryMessage(
      'resolved',
      { ...basePayload, resolutionSummary: null },
      basePayload.occurredAt,
      config
    );

    expect(message?.text).not.toContain('Resolution:');
  });

  it('replies to the original forum post, omitting the thread for the default General topic', () => {
    const message = buildTicketDeliveryMessage(
      'resolution_reply',
      {
        ...basePayload,
        resolutionSummary: 'Done.',
        chatId: -1001234567890,
        topicId: null,
        sourceMessageId: 777,
      },
      basePayload.occurredAt,
      { chatId: null, progressTopicId: null }
    );

    expect(message).toEqual({
      chatId: '-1001234567890',
      replyToMessageId: 777,
      text: '✅ Ticket AA63F8B4 has been resolved\nFeature Request: Ad Spend\n\nDone.',
    });
  });

  it('truncates long summaries to stay within the Telegram message limit', () => {
    const message = buildTicketDeliveryMessage(
      'resolution_reply',
      {
        ...basePayload,
        resolutionSummary: 'x'.repeat(5000),
        chatId: -1001234567890,
        topicId: 15,
        sourceMessageId: 777,
      },
      basePayload.occurredAt,
      config
    );

    expect(message?.messageThreadId).toBe(15);
    const summary = message?.text.split('\n\n')[1] ?? '';
    expect(summary).toHaveLength(MAX_SHARED_RESOLUTION_LENGTH);
    expect(summary.endsWith('…')).toBe(true);
  });

  it('returns null when an event cannot be routed', () => {
    expect(
      buildTicketDeliveryMessage('resolved', basePayload, '', {
        chatId: null,
        progressTopicId: null,
      })
    ).toBeNull();
    expect(
      buildTicketDeliveryMessage(
        'resolution_reply',
        { ...basePayload, resolutionSummary: 'Done.' },
        '',
        config
      )
    ).toBeNull();
  });
});
