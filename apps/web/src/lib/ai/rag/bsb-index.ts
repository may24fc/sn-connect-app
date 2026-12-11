import 'server-only';
import { isOkfV02 } from '@/lib/bsb/okf';
import { EmbedGateClosedError } from '@hr-portal/ai';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkBsbNote, embeddingInput } from './bsb-chunks';
import { BSB_TENANT_KEY, isBsbRowUsable } from './bsb-live';

/**
 * D3: indexes one meeting note for retrieval. Shared by the Inngest function and the backfill
 * script. Readers are safe by construction: `bsb_note_index_publish` replaces the revision's
 * chunks and sets the ready mark in ONE transaction (serialized per note, whoever runs it), and
 * `match_unified_chunks` serves a note only when the mark equals its current `content_revision`.
 * A worker that dies midway leaves nothing behind (review round 1, B2).
 *
 * Note text leaves for OpenAI only after a one-statement check that the note is still eligible
 * at exactly the revision and version that were read (`bsb_source_snapshot_is_eligible`), run
 * immediately before every embedding request, retries included (B1). No live Google Drive check
 * here: retrieval already re-checks Drive before any chunk reaches a prompt (PR3).
 *
 * The publish refuses (SQLSTATE 23514) unless the note is eligible at exactly the revision and
 * version written. A refusal or a closed gate means the note changed or was withdrawn while we
 * worked: that run is superseded and skipped, never retried with stale text (the newer revision
 * gets its own run). A chunk-count mismatch has its own code (BSB01) and is a failure.
 *
 * Nothing here logs or returns note text or titles: results are an outcome label and counts.
 */

export type IndexOutcome =
  /** Chunks published and the revision marked ready. */
  | 'indexed'
  /** This revision was already ready: nothing to do. */
  | 'already_ready'
  /** The note is missing or not eligible (draft, revoked, expired, not publishable). */
  | 'ineligible'
  /** The note changed or was withdrawn during the run (closed gate or a 23514 refusal): skipped. */
  | 'superseded'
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
  | 'write_failed'
  | 'count_mismatch';

export class IndexError extends Error {
  constructor(readonly code: IndexErrorCode) {
    super(`bsb index: ${code}`);
    this.name = 'IndexError';
  }
}

const NOTE_COLUMNS =
  'id,tenant_key,decision,revoked_at,expires_at,retention_rule,retention_until,classification,processor,source_owner_email,acl_checked_at,okf,title,source_modified_at,content_revision';

/** Not eligible at this revision and version (the publish's own check or a write guard). */
const SUPERSEDED = '23514';
/** The ready guard's chunk-count mismatch (20261211000006). */
const COUNT_MISMATCH = 'BSB01';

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

async function readState(admin: SupabaseClient, sourceId: string) {
  const { data, error } = await admin
    .from('bsb_note_index_state')
    .select('status,indexed_revision')
    .eq('source_id', sourceId)
    .maybeSingle();
  if (error) throw new IndexError('read_failed');
  return data as { status: string; indexed_revision: number | null } | null;
}

/** Atomic in the database: counts the attempt and never downgrades a ready mark. */
async function recordAttempt(
  admin: SupabaseClient,
  sourceId: string,
  status: 'pending' | 'failed',
  errorCode: string | null,
  countAttempt: boolean
): Promise<void> {
  const { error } = await admin.rpc('bsb_note_index_record_attempt', {
    p_source_id: sourceId,
    p_status: status,
    p_error_code: errorCode,
    p_count_attempt: countAttempt,
  });
  if (error) throw new IndexError('write_failed');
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

  const state = await readState(deps.admin, sourceId);
  if (state?.status === 'ready' && Number(state.indexed_revision) === revision) {
    result.outcome = 'already_ready';
    return result;
  }

  const chunks = chunkBsbNote(note.okf.sourceText);
  if (chunks.length === 0) {
    await recordAttempt(deps.admin, sourceId, 'failed', 'no_chunks', true);
    result.outcome = 'no_content';
    return result;
  }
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

  const { data: published, error: publishError } = await deps.admin.rpc('bsb_note_index_publish', {
    p_source_id: sourceId,
    p_revision: revision,
    p_version: version,
    p_chunks: chunks.map((chunk, i) => ({
      chunk_index: chunk.chunkIndex,
      start_offset: chunk.startOffset,
      end_offset: chunk.endOffset,
      content_sha256: chunk.sha256,
      chunk_text: chunk.text,
      embedding: vectors[i],
    })),
  });
  if (publishError?.code === SUPERSEDED) {
    result.outcome = 'superseded';
    return result;
  }
  if (publishError?.code === COUNT_MISMATCH) return await fail('count_mismatch');
  if (publishError || Number(published) !== chunks.length) return await fail('write_failed');

  result.outcome = 'indexed';
  result.chunks = chunks.length;
  return result;
}
