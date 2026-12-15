import { RATE_LIMITS, consumeRateLimit } from '@/lib/api/rate-limit';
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

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

const DELIVERY_TABLE = 'telegram_ticket_delivery_events';

/** Rows reaching this many attempts are left to a super-admin retry; automatic paths skip them. */
export const TICKET_DELIVERY_MAX_ATTEMPTS = 8;
/** Rows delivered inline after one ticket save; any extras wait for the daily sweep. */
export const INLINE_TICKET_DELIVERY_LIMIT = 3;
/** Total time the inline `after()` task may spend; the ticket routes allow 30 s. */
export const INLINE_TICKET_DELIVERY_BUDGET_MS = 20_000;
/** Bounds each Telegram request so a hung call ends as a `failed` row, not a stuck `sending` one. */
export const TICKET_DELIVERY_SEND_TIMEOUT_MS = 10_000;
/** Time kept back after a send for the completion write and its retries. */
const COMPLETION_RESERVE_MS = 3_000;
/** A send only starts with this much left: the capped send plus its completion write. */
export const SEND_RESERVE_MS = TICKET_DELIVERY_SEND_TIMEOUT_MS + COMPLETION_RESERVE_MS;
/** No row is read or claimed with less than this left: one send plus its completion write. */
export const MIN_ROW_BUDGET_MS = SEND_RESERVE_MS + 1_000;
/** Extra tries of the `sent` write after Telegram accepted the post. */
const SENT_WRITE_RETRIES = 2;
/** A `sending` row untouched for this long is treated as a send that died mid-flight. */
export const STALLED_SENDING_AFTER_MS = 15 * 60 * 1000;
/** Subject of the shared bot budget (one bucket for every sender of ticket progress posts). */
const BOT_BUDGET_SUBJECT = 'telegram_community_bot';

/**
 * `last_error` codes written by the delivery code itself. Send failures store the sender's fixed
 * code (`telegram_http_4xx`, `telegram_timeout`, ...); raw Telegram text is never stored.
 */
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

/**
 * Result of one delivery attempt. Only `sent` means the row was recorded as delivered.
 * - `already_done`: the row is missing or already `sent`.
 * - `not_retryable`: a manual retry found the row in a state other than `failed`.
 * - `lost_claim`: another worker changed the row first (compare-and-set matched no row).
 * - `superseded`: Telegram accepted the post, but the row was recovered and re-claimed meanwhile,
 *   so the fenced completion write matched no row and left the newer claim alone.
 * - `send_failed` / `rate_limited`: Telegram refused; the row is `failed` (429 refunds the attempt).
 * - `outcome_unrecorded`: the claim was taken but its `failed`, refund or release write errored or
 *   matched no row. The row stays `sending` until stale recovery returns it to `failed`.
 * - `sent_unrecorded`: Telegram accepted the post, but the `sent` write kept failing.
 * - `destination_throttled`: skipped, untouched, because its chat answered 429 earlier this run.
 * - `bot_budget_exhausted` / `out_of_time`: stopped before sending; no attempt charged.
 */
export type TicketDeliveryOutcome =
  | 'sent'
  | 'already_done'
  | 'not_retryable'
  | 'lost_claim'
  | 'superseded'
  | 'send_failed'
  | 'rate_limited'
  | 'outcome_unrecorded'
  | 'destination_throttled'
  | 'unroutable'
  | 'sent_unrecorded'
  | 'db_error'
  | 'bot_budget_exhausted'
  | 'out_of_time';

export type ClaimResult = 'claimed' | 'lost' | 'error';
export type CompletionResult = 'written' | 'fenced' | 'error';

/**
 * Claims one row in a single compare-and-set: it matches only while `attempts` still equals the
 * value the caller read, and writes that value + 1, so two workers can never both claim it and no
 * increment is lost. Automatic paths take `pending` or `failed` rows below the attempt cap; a
 * manual (super-admin) retry takes only a `failed` row and overrides the cap.
 */
export async function claimTicketDelivery(
  admin: AdminClient,
  input: { id: string; observedAttempts: number; manual?: boolean | undefined }
): Promise<ClaimResult> {
  const update = admin
    .from(DELIVERY_TABLE)
    .update({ status: 'sending', attempts: input.observedAttempts + 1, last_error: null })
    .eq('id', input.id)
    .eq('attempts', input.observedAttempts);
  const guarded = input.manual
    ? update.eq('status', 'failed')
    : update.in('status', ['pending', 'failed']).lt('attempts', TICKET_DELIVERY_MAX_ATTEMPTS);
  const { data, error } = await guarded.select('id').maybeSingle();
  if (error) return 'error';
  return data ? 'claimed' : 'lost';
}

