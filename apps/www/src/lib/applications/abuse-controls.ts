import { hashInquiryIdentifier } from '@/lib/inquiries/abuse-controls';
import type { SupabaseClient } from '@supabase/supabase-js';

const EMAIL_HOURLY_LIMIT = {
  scope: 'application_email_hourly',
  capacity: 3,
  windowSeconds: 60 * 60,
};
const IP_HOURLY_LIMIT = {
  scope: 'application_ip_hourly',
  capacity: 10,
  windowSeconds: 60 * 60,
};

type RateLimitDefinition = {
  scope: string;
  capacity: number;
  windowSeconds: number;
};

export type ApplicationRateLimitResult = {
  allowed: boolean;
  retryAfterSeconds: number;
};

/**
 * Consumes one token from the shared `consume_api_rate_limit` bucket.
 * Throws on any RPC error or invalid response so callers fail closed. The thrown
 * message never includes the RPC error text.
 */
async function consumeLimit(
  supabase: SupabaseClient,
  identifierHash: string,
  definition: RateLimitDefinition
): Promise<ApplicationRateLimitResult> {
  const { data, error } = await supabase.rpc('consume_api_rate_limit', {
    p_scope: definition.scope,
    p_identifier_hash: identifierHash,
    p_capacity: definition.capacity,
    p_window_seconds: definition.windowSeconds,
  });

  if (error) {
    throw new Error(`Application rate-limit RPC failed (${error.code || 'unknown'})`);
  }

  // Valid = exactly one row, a boolean `allowed`, a non-negative integer `retry_after_seconds`.
  const row: unknown = Array.isArray(data) && data.length === 1 ? data[0] : null;
  if (
    typeof row !== 'object' ||
    row === null ||
    typeof (row as { allowed?: unknown }).allowed !== 'boolean' ||
    !Number.isInteger((row as { retry_after_seconds?: unknown }).retry_after_seconds) ||
    (row as { retry_after_seconds: number }).retry_after_seconds < 0
  ) {
    throw new Error('Application rate-limit RPC returned an invalid response');
  }

  const valid = row as { allowed: boolean; retry_after_seconds: number };
  return { allowed: valid.allowed, retryAfterSeconds: valid.retry_after_seconds };
}

export function consumeApplicationIpLimit(
  supabase: SupabaseClient,
  clientIp: string
): Promise<ApplicationRateLimitResult> {
  return consumeLimit(
    supabase,
    hashInquiryIdentifier(`application_ip:${clientIp}`),
    IP_HOURLY_LIMIT
  );
}

export function consumeApplicationEmailLimit(
  supabase: SupabaseClient,
  normalizedEmail: string
): Promise<ApplicationRateLimitResult> {
  return consumeLimit(
    supabase,
    hashInquiryIdentifier(`application_email:${normalizedEmail}`),
    EMAIL_HOURLY_LIMIT
  );
}
