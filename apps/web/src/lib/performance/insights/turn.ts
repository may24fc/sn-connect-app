import 'server-only';
import { recordTiming, startTiming } from '@/lib/observability/timing';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { InsightAnswerStreamParams } from './answer-stream';
import {
  INSIGHT_HISTORY_MESSAGES,
  INSIGHT_RATE_LIMIT_PER_DAY,
  INSIGHT_RATE_LIMIT_PER_HOUR,
  INSIGHT_TITLE_MAX_CHARS,
} from './config';
import {
  type InsightConversation,
  type InsightEvaluationKind,
  type InsightMessage,
  countRecentQuestions,
  createConversation,
  insertMessage,
  listRecentMessages,
} from './conversations';
import { buildHistoryMessages } from './history';
import { buildInsightSystemPrompt } from './prompt';
import { createPseudonymizer, pseudonymizeSource } from './pseudonymize';
import { buildSnapshotHash, renderInsightContext } from './render';
import { loadInsightSource } from './source';
import { buildInsightStats } from './stats';

/**
 * The steps every reflection question takes before the model call, shared by the insights route
 * and the unified assistant (D10: a performance turn runs through this library, so both get the
 * same pseudonymization, history, persistence and limits).
 */

const HOUR_MS = 60 * 60 * 1000;

export type InsightRateLimit = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/**
 * Counts with the admin client so questions in deleted conversations still count. Call only
 * after the performance-admin check; it reads counts only.
 */
export async function checkInsightRateLimit(
  supabaseAdmin: SupabaseClient,
  userId: string
): Promise<InsightRateLimit> {
  const now = Date.now();
  const [lastHour, lastDay] = await Promise.all([
    countRecentQuestions(supabaseAdmin, userId, new Date(now - HOUR_MS)),
    countRecentQuestions(supabaseAdmin, userId, new Date(now - 24 * HOUR_MS)),
  ]);
  if (lastHour < INSIGHT_RATE_LIMIT_PER_HOUR && lastDay < INSIGHT_RATE_LIMIT_PER_DAY) {
    return { allowed: true };
  }
  return {
    allowed: false,
    retryAfterSeconds: lastDay >= INSIGHT_RATE_LIMIT_PER_DAY ? 24 * 60 * 60 : 60 * 60,
  };
}

export function insightConversationTitle(message: string): string {
  const singleLine = message.replace(/\s+/g, ' ').trim();
  return singleLine.length > INSIGHT_TITLE_MAX_CHARS
    ? `${singleLine.slice(0, INSIGHT_TITLE_MAX_CHARS - 1).trimEnd()}…`
    : singleLine;
}

export interface PrepareInsightTurnInput {
  supabase: SupabaseClient;
  supabaseAdmin: SupabaseClient;
  userId: string;
  /** The caller's conversation, already loaded through RLS; null starts a new one. */
  existing: InsightConversation | null;
  evaluationKind: InsightEvaluationKind;
  periodKey: string;
  monthsBack: number;
  question: string;
  requestSignal: AbortSignal;
  requestStartedAt: number;
  route: string;
  timingScope: string;
  /**
   * Only used when `existing` is null. Receives the default creator and returns the conversation
   * this turn should use: a caller that links conversations elsewhere (the unified thread) can
   * create one, try to link it atomically, and adopt a concurrent winner instead (B3).
   */
  acquireConversation?: (
    create: () => Promise<InsightConversation>
  ) => Promise<{ conversation: InsightConversation; created: boolean }>;
}

export type PreparedInsightTurn =
  | { ok: false; reason: 'no_reflections' }
  | {
      ok: true;
      params: InsightAnswerStreamParams;
      conversation: InsightConversation;
      contextMs: number;
      persistMs: number;
    };

/**
 * Loads the reflections through RLS, pseudonymizes them, builds the prompt, and saves the
 * question (creating the conversation when needed). Names never reach the model.
 */
export async function prepareInsightTurn(
  input: PrepareInsightTurnInput
): Promise<PreparedInsightTurn> {
  const { supabase, supabaseAdmin, existing } = input;
  // An existing conversation keeps the window it was created with.
  const periodKey = existing?.periodKey ?? input.periodKey;
  const monthsBack = existing?.monthsBack ?? input.monthsBack;

  const contextStartedAt = startTiming();
  const [source, history] = await Promise.all([
    loadInsightSource(supabase, supabaseAdmin, periodKey, monthsBack),
    existing
      ? listRecentMessages(supabase, existing.id, INSIGHT_HISTORY_MESSAGES)
      : Promise.resolve<Array<InsightMessage>>([]),
  ]);
  if (source.reflections.length === 0) return { ok: false, reason: 'no_reflections' };

  const pseudonymizer = createPseudonymizer(source);
  const safeSource = pseudonymizeSource(source, pseudonymizer);
  const rendered = {
    ...renderInsightContext(safeSource, buildInsightStats(safeSource)),
    // Hash the real data so staleness checks match GET /conversations/[id].
    snapshotHash: buildSnapshotHash(source),
  };
  const systemPrompt = buildInsightSystemPrompt(rendered);
  const contextMs = recordTiming({
    scope: input.timingScope,
    layer: 'lib',
    operation: 'context',
    route: input.route,
    startedAt: contextStartedAt,
  });

  const lastAnswerHash =
    [...history].reverse().find((message) => message.role === 'assistant')?.contextSnapshotHash ??
    null;

  const persistStartedAt = startTiming();
  const create = () =>
    createConversation(supabase, {
      userId: input.userId,
      kind: input.evaluationKind,
      periodKey,
      monthsBack,
      title: insightConversationTitle(input.question),
    });
  let conversation: InsightConversation;
  let created: boolean;
  if (existing) {
    conversation = existing;
    created = false;
  } else if (input.acquireConversation) {
    ({ conversation, created } = await input.acquireConversation(create));
  } else {
    conversation = await create();
    created = true;
  }
  await insertMessage(supabase, {
    conversationId: conversation.id,
    userId: input.userId,
    role: 'user',
    content: input.question,
  });
  const persistMs = recordTiming({
    scope: input.timingScope,
    layer: 'db',
    operation: 'persist_question',
    route: input.route,
    startedAt: persistStartedAt,
  });

  return {
    ok: true,
    conversation,
    contextMs,
    persistMs,
    params: {
      supabase,
      supabaseAdmin,
      userId: input.userId,
      conversation,
      created,
      question: input.question,
      rendered,
      systemPrompt,
      // History comes from the database, never from the client; all of it is pseudonymized.
      modelMessages: [
        ...buildHistoryMessages(history),
        { role: 'user' as const, content: input.question },
      ].map((message) => ({
        ...message,
        content: pseudonymizer.pseudonymizeText(message.content),
      })),
      pseudonymizer,
      dataChangedSinceLastAnswer:
        lastAnswerHash !== null && lastAnswerHash !== rendered.snapshotHash,
      requestSignal: input.requestSignal,
      requestStartedAt: input.requestStartedAt,
      route: input.route,
    },
  };
}
