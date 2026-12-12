import 'server-only';
import { logSafeError, safeErrorFields } from '@/lib/observability/safe-error';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { RetrievalScope } from './scope';
import type { RagIntent } from './stream-events';
import type { TurnOutcome } from './turn';
import type { CitationRecord } from './types';

/**
 * D15: v2 turns are written only through `persist_unified_turn` (one transaction: the turn row
 * and its answer, owned by the caller's own session, idempotent on the turn id) and read only
 * through `read_unified_turn_answers_v2` (service role, after the caller proved through RLS that
 * they own the turns). No role can touch the answer tables directly.
 *
 * Database errors are logged by class and code only: PostgREST `message`, `details` and `hint`
 * can echo row values, so they never reach logs or responses.
 */

/** Matches the RPC's `p_model` check; anything else is stored as `none`. */
const MODEL_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;
/** The RPC's `p_answer` cap. */
export const ANSWER_MAX_CHARS = 20_000;

export type PersistStatus = 'complete' | 'aborted' | 'error';
export type KnowledgeAccess = 'all' | 'admin';
/** B4: rows written before the level was recorded fail closed to the most restricted level. */
const UNKNOWN_KNOWLEDGE_ACCESS: KnowledgeAccess = 'admin';

export interface PersistTurnInput {
  turnId: string;
  threadId: string;
  question: string;
  contextUsed: 'knowledge' | 'bsb' | 'performance' | 'combined';
  performanceMessageId: string | null;
  intent: RagIntent;
  status: PersistStatus;
  answer: string;
  citations: ReadonlyArray<CitationRecord>;
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  bsbRefs: ReadonlyArray<{ sourceId: string; version: string; revision: number }>;
  /** B4: the highest knowledge access level among the sources the answer was built from. */
  knowledgeAccess: KnowledgeAccess;
}

export type PersistTurnResult =
  | { ok: true; stored: boolean; purgeReason: string | null; replayed: boolean }
  | { ok: false; code: string };

/** A database error as a code (or a fixed label), never its message, details or hint. */
export function dbErrorCode(error: unknown): string {
  return safeErrorFields(error).code ?? 'unknown';
}

/** Logs a database failure by class and code only. */
export function logDbError(operation: string, error: unknown): void {
  logSafeError('unified-rag', operation, error);
}

function tokenCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), 2_147_483_647) : 0;
}

const persistRowSchema = z.object({
  stored: z.boolean(),
  purge_reason: z.string().nullable(),
  replayed: z.boolean(),
});

/** Attempts in total when the response is lost (no database error code): the RPC is idempotent. */
export const PERSIST_ATTEMPTS = 3;

/**
 * Stores the turn and its answer in one call through the caller's own session. A response lost
 * in transit (an error without a database code) is retried with the same turn id: the database
 * returns the first write's result instead of writing again. An error with a code is final; the
 * transaction rolled back, so neither the turn nor the answer exists.
 */
export async function persistTurn(
  caller: SupabaseClient,
  input: PersistTurnInput
): Promise<PersistTurnResult> {
  const args = {
    p_turn_id: input.turnId,
    p_thread_id: input.threadId,
    p_question: input.question,
    p_context_used: input.contextUsed,
    p_performance_message_id: input.performanceMessageId,
    p_intent: input.intent,
    p_status: input.status,
    p_answer: input.answer.slice(0, ANSWER_MAX_CHARS),
    p_citations: input.citations,
    p_model: input.model && MODEL_PATTERN.test(input.model) ? input.model : 'none',
    p_prompt_tokens: tokenCount(input.promptTokens),
    p_completion_tokens: tokenCount(input.completionTokens),
    p_bsb_refs: input.bsbRefs.map(({ sourceId, version, revision }) => ({
      sourceId,
      version,
      revision,
    })),
    p_knowledge_access: input.knowledgeAccess,
  };
  let lastCode = 'unknown';
  for (let attempt = 1; attempt <= PERSIST_ATTEMPTS; attempt += 1) {
    let data: unknown = null;
    let error: unknown = null;
    try {
      ({ data, error } = await caller.rpc('persist_unified_turn', args));
    } catch (thrown) {
      error = thrown;
    }
    if (!error) {
      const row = persistRowSchema.safeParse(Array.isArray(data) ? data[0] : data);
      if (!row.success) {
        logDbError('persist_unified_turn', { code: 'bad_shape' });
        return { ok: false, code: 'bad_shape' };
      }
      return {
        ok: true,
        stored: row.data.stored,
        purgeReason: row.data.purge_reason,
        replayed: row.data.replayed,
      };
    }
    logDbError('persist_unified_turn', error);
    lastCode = dbErrorCode(error);
    // A database answer is final; only a lost response is worth repeating.
    if (lastCode !== 'unknown') return { ok: false, code: lastCode };
  }
  return { ok: false, code: lastCode };
}

