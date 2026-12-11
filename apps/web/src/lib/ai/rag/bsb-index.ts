import 'server-only';
import { randomUUID } from 'node:crypto';
import { isOkfV02 } from '@/lib/bsb/okf';
import { EmbedGateClosedError } from '@hr-portal/ai';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkBsbNote, embeddingInput } from './bsb-chunks';
import { BSB_TENANT_KEY, isBsbRowUsable } from './bsb-live';

/**
 * D3: indexes one meeting note for retrieval. Shared by the Inngest function and the backfill
 * script. Readers are safe by construction: `match_unified_chunks` serves a note only when its
 * ready mark equals its current `content_revision`. Each run is an attempt bound to a token
 * (PR2 follow-up, review round 1):
 * `bsb_note_index_declare` records the token and the manifest (the ordered content hashes) for
 * the exact snapshot. On a ready revision the server alone decides (review round 2): a set that
 * passes `bsb_index_set_is_valid` is `already_ready` whatever this manifest says, and only an
 * invalid one is unserved and rebuilt (`repair`). Chunks are then staged STAGE_BATCH at a time
 * with the token (`bsb_note_index_stage` re-hashes each chunk's text in SQL against the manifest
 * and checks it is the note's own text at its UTF-16 offsets), and `bsb_note_index_finalize` checks the stored set is
 * exactly the manifest, all from this attempt, and sets the mark in ONE transaction. A newer
 * declaration supersedes an older attempt (`attempt_superseded`); its rows are never served.
 *
 * Note text leaves for OpenAI only after a one-statement check that the note is still eligible
 * at exactly the revision and version that were read (`bsb_source_snapshot_is_eligible`), run
 * immediately before every embedding request, retries included (B1). No live Google Drive check
 * here: retrieval already re-checks Drive before any chunk reaches a prompt (PR3).
 *
 * The database refuses (SQLSTATE BSB04) unless the note is eligible at exactly the revision and
 * version written. A refusal or a closed gate means the note changed or was withdrawn while we
 * worked: that run is superseded and skipped, never retried with stale text (the newer revision
 * gets its own run). Write failures are reported by a fixed class (`classifyWriteError`), never
 * by the database's message.
 *
 * Nothing here logs or returns note text or titles: results are an outcome label and counts.
 */

export type IndexOutcome =
  /** Chunks staged and the revision marked ready. */
  | 'indexed'
  /** This revision was already ready: nothing to do. */
  | 'already_ready'
  /** The note is missing or not eligible (draft, revoked, expired, not publishable). */
  | 'ineligible'
  /** The note changed or was withdrawn during the run (closed gate or BSB04): skipped. */
  | 'superseded'
  /** A newer attempt for the same note took over (BSB06): that attempt finishes the work. */
  | 'attempt_superseded'
  /** The revision was ready with a set the server found invalid; it was rebuilt (R1-B, R2). */
  | 'repaired'
  /** Nothing is left after the recorder header: marked failed, never served. */
  | 'no_content';

export interface IndexResult {
  sourceId: string;
  outcome: IndexOutcome;
  revision: number | null;
  chunks: number;
  embeddingTokens: number;
}

export interface EmbedBatchOptions {
  signal?: AbortSignal;
  /**
   * Must be awaited immediately before every outbound request (retries included), with the
   * request started in the same step; false means send nothing more and reject with
   * `EmbedGateClosedError`. `embedTexts` implements this contract.
   */
  gate?: () => Promise<boolean>;
}

export type EmbedBatchFn = (
  texts: ReadonlyArray<string>,
  options: EmbedBatchOptions
) => Promise<{ embeddings: Array<Array<number>>; totalTokens: number }>;

export interface IndexDeps {
  /** Service-role client. Callers reach this only behind their own authorization. */
  admin: SupabaseClient;
  embed: EmbedBatchFn;
  now?: () => Date;
  signal?: AbortSignal;
}

/** Fixed error codes stored in `bsb_note_index_state.last_error_code` (never content). */
export type IndexErrorCode =
  | 'read_failed'
  /** The eligibility check before an embedding batch failed (round 2, S3): retry, not supersede. */
  | 'gate_check_failed'
  | 'embed_failed'
  | WriteFailureClass;

/**
 * Why a stage or finalize call failed, as a fixed label (PR2 follow-up). Derived from the HTTP
 * status and SQLSTATE only, never the message, so it can be logged, counted and stored.
 */
