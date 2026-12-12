import 'server-only';
import { logSafeError, safeErrorFields } from '@/lib/observability/safe-error';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { TurnState } from './conversation';
import type { RagIntent } from './stream-events';
import type { CitationRecord, KnowledgeAccess } from './types';

export type { KnowledgeAccess } from './types';

/**
 * D15: v2 turns are written only through `persist_unified_turn_v2` (multi-turn PR2: the turn,
 * its answer and its text-free state) and read only through
 * `read_unified_turn_answers_v2`, both service role only, both called after the route's full
 * server-side caller gate. The write is one transaction (the turn row and its answer), for the
 * server-verified user id, and idempotent on the turn id bound to a hash of the payload (R2-1).
 * No browser role can call either or touch the answer tables.
 *
 * Database errors are logged by class and code only: PostgREST `message`, `details` and `hint`
 * can echo row values, so they never reach logs or responses.
 */

/** Matches the RPC's `p_model` check; anything else is stored as `none`. */
const MODEL_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;
/** The RPC's `p_answer` cap. */
export const ANSWER_MAX_CHARS = 20_000;

export type PersistStatus = 'complete' | 'aborted' | 'error';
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
  /**
   * Multi-turn state (enums and UUIDs only). Null for no state. Every meeting note it names must
   * be in `bsbRefs` (the turn builds it that way; the database refuses anything else).
   */
  turnState: TurnState | null;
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

/** PostgREST: no function with this name and these arguments (the migration isn't deployed). */
const FUNCTION_NOT_FOUND = 'PGRST202';

/**
 * One persist function, retried only when the response was lost. `ambiguous` is true once any
 * attempt lost its response: that attempt may have committed, whatever a later attempt says.
 */
async function callPersist(
  admin: SupabaseClient,
  name: 'persist_unified_turn_v2' | 'persist_unified_turn',
  args: Record<string, unknown>
): Promise<{ result: PersistTurnResult; ambiguous: boolean }> {
  let lastCode = 'unknown';
  let ambiguous = false;
  for (let attempt = 1; attempt <= PERSIST_ATTEMPTS; attempt += 1) {
    let data: unknown = null;
    let error: unknown = null;
    try {
      ({ data, error } = await admin.rpc(name, args));
    } catch (thrown) {
      error = thrown;
    }
    if (!error) {
      const row = persistRowSchema.safeParse(Array.isArray(data) ? data[0] : data);
      if (!row.success) {
        logDbError(name, { code: 'bad_shape' });
        return { result: { ok: false, code: 'bad_shape' }, ambiguous };
      }
      return {
        result: {
          ok: true,
          stored: row.data.stored,
          purgeReason: row.data.purge_reason,
          replayed: row.data.replayed,
        },
        ambiguous,
      };
    }
    logDbError(name, error);
    lastCode = dbErrorCode(error);
    // A database answer is final; only a lost response is worth repeating.
    if (lastCode !== 'unknown') return { result: { ok: false, code: lastCode }, ambiguous };
    ambiguous = true;
  }
  return { result: { ok: false, code: lastCode }, ambiguous };
}

/**
 * Stores the turn, its answer and its state in one service-role call. Call only after the full
 * caller gate; `userId` is the server-verified caller, and the database re-checks that the
 * thread is theirs. A response lost in transit (an error without a database code) is retried
 * with the same arguments: the database returns the first write's result when the payload hash
 * matches. An error with a code is final; the transaction rolled back, so neither row exists.
 *
 * C4 (temporary): if `persist_unified_turn_v2` definitively doesn't exist (PGRST202 with no
 * earlier lost response in this request, so nothing was written), the turn is stored through
 * `persist_unified_turn` without its state. Once a v2 attempt may have committed (a lost
 * response), the request never falls back: a legacy write could disagree with a committed v2 one.
 * `withState` is true only when the database kept the answer (`stored`) with a state.
 */
export async function persistTurn(
  admin: SupabaseClient,
  userId: string,
  input: PersistTurnInput
): Promise<PersistTurnResult & { withState: boolean }> {
  const args = {
    p_user_id: userId,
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
    // Anything but a known `all` fails closed (R2-5).
    p_knowledge_access: input.knowledgeAccess === 'all' ? 'all' : UNKNOWN_KNOWLEDGE_ACCESS,
  };
  const v2 = await callPersist(admin, 'persist_unified_turn_v2', {
    ...args,
    p_turn_state: input.turnState,
  });
  const missing = !v2.result.ok && v2.result.code === FUNCTION_NOT_FOUND && !v2.ambiguous;
  if (!missing) {
    return {
      ...v2.result,
      withState: v2.result.ok && v2.result.stored && input.turnState !== null,
    };
  }
  return { ...(await callPersist(admin, 'persist_unified_turn', args)).result, withState: false };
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