/**
 * B4: the highest knowledge access level among everything the answer could have drawn on.
 * Knowledge sources that entered the prompt are looked up (a missing or unreadable row counts as
 * `admin`). An answer with no sources that is built from retrieved titles (catalog, abstention,
 * summary options) takes the caller's whole scope. Fixed replies are `all`. Fails closed to the
 * scope's maximum on a lookup error.
 */
export async function knowledgeAccessFor(
  admin: SupabaseClient,
  scope: Pick<RetrievalScope, 'allowedAccessLevels'>,
  outcome: Pick<TurnOutcome, 'intent' | 'sources' | 'refused'>
): Promise<KnowledgeAccess> {
  const scopeMax: KnowledgeAccess = scope.allowedAccessLevels.includes('admin') ? 'admin' : 'all';
  const ids = [
    ...new Set(
      outcome.sources.filter((source) => source.kind === 'knowledge').map((s) => s.sourceId)
    ),
  ];
  if (ids.length === 0) {
    const fixedReply =
      outcome.refused !== null ||
      outcome.intent === 'chitchat' ||
      outcome.intent === 'out_of_scope' ||
      outcome.intent === 'performance';
    return fixedReply || outcome.sources.length > 0 ? 'all' : scopeMax;
  }
  const { data, error } = await admin
    .from('knowledge_sources')
    .select('id, access_level')
    .in('id', ids);
  if (error) {
    logDbError('knowledge_access_lookup', error);
    return scopeMax;
  }
  const levels = new Map(
    ((data ?? []) as Array<{ id: string; access_level: string | null }>).map((row) => [
      row.id,
      row.access_level,
    ])
  );
  return ids.every((id) => levels.get(id) === 'all') ? 'all' : 'admin';
}

const bsbRefSchema = z.object({
  sourceId: z.string().uuid(),
  version: z.string(),
  revision: z.number().int(),
});

const knowledgeCitationSchema = z.object({
  n: z.number().int().min(1),
  kind: z.literal('knowledge'),
  sourceId: z.string().uuid(),
  chunkIndex: z.number().int().min(0),
  version: z.string().optional(),
});
const bsbCitationSchema = z.object({
  n: z.number().int().min(1),
  kind: z.literal('bsb'),
  sourceId: z.string().uuid(),
  chunkIndex: z.number().int().min(0),
  revision: z.number().int(),
  version: z.string(),
  start: z.number().int(),
  end: z.number().int(),
  sha256: z.string(),
});
const citationSchema = z.discriminatedUnion('kind', [knowledgeCitationSchema, bsbCitationSchema]);

const readRowSchema = z.object({
  turn_id: z.string().uuid(),
  answer: z.string().nullable(),
  citations: z.array(citationSchema).catch([]),
  model: z.string().nullable(),
  created_at: z.string(),
  redacted: z.boolean(),
  redaction_reason: z.string().nullable(),
  bsb_refs: z.array(bsbRefSchema).catch([]),
  knowledge_access: z.enum(['all', 'admin']).nullable().catch(null),
});

export interface StoredAnswer {
  turnId: string;
  answer: string | null;
  citations: Array<CitationRecord>;
  redacted: boolean;
  redactionReason: string | null;
  bsbRefs: Array<{ sourceId: string; version: string; revision: number }>;
  /** B4: the highest knowledge level the answer drew on. Unknown (older rows) counts as admin. */
  knowledgeAccess: KnowledgeAccess;
}

/** At most this many turn ids per RPC call (the function's own cap). */
export const READ_BATCH = 200;

/**
 * Reads checked answers for turns the caller already proved they own. Returns null on a
 * database error (logged by code), so the caller can fail the request instead of showing a
 * partial thread.
 */
export async function readTurnAnswers(
  admin: SupabaseClient,
  turnIds: ReadonlyArray<string>,
  signal?: AbortSignal
): Promise<Map<string, StoredAnswer> | null> {
  const answers = new Map<string, StoredAnswer>();
  for (let index = 0; index < turnIds.length; index += READ_BATCH) {
    const batch = turnIds.slice(index, index + READ_BATCH);
    let query = admin.rpc('read_unified_turn_answers_v2', { p_turn_ids: batch });
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query;
    if (error) {
      logDbError('read_unified_turn_answers_v2', error);
      return null;
    }
    for (const raw of Array.isArray(data) ? data : []) {
      const row = readRowSchema.safeParse(raw);
      if (!row.success) continue;
      answers.set(row.data.turn_id, {
        turnId: row.data.turn_id,
        answer: row.data.answer,
        citations: row.data.citations.map((citation): CitationRecord => {
          if (citation.kind === 'bsb') return citation;
          const { version, ...rest } = citation;
          return version === undefined ? rest : { ...rest, version };
        }),
        redacted: row.data.redacted,
        redactionReason: row.data.redaction_reason,
        bsbRefs: row.data.bsb_refs,
        knowledgeAccess: row.data.knowledge_access ?? UNKNOWN_KNOWLEDGE_ACCESS,
      });
    }
  }
  return answers;
}
