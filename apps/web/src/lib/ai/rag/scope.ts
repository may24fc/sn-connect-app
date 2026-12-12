import 'server-only';
import {
  type KnowledgeAccessLevel,
  getAllowedKnowledgeAccessLevels,
  isAiAdmin,
} from '@/app/api/ai/_lib';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { isBsbGenerationDisabled } from './flags';

/**
 * D4: what a turn may retrieve. `match_unified_chunks` trusts its `allowed_access_levels` and
 * `include_bsb` arguments (it can't verify the caller), so they come only from here. The brand
 * means a scope can't be built as an object literal elsewhere: every retrieval call has to go
 * through `resolveRetrievalScope`.
 */
declare const retrievalScopeBrand: unique symbol;

export interface RetrievalScope {
  readonly allowedAccessLevels: ReadonlyArray<KnowledgeAccessLevel>;
  /**
   * Meeting notes: an AI admin with a confirmed email and an active account, and the BSB kill
   * switch (`AI_BSB_GENERATION_DISABLED`) off.
   */
  readonly includeBsb: boolean;
  readonly [retrievalScopeBrand]: true;
}

interface ScopeFacts {
  role: string | null;
  email: string | null | undefined;
  emailConfirmedAt: string | null | undefined;
  /** `users.status` read through the caller's RLS client; null when it couldn't be read. */
  userStatus: string | null;
}

/**
 * Pure rule. Mirrors the BSB chat gate (`canSeeApprovedNotes`). Module-private: the only way to
 * get a branded scope is `resolveRetrievalScope`, which reads the facts itself, so no caller can
 * mint a permission from facts it supplies.
 */
function scopeFromFacts(facts: ScopeFacts): RetrievalScope {
  const includeBsb =
    !isBsbGenerationDisabled() &&
    isAiAdmin(facts.role) &&
    Boolean(facts.email) &&
    Boolean(facts.emailConfirmedAt) &&
    facts.userStatus === 'active';
  return Object.freeze({
    allowedAccessLevels: Object.freeze([...getAllowedKnowledgeAccessLevels(facts.role)]),
    includeBsb,
  }) as RetrievalScope;
}

/**
 * Resolves the scope for an authenticated caller. The status lookup only happens for AI admins
 * (nobody else can get BSB), and any read error fails closed to no BSB.
 */
export async function resolveRetrievalScope(auth: {
  supabase: SupabaseClient;
  user: Pick<User, 'id' | 'email' | 'email_confirmed_at'>;
  role: string | null;
}): Promise<RetrievalScope> {
  let userStatus: string | null = null;
  if (
    !isBsbGenerationDisabled() &&
    isAiAdmin(auth.role) &&
    auth.user.email &&
    auth.user.email_confirmed_at
  ) {
    const { data, error } = await auth.supabase
      .from('users')
      .select('status')
      .eq('id', auth.user.id)
      .maybeSingle();
    const status: unknown = (data as { status?: unknown } | null)?.status;
    userStatus = !error && typeof status === 'string' ? status : null;
  }
  return scopeFromFacts({
    role: auth.role,
    email: auth.user.email,
    emailConfirmedAt: auth.user.email_confirmed_at,
    userStatus,
  });
}
