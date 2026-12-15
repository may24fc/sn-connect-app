import { createHash } from 'node:crypto';
import { safeErrorFields } from '@/lib/observability/safe-error';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { NextResponse } from 'next/server';

export interface RateLimitPolicy {
  /** Bucket namespace; lowercase letters, digits and underscores (enforced in SQL). */
  scope: string;
  /** Requests allowed in a burst; the bucket refills fully over `windowSeconds`. */
  capacity: number;
  windowSeconds: number;
}

/** Per-user budgets for costly or abuse-prone routes. Routes sharing a policy share one budget. */
export const RATE_LIMITS = {
  /** D17: the unified assistant (v2), per hour and per day. */
  unifiedChat: { scope: 'unified_chat', capacity: 60, windowSeconds: 60 * 60 },
  unifiedChatDaily: { scope: 'unified_chat_daily', capacity: 300, windowSeconds: 24 * 60 * 60 },
  /** S1: thread reloads run live note checks and Drive reads, so they get their own budget. */
  unifiedChatReload: { scope: 'unified_chat_reload', capacity: 300, windowSeconds: 60 * 60 },
  aiSuggestions: { scope: 'ai_suggestions', capacity: 30, windowSeconds: 60 * 60 },
  aiDocumentExtraction: { scope: 'ai_document_extraction', capacity: 100, windowSeconds: 60 * 60 },
  aiKnowledgeUpload: { scope: 'ai_knowledge_upload', capacity: 50, windowSeconds: 60 * 60 },
  invitations: { scope: 'invitations', capacity: 100, windowSeconds: 60 * 60 },
  exports: { scope: 'exports', capacity: 30, windowSeconds: 10 * 60 },
  bulkImports: { scope: 'bulk_imports', capacity: 20, windowSeconds: 60 * 60 },
  outboundMessages: { scope: 'outbound_messages', capacity: 30, windowSeconds: 60 * 60 },
  uploads: { scope: 'uploads', capacity: 120, windowSeconds: 60 * 60 },
  /** Inline Telegram ticket-progress delivery after a ticket save, per acting user. */
  ticketTelegramInline: { scope: 'ticket_telegram_inline', capacity: 10, windowSeconds: 60 },
  /** Shared by every ticket-progress send on the community bot (one fixed subject). */
  telegramCommunityBot: { scope: 'telegram_community_bot', capacity: 20, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitPolicy>;

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  /** The limiter itself failed and the request was allowed (fail-open, for availability). */
  failedOpen?: boolean;
}

function isRateLimitRow(
  value: unknown
): value is { allowed: boolean; retry_after_seconds: number } {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.allowed === 'boolean' && typeof row.retry_after_seconds === 'number';
}

/**
 * Consumes one request from `subject`'s bucket (usually the user ID, stored only as a SHA-256
 * digest). Fails open so a limiter outage cannot take down the routes it protects.
 */
export async function consumeRateLimit(
  policy: RateLimitPolicy,
  subject: string
): Promise<RateLimitResult> {
  try {
    const { data, error } = await createSupabaseAdminClient().rpc('consume_api_rate_limit', {
      p_scope: policy.scope,
      p_identifier_hash: createHash('sha256').update(subject).digest('hex'),
      p_capacity: policy.capacity,
      p_window_seconds: policy.windowSeconds,
    });
    if (error) throw error;

    const row: unknown = Array.isArray(data) ? data[0] : data;
    if (!isRateLimitRow(row)) throw new Error('Rate-limit RPC returned an invalid response');
    return { allowed: row.allowed, retryAfterSeconds: row.retry_after_seconds };
  } catch (error) {
    // Class, code and status only: the upstream message is never logged.
    console.error('[rate-limit] check failed; allowing request', {
      scope: policy.scope,
      ...safeErrorFields(error),
    });
    return { allowed: true, retryAfterSeconds: 0, failedOpen: true };
  }
}

function formatRetryAfter(seconds: number): string {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

export function tooManyRequestsResponse(
  retryAfterSeconds: number
): NextResponse<{ error: string }> {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  return NextResponse.json(
    { error: `Too many requests. Please try again in ${formatRetryAfter(seconds)}.` },
    { status: 429, headers: { 'Retry-After': String(seconds) } }
  );
}

/** Returns a 429 response when `subject` is over the policy's budget, otherwise `null`. */
export async function enforceRateLimit(
  policy: RateLimitPolicy,
  subject: string
): Promise<NextResponse<{ error: string }> | null> {
  const result = await consumeRateLimit(policy, subject);
  return result.allowed ? null : tooManyRequestsResponse(result.retryAfterSeconds);
}