/**
 * Finishes a claimed row. The claimed `attempts` value is the fencing token: the write matches only
 * while the row is still `sending` at that value, so a worker that resumes after its row was
 * recovered and re-claimed changes nothing, and can never overwrite a later `sent`.
 */
export async function completeTicketDelivery(
  admin: AdminClient,
  input: { id: string; claimedAttempts: number },
  values: {
    status: 'sent' | 'failed' | 'pending';
    attempts?: number;
    last_error: string | null;
    telegram_message_id?: number | null;
    sent_at?: string;
  }
): Promise<CompletionResult> {
  const { data, error } = await admin
    .from(DELIVERY_TABLE)
    .update(values)
    .eq('id', input.id)
    .eq('status', 'sending')
    .eq('attempts', input.claimedAttempts)
    .select('id')
    .maybeSingle();
  if (error) return 'error';
  return data ? 'written' : 'fenced';
}

function remaining(deadline: number): number {
  return deadline - Date.now();
}

function logDelivery(event: string, code: string): void {
  console.error(`[Telegram Tickets] ${event}`, { code });
}

/** Consumes one send from the shared bot budget (Telegram allows about 20 posts a minute). */
export async function consumeBotSendBudget(): Promise<boolean> {
  const result = await consumeRateLimit(RATE_LIMITS.telegramCommunityBot, BOT_BUDGET_SUBJECT);
  return result.allowed;
}

/**
 * Delivers one outbox row: read, claim (compare-and-set), send, fenced completion. Every write is
 * checked. `deadline` (epoch ms) bounds the whole call: no read or claim starts without time for a
 * send and its completion write. `sendGate` is asked just before the claim; when it refuses, the
 * row is left untouched with no attempt charged. `throttledChats` is shared across one run: a row
 * bound for a chat that answered 429 is skipped untouched, and a 429 adds its chat to the set.
 */
