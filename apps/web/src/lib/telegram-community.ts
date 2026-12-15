import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { sendCommunityTelegramMessage } from '@/lib/telegram';
import { after } from 'next/server';

export const COMMUNITY_TOPIC_ENV = {
  general: 'TELEGRAM_GENERAL_IDEAS_TOPIC_ID',
  help: 'TELEGRAM_HELP_BUG_TOPIC_ID',
  progress: 'TELEGRAM_TICKET_PROGRESS_TOPIC_ID',
  highlights: 'TELEGRAM_COMMUNITY_HIGHLIGHTS_TOPIC_ID',
} as const;

export function getTelegramCommunityConfig() {
  const chatId = process.env.TELEGRAM_COMMUNITY_CHAT_ID?.trim();
  const numberFromEnv = (key: string) => {
    const value = Number(process.env[key]);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  };
  return {
    chatId: chatId || null,
    generalTopicId: numberFromEnv(COMMUNITY_TOPIC_ENV.general),
    helpTopicId: numberFromEnv(COMMUNITY_TOPIC_ENV.help),
    progressTopicId: numberFromEnv(COMMUNITY_TOPIC_ENV.progress),
    highlightsTopicId: numberFromEnv(COMMUNITY_TOPIC_ENV.highlights),
  };
}

/** Rows that reach this many attempts stay `failed` until a super-admin retries them. */
export const TICKET_DELIVERY_MAX_ATTEMPTS = 8;
/** Events delivered inline after one ticket save; any extras wait for the daily sweep. */
export const INLINE_TICKET_DELIVERY_LIMIT = 10;
/** Bounds each Telegram request so a hung call ends as a `failed` row, not a stuck `sending` one. */
export const TICKET_DELIVERY_SEND_TIMEOUT_MS = 10_000;

/** A `sending` row untouched for this long is treated as a send that died mid-flight. */
export const STALLED_SENDING_AFTER_MS = 15 * 60 * 1000;
/** `last_error` codes written by the delivery code itself (fixed values, never Telegram text). */
export const TICKET_DELIVERY_ERROR = {
  unroutable: 'unroutable_event',
  stalled: 'stalled_in_sending',
} as const;

/** Thrown, without touching any row, when the community forum is not configured. */
export class TicketDeliveryNotConfiguredError extends Error {
  constructor() {
    super('Telegram ticket delivery is not configured');
    this.name = 'TicketDeliveryNotConfiguredError';
  }
}

/**
 * True when the community bot token, forum chat and Ticket Progress topic are all set. While any
 * is missing no row is claimed or charged an attempt, so nothing ages out because of config.
 */
export function isTicketDeliveryConfigured(): boolean {
  const config = getTelegramCommunityConfig();
  return Boolean(
    config.chatId && config.progressTopicId && process.env.TELEGRAM_COMMUNITY_BOT_TOKEN?.trim()
  );
}

export interface TicketDeliveryRunResult {
  selected: number;
  sent: number;
  skipped: number;
  failed: number;
  /** Set when the run exited before touching any row. */
  notConfigured?: true;
}

const EMPTY_RUN: TicketDeliveryRunResult = { selected: 0, sent: 0, skipped: 0, failed: 0 };

/**
 * Returns rows stuck in `sending` for {@link STALLED_SENDING_AFTER_MS} to `failed` so the sweep can
 * retry them; `updated_at` is maintained by the table's trigger. The claim already counted the
 * attempt, so a row that keeps dying still ages out at {@link TICKET_DELIVERY_MAX_ATTEMPTS}.
 *
 * Trade-off: if the send reached Telegram before the function died, the retry posts it a second
 * time. A rare duplicate post is preferred over a progress update that is silently lost.
 */
export async function recoverStalledTicketDeliveries(now = Date.now()): Promise<number> {
  const admin = createSupabaseAdminClient();
  const { data, error } = await admin
    .from('telegram_ticket_delivery_events')
    .update({ status: 'failed', last_error: TICKET_DELIVERY_ERROR.stalled })
    .eq('status', 'sending')
    .lt('updated_at', new Date(now - STALLED_SENDING_AFTER_MS).toISOString())
    .select('id');
  if (error) throw new Error('Failed to recover stalled Telegram ticket deliveries');
  return data?.length ?? 0;
}