export type WriteFailureClass =
  /** HTTP 413 from a proxy in front of the API. */
  | 'payload_too_large'
  /** SQLSTATE 57014: the statement ran past the API role's statement timeout (8 s). */
  | 'statement_timeout'
  /** SQLSTATE 55P03: another writer held the note's lock past lock_timeout. */
  | 'lock_timeout'
  /** The gateway gave up or had no database connection (504, 544, PGRST003). */
  | 'gateway_timeout'
  /** The request never got an HTTP answer (connection reset, DNS, abort). */
  | 'network'
  /** BSB01: the ready guard counted a different number of chunks. */
  | 'count_mismatch'
  /** BSB02: the stored rows are not the declared manifest (an interrupted or overlapping run). */
  | 'incomplete_set'
  /**
   * BSB07 (not the declared chunk), BSB08 (not the note's text at its offsets) or a failed CHECK
   * (23514) on the chunk row itself. The write guards raise BSB04 since 20261211000010, so a
   * 23514 is never an eligibility or expiry refusal.
   */
  | 'invalid_chunk'
  /** Anything else. */
  | 'write_failed';

export class IndexError extends Error {
  constructor(readonly code: IndexErrorCode) {
    super(`bsb index: ${code}`);
    this.name = 'IndexError';
  }
}

const NOTE_COLUMNS =
  'id,tenant_key,decision,revoked_at,expires_at,retention_rule,retention_until,classification,processor,source_owner_email,acl_checked_at,okf,title,source_modified_at,content_revision';

/** Not eligible at this revision and version (20261211000009's snapshot check). */
const SUPERSEDED = 'BSB04';
/** A newer attempt for this note took over (20261211000009). */
const ATTEMPT_SUPERSEDED = 'BSB06';

/** The outcome a stage or finalize error ends the run with, when it is not a failure. */
function endedBy(error: WriteError): IndexOutcome | null {
  if (error?.code === SUPERSEDED) return 'superseded';
  if (error?.code === ATTEMPT_SUPERSEDED) return 'attempt_superseded';
  return null;
}
/** Chunks per stage request: about 0.5 MB with vectors, far below every documented limit. */
export const STAGE_BATCH = 16;

type WriteError = { code?: string | null } | null | undefined;

/** Maps a failed write (its HTTP status and error code only) to a fixed class. */
export function classifyWriteError(error: WriteError, status?: number): WriteFailureClass {
  const code = error?.code ?? '';
  if (status === 413) return 'payload_too_large';
  if (code === '57014') return 'statement_timeout';
  if (code === '55P03') return 'lock_timeout';
  if (code === 'BSB01') return 'count_mismatch';
  if (code === 'BSB02') return 'incomplete_set';
  // Supersession is BSB04 (attempt functions and write guards), so a 23514 is a failed CHECK.
  if (code === 'BSB07' || code === 'BSB08' || code === '23514') return 'invalid_chunk';
  if (code === 'PGRST003' || status === 504 || status === 544) return 'gateway_timeout';
  if (!status) return 'network';
  return 'write_failed';
}

async function readNote(admin: SupabaseClient, sourceId: string) {
  const { data, error } = await admin
    .from('bsb_okf_sources')
    .select(NOTE_COLUMNS)
    .eq('id', sourceId)
    .eq('tenant_key', BSB_TENANT_KEY)
    .maybeSingle();
  if (error) throw new IndexError('read_failed');
  return (data as Record<string, unknown> | null) ?? null;
}

/** Atomic in the database: counts the attempt and never downgrades a ready mark. */
async function recordAttempt(
  admin: SupabaseClient,
  sourceId: string,
  status: 'pending' | 'failed',
  errorCode: string | null,
  countAttempt: boolean
): Promise<void> {
  const { error, status: httpStatus } = await admin.rpc('bsb_note_index_record_attempt', {
    p_source_id: sourceId,
    p_status: status,
    p_error_code: errorCode,
    p_count_attempt: countAttempt,
  });
  // Review R1-S3: the same fixed classes as the index writes (a lock wait can time out here).
  if (error) throw new IndexError(classifyWriteError(error, httpStatus));
}

/**
 * Indexes the note's current revision. Throws `IndexError` for a retryable failure (after
 * recording its code); returns an outcome for everything that is final.
 */
