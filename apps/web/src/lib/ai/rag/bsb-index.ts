import 'server-only';
import { isOkfV02 } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkBsbNote, embeddingInput } from './bsb-chunks';
import { BSB_TENANT_KEY, isBsbRowUsable } from './bsb-live';

/**
 * D3: indexes one meeting note for retrieval. Shared by the Inngest function and the backfill
 * script. The order is what keeps readers safe: chunks for the note's current revision are
 * written first, and the ready mark (`indexed_revision`) last; `match_unified_chunks` serves a
 * note only when the mark equals its current `content_revision`, so a reader never sees a
 * half-indexed or superseded note.
 *
 * The database guards both writes: each takes a share lock on the note and refuses (SQLSTATE
 * 23514) unless the note is eligible at exactly the revision and version written. A refusal means
 * the note changed or was withdrawn while we worked: that run is superseded and skipped, never
 * retried with stale text (the newer revision gets its own run).
 *
 * Nothing here logs or returns note text or titles: results are an outcome label and counts.
 */

export type IndexOutcome =
  /** Chunks written and the revision marked ready. */
  | 'indexed'
  /** This revision was already ready: nothing to do. */
  | 'already_ready'
  /** The note is missing or not eligible (draft, revoked, expired, not publishable). */
  | 'ineligible'
  /** The note changed or was withdrawn during the run (a 23514 refusal): skipped. */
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

export type EmbedBatchFn = (
  texts: ReadonlyArray<string>,
  options: { signal?: AbortSignal }
) => Promise<{ embeddings: Array<Array<number>>; totalTokens: number }>;

export interface IndexDeps {
  /** Service-role client. Callers reach this only behind their own authorization. */
  admin: SupabaseClient;
  embed: EmbedBatchFn;
  now?: () => Date;
  signal?: AbortSignal;
}

/** Fixed error codes stored in `bsb_note_index_state.last_error_code` (never content). */
export type IndexErrorCode = 'read_failed' | 'embed_failed' | 'write_failed';

export class IndexError extends Error {
  constructor(readonly code: IndexErrorCode) {
    super(`bsb index: ${code}`);
    this.name = 'IndexError';
  }
}

/** Rows per chunk insert: each insert is its own short transaction. */
const INSERT_BATCH = 50;

const NOTE_COLUMNS =
  'id,tenant_key,decision,revoked_at,expires_at,retention_rule,retention_until,classification,processor,source_owner_email,acl_checked_at,okf,title,source_modified_at,content_revision';

function isGuardRefusal(error: { code?: string } | null): boolean {
  return error?.code === '23514';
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

async function readState(admin: SupabaseClient, sourceId: string) {
  const { data, error } = await admin
    .from('bsb_note_index_state')
    .select('status,indexed_revision,attempt_count')
    .eq('source_id', sourceId)
    .maybeSingle();
  if (error) throw new IndexError('read_failed');
  return data as { status: string; indexed_revision: number | null; attempt_count: number } | null;
}

async function recordAttempt(
  admin: SupabaseClient,
  sourceId: string,
  attempts: number,
  now: Date,
  fields: { status: 'pending' | 'failed'; last_error_code: string | null }
): Promise<void> {
  const { error } = await admin.from('bsb_note_index_state').upsert(
    {
      source_id: sourceId,
      ...fields,
      attempt_count: attempts,
      last_attempt_at: now.toISOString(),
    },
    { onConflict: 'source_id' }
  );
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
  const attempts = (state?.attempt_count ?? 0) + 1;

  const chunks = chunkBsbNote(note.okf.sourceText);
  if (chunks.length === 0) {
    await recordAttempt(deps.admin, sourceId, attempts, now(), {
      status: 'failed',
      last_error_code: 'no_chunks',
    });
    result.outcome = 'no_content';
    return result;
  }
  await recordAttempt(deps.admin, sourceId, attempts, now(), {
    status: 'pending',
    last_error_code: null,
  });

  const fail = async (code: IndexErrorCode): Promise<never> => {
    await recordAttempt(deps.admin, sourceId, attempts, now(), {
      status: 'failed',
      last_error_code: code,
    }).catch(() => undefined);
    throw new IndexError(code);
  };

  let vectors: Array<Array<number>>;
  try {
    const title = typeof note.title === 'string' ? note.title : '';
    const embedded = await deps.embed(
      chunks.map((chunk) => embeddingInput(title, version, chunk)),
      deps.signal ? { signal: deps.signal } : {}
    );
    vectors = embedded.embeddings;
    result.embeddingTokens = embedded.totalTokens;
    if (vectors.length !== chunks.length) return await fail('embed_failed');
  } catch (error) {
    if (error instanceof IndexError) throw error;
    return await fail('embed_failed');
  }

  // A failed earlier attempt can leave some chunks at this revision: start this revision over.
  const { error: clearError } = await deps.admin
    .from('bsb_note_chunks')
    .delete()
    .eq('source_id', sourceId)
    .eq('source_revision', revision);
  if (clearError) return await fail('write_failed');

  for (let offset = 0; offset < chunks.length; offset += INSERT_BATCH) {
    const rows = chunks.slice(offset, offset + INSERT_BATCH).map((chunk, i) => ({
      source_id: sourceId,
      source_revision: revision,
      source_version: version,
      chunk_index: chunk.chunkIndex,
      start_offset: chunk.startOffset,
      end_offset: chunk.endOffset,
      content_sha256: chunk.sha256,
      chunk_text: chunk.text,
      embedding: JSON.stringify(vectors[offset + i]),
    }));
    const { error } = await deps.admin.from('bsb_note_chunks').insert(rows);
    if (isGuardRefusal(error)) {
      result.outcome = 'superseded';
      return result;
    }
    if (error) return await fail('write_failed');
  }

  // Last: the ready mark. The guard recounts the chunks at this revision.
  const { error: readyError } = await deps.admin
    .from('bsb_note_index_state')
    .update({
      status: 'ready',
      indexed_revision: revision,
      indexed_version: version,
      ready_at: now().toISOString(),
      chunk_count: chunks.length,
      last_error_code: null,
    })
    .eq('source_id', sourceId);
  if (isGuardRefusal(readyError)) {
    result.outcome = 'superseded';
    return result;
  }
  if (readyError) return await fail('write_failed');

  result.outcome = 'indexed';
  result.chunks = chunks.length;
  return result;
}