export async function deliverTicketEvent(
  deliveryEventId: string,
  options: {
    manual?: boolean | undefined;
    deadline?: number | undefined;
    sendGate?: (() => Promise<boolean>) | undefined;
    throttledChats?: Set<string> | undefined;
  } = {}
): Promise<TicketDeliveryOutcome> {
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  if (!isTicketDeliveryConfigured()) throw new TicketDeliveryNotConfiguredError();
  if (remaining(deadline) < MIN_ROW_BUDGET_MS) return 'out_of_time';

  const admin = createSupabaseAdminClient();
  const { data: event, error: readError } = await admin
    .from(DELIVERY_TABLE)
    .select('id, event_type, payload, created_at, status, attempts, last_error')
    .eq('id', deliveryEventId)
    .maybeSingle();
  if (readError) {
    logDelivery('Delivery read failed', 'read_failed');
    return 'db_error';
  }
  if (!event || event.status === 'sent') return 'already_done';
  if (options.manual && event.status !== 'failed') return 'not_retryable';
  const observedAttempts = Number(event.attempts ?? 0);

  const message = buildTicketDeliveryMessage(
    event.event_type,
    (event.payload ?? {}) as Record<string, unknown>,
    event.created_at,
    getTelegramCommunityConfig()
  );
  if (!message) {
    // Config is present, so this row itself cannot be routed (for example a resolution reply
    // without its source message). Charge an attempt, compare-and-set like the claim, so it ages
    // out at the attempt cap instead of holding one of the sweep's oldest-first slots forever.
    const update = admin
      .from(DELIVERY_TABLE)
      .update({
        status: 'failed',
        attempts: observedAttempts + 1,
        last_error: TICKET_DELIVERY_ERROR.unroutable,
      })
      .eq('id', event.id)
      .eq('attempts', observedAttempts);
    const guarded = options.manual
      ? update.eq('status', 'failed')
      : update.in('status', ['pending', 'failed']).lt('attempts', TICKET_DELIVERY_MAX_ATTEMPTS);
    const { error } = await guarded.select('id').maybeSingle();
    if (error) {
      logDelivery('Unroutable mark failed', 'unroutable_write_failed');
      return 'db_error';
    }
    return 'unroutable';
  }

  if (options.throttledChats?.has(message.chatId)) return 'destination_throttled';
  if (options.sendGate && !(await options.sendGate())) return 'bot_budget_exhausted';
  if (remaining(deadline) < MIN_ROW_BUDGET_MS) return 'out_of_time';

  const claim = await claimTicketDelivery(admin, {
    id: event.id,
    observedAttempts,
    manual: options.manual,
  });
  if (claim === 'error') {
    logDelivery('Delivery claim failed', 'claim_failed');
    return 'db_error';
  }
  if (claim === 'lost') return 'lost_claim';
  const fence = { id: event.id, claimedAttempts: observedAttempts + 1 };
  // Restores the row as it was before the claim, attempt not charged. If this write fails the row
  // stays `sending` for stale recovery; a row claimed at attempt 8 then lands at the cap, which a
  // super-admin retry can still override.
  const refund = (lastError: string | null) =>
    completeTicketDelivery(admin, fence, {
      status: event.status === 'pending' ? 'pending' : 'failed',
      attempts: observedAttempts,
      last_error: lastError,
    });

  // The claim itself took time: never start a send that cannot finish and be recorded.
  if (remaining(deadline) < SEND_RESERVE_MS) {
    const released = await refund(event.last_error ?? null);
    if (released === 'written') return 'out_of_time';
    logDelivery('Claim release not recorded', 'release_write_failed');
    return 'outcome_unrecorded';
  }

  // A timeout is ambiguous: Telegram may have accepted the post before the abort. The row is then
  // marked failed and retried, which can post it twice; that is preferred over losing it.
  const result = await sendCommunityTelegramMessage(message, {
    timeoutMs: TICKET_DELIVERY_SEND_TIMEOUT_MS,
  });

  if (!result.sent) {
    const code = result.error ?? 'telegram_send_failed';
    const rateLimited = code === 'telegram_rate_limited';
    // A 429 is not final: refund the attempt so Telegram's throttling never ages a row out, and
    // skip this chat for the rest of the run so other destinations still get their posts.
    if (rateLimited) options.throttledChats?.add(message.chatId);
    const written = rateLimited
      ? await refund(code)
      : await completeTicketDelivery(admin, fence, { status: 'failed', last_error: code });
    if (written !== 'written') {
      logDelivery('Failure not recorded', 'failure_write_failed');
      return 'outcome_unrecorded';
    }
    return rateLimited ? 'rate_limited' : 'send_failed';
  }

  const sentValues = {
    status: 'sent' as const,
    telegram_message_id: result.messageId ?? null,
    sent_at: new Date().toISOString(),
    last_error: null,
  };
  for (let attempt = 0; attempt <= SENT_WRITE_RETRIES; attempt += 1) {
    if (attempt > 0 && remaining(deadline) <= 0) break;
    const written = await completeTicketDelivery(admin, fence, sentValues);
    if (written === 'written') return 'sent';
    if (written === 'fenced') {
      logDelivery('Sent after the row was re-claimed', 'superseded');
      return 'superseded';
    }
  }
  // The row stays `sending`; stale recovery will retry it, so this post may appear twice.
  logDelivery('Sent but not recorded', 'sent_unrecorded');
  return 'sent_unrecorded';
}

/**
 * Returns rows stuck in `sending` for {@link STALLED_SENDING_AFTER_MS} to `failed` so they can be
 * retried; `updated_at` is maintained by the table's trigger. The claim already counted the
 * attempt, so a row that keeps dying still ages out at {@link TICKET_DELIVERY_MAX_ATTEMPTS}.
 *
 * Trade-off: if the send reached Telegram before the function died, the retry posts it a second
 * time. A rare duplicate post is preferred over a progress update that is silently lost.
 */
export async function recoverStalledTicketDeliveries(now = Date.now()): Promise<number> {
  const admin = createSupabaseAdminClient();
  const { data, error } = await admin
    .from(DELIVERY_TABLE)
    .update({ status: 'failed', last_error: TICKET_DELIVERY_ERROR.stalled })
    .eq('status', 'sending')
    .lt('updated_at', new Date(now - STALLED_SENDING_AFTER_MS).toISOString())
    .select('id');
  if (error) throw new Error('Failed to recover stalled Telegram ticket deliveries');
  return data?.length ?? 0;
}

export interface TicketDeliveryRunResult {
  selected: number;
  sent: number;
  skipped: number;
  failed: number;
  /** Rows left for a later run because of rate limits or the time budget (no attempt charged). */
  deferred: number;
  /** Set when the run exited before touching any row. */
  notConfigured?: true;
}