export async function indexBsbSource(deps: IndexDeps, sourceId: string): Promise<IndexResult> {
  const now = deps.now ?? (() => new Date());
  const result: IndexResult = {
    sourceId,
    outcome: 'ineligible',
    revision: null,
    chunks: 0,
    embeddingTokens: 0,
  };

  const note = await readNote(deps.admin, sourceId);
  if (!(note && isBsbRowUsable(note, now()) && isOkfV02(note.okf))) return result;
  const { data: eligible, error: eligibleError } = await deps.admin.rpc('bsb_source_is_eligible', {
    p_source_id: sourceId,
  });
  if (eligibleError) throw new IndexError('read_failed');
  if (eligible !== true) return result;

  const revision = Number(note.content_revision);
  const version = String(note.source_modified_at);
  result.revision = revision;

  const chunks = chunkBsbNote(note.okf.sourceText);
  if (chunks.length === 0) {
    await recordAttempt(deps.admin, sourceId, 'failed', 'no_chunks', true);
    result.outcome = 'no_content';
    return result;
  }

  // Declare this attempt and its manifest (the ordered content hashes) for the exact snapshot.
  // The database answers whether the revision is already ready with exactly this set, or ready
  // with a different set that it has just stopped serving (`repair`, review R1-B).
  const attempt = randomUUID();
  const snapshotArgs = { p_source_id: sourceId, p_revision: revision, p_version: version };
  const declared = await deps.admin.rpc('bsb_note_index_declare', {
    ...snapshotArgs,
    p_attempt: attempt,
    p_hashes: chunks.map((chunk) => chunk.sha256),
  });
  if (declared.error?.code === SUPERSEDED) {
    result.outcome = 'superseded';
    return result;
  }
  if (declared.error) {
    const code = classifyWriteError(declared.error, declared.status);
    await recordAttempt(deps.admin, sourceId, 'failed', code, true).catch(() => undefined);
    throw new IndexError(code);
  }
  if (declared.data === 'already_ready') {
    result.outcome = 'already_ready';
    return result;
  }
  const repairing = declared.data === 'repair';
  await recordAttempt(deps.admin, sourceId, 'pending', null, true);

  const fail = async (code: IndexErrorCode): Promise<never> => {
    await recordAttempt(deps.admin, sourceId, 'failed', code, false).catch(() => undefined);
    throw new IndexError(code);
  };

  // B1: the exact snapshot whose text is about to leave, re-checked before every request. A
  // check that errors keeps the gate closed too, but it is not proof the note changed, so it
  // ends as a retryable failure instead of `superseded` (round 2, S3).
  let gateCheckFailed = false;
  const gate = async (): Promise<boolean> => {
    try {
      const { data, error } = await deps.admin.rpc('bsb_source_snapshot_is_eligible', {
        p_source_id: sourceId,
        p_revision: revision,
        p_version: version,
      });
      if (error) gateCheckFailed = true;
      return !error && data === true;
    } catch {
      gateCheckFailed = true;
      return false;
    }
  };

  let vectors: Array<Array<number>>;
  try {
    const title = typeof note.title === 'string' ? note.title : '';
    const embedded = await deps.embed(
      chunks.map((chunk) => embeddingInput(title, version, chunk)),
      deps.signal ? { signal: deps.signal, gate } : { gate }
    );
    vectors = embedded.embeddings;
    result.embeddingTokens = embedded.totalTokens;
    if (vectors.length !== chunks.length) return await fail('embed_failed');
  } catch (error) {
    if (error instanceof IndexError) throw error;
    if (error instanceof EmbedGateClosedError) {
      if (gateCheckFailed) return await fail('gate_check_failed');
      result.outcome = 'superseded';
      return result;
    }
    return await fail('embed_failed');
  }

  // Stage the exact revision in bounded requests, then check the set and flip the mark in one
  // transaction. Any refusal on the way leaves nothing served.
  const rows = chunks.map((chunk, i) => ({
    chunk_index: chunk.chunkIndex,
    start_offset: chunk.startOffset,
    end_offset: chunk.endOffset,
    content_sha256: chunk.sha256,
    chunk_text: chunk.text,
    embedding: vectors[i],
  }));
  for (let offset = 0; offset < rows.length; offset += STAGE_BATCH) {
    const batch = rows.slice(offset, offset + STAGE_BATCH);
    const staged = await deps.admin.rpc('bsb_note_index_stage', {
      ...snapshotArgs,
      p_attempt: attempt,
      p_chunks: batch,
    });
    const ended = endedBy(staged.error);
    if (ended) {
      result.outcome = ended;
      return result;
    }
    if (staged.error) return await fail(classifyWriteError(staged.error, staged.status));
    if (Number(staged.data) !== batch.length) return await fail('write_failed');
  }

  const finalized = await deps.admin.rpc('bsb_note_index_finalize', {
    ...snapshotArgs,
    p_attempt: attempt,
  });
  const ended = endedBy(finalized.error);
  if (ended) {
    result.outcome = ended;
    return result;
  }
  if (finalized.error) return await fail(classifyWriteError(finalized.error, finalized.status));
  if (finalized.data === 'already_ready') {
    result.outcome = 'already_ready';
    return result;
  }
  if (finalized.data !== 'indexed') return await fail('write_failed');

  result.outcome = repairing ? 'repaired' : 'indexed';
  result.chunks = chunks.length;
  return result;
}
