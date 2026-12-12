import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { RagIntent } from './stream-events';
import type { CitationRecord } from './types';

/**
 * D15: v2 answers are written only through `persist_unified_turn_answer` and read only through
 * `read_unified_turn_answers` (service role; no role can touch the answer tables directly). Call
 * both only after proving through the caller's RLS client that they own the turns.
 *
 * Database errors are logged by code only (D15, PR4 gate): PostgREST `details` and `hint` can
 * echo row values, so they never reach logs or responses.
 */

/** Matches the RPC's `p_model` check; anything else is stored as `none`. */
const MODEL_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;
/** The RPC's `p_answer` cap. */
export const ANSWER_MAX_CHARS = 20_000;

export type PersistStatus = 'complete' | 'aborted' | 'error';

export interface PersistAnswerInput {
  turnId: string;
  intent: RagIntent;
  status: PersistStatus;
  answer: string;
  citations: ReadonlyArray<CitationRecord>;
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  bsbRefs: ReadonlyArray<{ sourceId: string; version: string; revision: number }>;
}

export type PersistAnswerResult =
  | { ok: true; stored: boolean; purgeReason: string | null }
  | { ok: false; code: string };

/** A database error as a code (or a fixed label), never its message, details or hint. */
export function dbErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,20}$/.test(code) ? code : 'unknown';
}

/** Logs a database failure by code only. */
export function logDbError(operation: string, error: unknown): void {
  console.error(`[unified-rag] ${operation} failed`, { code: dbErrorCode(error) });
}

function tokenCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), 2_147_483_647) : 0;
}

const persistRowSchema = z.object({
  stored: z.boolean(),
  purge_reason: z.string().nullable(),
});

export async function persistTurnAnswer(
  admin: SupabaseClient,
  input: PersistAnswerInput
): Promise<PersistAnswerResult> {
  const { data, error } = await admin.rpc('persist_unified_turn_answer', {
    p_turn_id: input.turnId,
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
  });
  if (error) {
    logDbError('persist_unified_turn_answer', error);
    return { ok: false, code: dbErrorCode(error) };
  }
  const row = persistRowSchema.safeParse(Array.isArray(data) ? data[0] : data);
  if (!row.success) {
    logDbError('persist_unified_turn_answer', { code: 'bad_shape' });
    return { ok: false, code: 'bad_shape' };
  }
  return { ok: true, stored: row.data.stored, purgeReason: row.data.purge_reason };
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
});

export interface StoredAnswer {
  turnId: string;
  answer: string | null;
  citations: Array<CitationRecord>;
  redacted: boolean;
  redactionReason: string | null;
  bsbRefs: Array<{ sourceId: string; version: string; revision: number }>;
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
  turnIds: ReadonlyArray<string>
): Promise<Map<string, StoredAnswer> | null> {
  const answers = new Map<string, StoredAnswer>();
  for (let index = 0; index < turnIds.length; index += READ_BATCH) {
    const batch = turnIds.slice(index, index + READ_BATCH);
    const { data, error } = await admin.rpc('read_unified_turn_answers', { p_turn_ids: batch });
    if (error) {
      logDbError('read_unified_turn_answers', error);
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
      });
    }
  }
  return answers;
}