/**
 * Delivers pending or failed outbox events (fewer than {@link TICKET_DELIVERY_MAX_ATTEMPTS}
 * attempts), oldest first, one at a time. Each event is claimed atomically by
 * `deliverTicketEvent`, so overlapping runs never post twice. A failed event is counted and the
 * run moves on; it stops early once `deadline` (epoch ms) has passed.
 */
export async function deliverPendingTicketEvents(options: {
  limit: number;
  ticketId?: string;
  deadline?: number;
}): Promise<TicketDeliveryRunResult> {
  if (!isTicketDeliveryConfigured()) {
    console.warn('[Telegram Tickets] Delivery skipped', { code: 'not_configured' });
    return { ...EMPTY_RUN, notConfigured: true };
  }
  const admin = createSupabaseAdminClient();
  let query = admin
    .from('telegram_ticket_delivery_events')
    .select('id')
    .in('status', ['pending', 'failed'])
    .lt('attempts', TICKET_DELIVERY_MAX_ATTEMPTS)
    .order('created_at', { ascending: true })
    .limit(options.limit);
  if (options.ticketId) query = query.eq('ticket_id', options.ticketId);
  const { data, error } = await query;
  if (error) throw new Error('Failed to load Telegram ticket delivery events');

  const result: TicketDeliveryRunResult = {
    selected: data?.length ?? 0,
    sent: 0,
    skipped: 0,
    failed: 0,
  };
  for (const row of data ?? []) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) break;
    try {
      const outcome = await deliverTicketEvent(row.id);
      if ('sent' in outcome) result.sent += 1;
      else result.skipped += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

/**
 * Posts a ticket's pending Telegram events after the response is sent. `after()` keeps the
 * serverless function alive for the work; nothing here can fail or delay the caller's response.
 * Events left undelivered are picked up by the daily `/api/cron/telegram-ticket-sweep`.
 */
export function scheduleTicketDelivery(ticketId: string): void {
  try {
    after(async () => {
      try {
        const result = await deliverPendingTicketEvents({
          ticketId,
          limit: INLINE_TICKET_DELIVERY_LIMIT,
        });
        if (result.failed > 0) {
          console.error('[Telegram Tickets] Inline delivery incomplete', { failed: result.failed });
        }
      } catch {
        console.error('[Telegram Tickets] Inline delivery failed');
      }
    });
  } catch {
    console.error('[Telegram Tickets] Could not schedule inline delivery');
  }
}

const TICKET_EVENT_LABELS: Record<string, string> = {
  created: 'Created',
  assigned: 'Assigned',
  in_progress: 'In progress',
  waiting_on_user: 'Waiting on user',
  resolved: 'Resolved',
  closed: 'Closed',
};

/** Keeps shared summaries well inside Telegram's 4096-character message limit. */
export const MAX_SHARED_RESOLUTION_LENGTH = 3000;

export interface TicketDeliveryMessage {
  chatId: string;
  text: string;
  messageThreadId?: number;
  replyToMessageId?: number;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readNonZeroInteger(value: unknown): number | null {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null;
}

function truncateSummary(summary: string): string {
  return summary.length > MAX_SHARED_RESOLUTION_LENGTH
    ? `${summary.slice(0, MAX_SHARED_RESOLUTION_LENGTH - 1).trimEnd()}…`
    : summary;
}

/**
 * Builds the Telegram message for one outbox event, or null when the event cannot be routed.
 * Milestones go to Ticket Progress Feed; `resolution_reply` answers the original forum post.
 */
export function buildTicketDeliveryMessage(
  eventType: string,
  payload: Record<string, unknown>,
  createdAt: string,
  config: Pick<ReturnType<typeof getTelegramCommunityConfig>, 'chatId' | 'progressTopicId'>
): TicketDeliveryMessage | null {
  const reference = readString(payload.reference) ?? '';
  const title = readString(payload.title) ?? 'Untitled ticket';
  const resolutionSummary = readString(payload.resolutionSummary);

  if (eventType === 'resolution_reply') {
    const chatId = readNonZeroInteger(payload.chatId);
    const sourceMessageId = readNonZeroInteger(payload.sourceMessageId);
    const topicId = readNonZeroInteger(payload.topicId);
    if (!chatId || !sourceMessageId || !resolutionSummary) return null;
    return {
      chatId: String(chatId),
      replyToMessageId: sourceMessageId,
      ...(topicId ? { messageThreadId: topicId } : {}),
      text: [
        `✅ Ticket ${reference} has been resolved`,
        title,
        '',
        truncateSummary(resolutionSummary),
      ].join('\n'),
    };
  }

  if (!config.chatId || !config.progressTopicId) return null;
  const category = readString(payload.category) ?? 'other_it';
  const featureArea = readString(payload.featureArea);
  const occurredAt = readString(payload.occurredAt) ?? createdAt;
  return {
    chatId: config.chatId,
    messageThreadId: config.progressTopicId,
    text: [
      `🎫 Ticket ${reference} — ${TICKET_EVENT_LABELS[eventType] ?? eventType}`,
      title,
      `Category: ${category.replaceAll('_', ' ')}`,
      featureArea ? `Area: ${featureArea.replaceAll('_', ' ')}` : null,
      `Updated: ${new Date(occurredAt).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })}`,
      eventType === 'resolved' && resolutionSummary
        ? `\nResolution:\n${truncateSummary(resolutionSummary)}`
        : null,
    ]
      .filter((line): line is string => line !== null)
      .join('\n'),
  };
}

export async function deliverTicketEvent(deliveryEventId: string) {
  const admin = createSupabaseAdminClient();
  const { data: event } = await admin
    .from('telegram_ticket_delivery_events')
    .select('*')
    .eq('id', deliveryEventId)
    .maybeSingle();
  if (!event || event.status === 'sent') return { skipped: true };
  if (!isTicketDeliveryConfigured()) throw new TicketDeliveryNotConfiguredError();

  const message = buildTicketDeliveryMessage(
    event.event_type,
    (event.payload ?? {}) as Record<string, unknown>,
    event.created_at,
    getTelegramCommunityConfig()
  );
  if (!message) {
    // Config is present, so this row itself cannot be routed (for example a resolution reply
    // without its source message). Charge an attempt so it ages out at the attempt limit instead
    // of holding one of the sweep's oldest-first slots forever.
    await admin
      .from('telegram_ticket_delivery_events')
      .update({
        status: 'failed',
        attempts: Number(event.attempts ?? 0) + 1,
        last_error: TICKET_DELIVERY_ERROR.unroutable,
      })
      .eq('id', event.id)
      .in('status', ['pending', 'failed']);
    throw new Error('Telegram ticket delivery event cannot be routed');
  }

  const { data: claimed } = await admin
    .from('telegram_ticket_delivery_events')
    .update({
      status: 'sending',
      attempts: Number(event.attempts ?? 0) + 1,
      last_error: null,
    })
    .eq('id', event.id)
    .in('status', ['pending', 'failed'])
    .select('id')
    .maybeSingle();
  if (!claimed) return { skipped: true };

  const result = await sendCommunityTelegramMessage(message, {
    timeoutMs: TICKET_DELIVERY_SEND_TIMEOUT_MS,
  });
  if (!result.sent) {
    await admin
      .from('telegram_ticket_delivery_events')
      .update({ status: 'failed', last_error: result.error ?? 'Unknown Telegram error' })
      .eq('id', event.id);
    throw new Error(result.error ?? 'Telegram delivery failed');
  }
  await admin
    .from('telegram_ticket_delivery_events')
    .update({
      status: 'sent',
      telegram_message_id: result.messageId ?? null,
      sent_at: new Date().toISOString(),
      last_error: null,
    })
    .eq('id', event.id);
  return { sent: true };
}