const EMPTY_RUN: TicketDeliveryRunResult = {
  selected: 0,
  sent: 0,
  skipped: 0,
  failed: 0,
  deferred: 0,
};

/**
 * Delivers pending or failed rows below the attempt cap, oldest first, one at a time. A failed row
 * is counted and the run moves on. A Telegram 429 defers that row and every later row for the same
 * chat, while other chats continue; the shared bot budget or the time budget stops the run.
 * No row starts after `startBefore`, and no step starts without enough time before `deadline`.
 */
export async function deliverPendingTicketEvents(options: {
  limit: number;
  deadline: number;
  startBefore?: number;
  ticketId?: string;
  sendGate?: () => Promise<boolean>;
}): Promise<TicketDeliveryRunResult> {
  if (!isTicketDeliveryConfigured()) {
    console.warn('[Telegram Tickets] Delivery skipped', { code: 'not_configured' });
    return { ...EMPTY_RUN, notConfigured: true };
  }
  const admin = createSupabaseAdminClient();
  let query = admin
    .from(DELIVERY_TABLE)
    .select('id')
    .in('status', ['pending', 'failed'])
    .lt('attempts', TICKET_DELIVERY_MAX_ATTEMPTS)
    .order('created_at', { ascending: true })
    .limit(options.limit);
  if (options.ticketId) query = query.eq('ticket_id', options.ticketId);
  const { data, error } = await query;
  if (error) throw new Error('Failed to load Telegram ticket delivery events');

  const rows = data ?? [];
  const result: TicketDeliveryRunResult = { ...EMPTY_RUN, selected: rows.length };
  const startBefore = options.startBefore ?? options.deadline;
  const throttledChats = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (Date.now() >= startBefore) {
      result.deferred += rows.length - index;
      break;
    }
    let outcome: TicketDeliveryOutcome;
    try {
      outcome = await deliverTicketEvent(row.id, {
        deadline: options.deadline,
        sendGate: options.sendGate,
        throttledChats,
      });
    } catch {
      result.failed += 1;
      continue;
    }
    if (outcome === 'sent') {
      result.sent += 1;
    } else if (outcome === 'rate_limited' || outcome === 'destination_throttled') {
      result.deferred += 1;
    } else if (outcome === 'bot_budget_exhausted' || outcome === 'out_of_time') {
      result.deferred += rows.length - index;
      break;
    } else if (
      outcome === 'already_done' ||
      outcome === 'lost_claim' ||
      outcome === 'superseded' ||
      outcome === 'not_retryable'
    ) {
      result.skipped += 1;
    } else {
      result.failed += 1;
    }
  }
  return result;
}

/**
 * Posts a ticket's pending Telegram events after the response is sent. `after()` keeps the
 * serverless function alive for the work (at most {@link INLINE_TICKET_DELIVERY_LIMIT} rows within
 * {@link INLINE_TICKET_DELIVERY_BUDGET_MS}); nothing here can fail or delay the caller's response.
 * `actorId` draws on a per-user budget and every send on the shared bot budget; over either, the
 * rows stay `pending` with no attempt charged for the daily `/api/cron/telegram-ticket-sweep`.
 */
export function scheduleTicketDelivery(ticketId: string, actorId: string): void {
  try {
    after(async () => {
      try {
        if (!isTicketDeliveryConfigured()) {
          console.warn('[Telegram Tickets] Delivery skipped', { code: 'not_configured' });
          return;
        }
        // The budget starts before the limiter call, so its latency counts against the 20 s.
        const deadline = Date.now() + INLINE_TICKET_DELIVERY_BUDGET_MS;
        const budget = await consumeRateLimit(RATE_LIMITS.ticketTelegramInline, actorId);
        if (!budget.allowed) {
          console.warn('[Telegram Tickets] Inline delivery deferred', {
            code: 'user_budget_exhausted',
          });
          return;
        }
        const result = await deliverPendingTicketEvents({
          ticketId,
          limit: INLINE_TICKET_DELIVERY_LIMIT,
          deadline,
          sendGate: consumeBotSendBudget,
        });
        if (result.failed > 0 || result.deferred > 0) {
          console.warn('[Telegram Tickets] Inline delivery incomplete', {
            failed: result.failed,
            deferred: result.deferred,
          });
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
