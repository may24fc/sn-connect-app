import 'server-only';
import { isSameInstant } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { LiveNote, NoteExpectation } from './bsb-live';
import type { RetrievalScope } from './scope';
import type { ContextSource, RetrievedChunk } from './types';

/**
 * Hybrid retrieval (D4) and context selection (D5).
 *
 * `match_unified_chunks` returns up to 24 RRF-fused rows. Selection here keeps the best few,
 * spread across sources, under a character budget, and decides whether to abstain.
 */

export const LOOKUP_CHUNKS = 8;
export const COMPARE_CHUNKS = 12;
export const MAX_CHUNKS_PER_SOURCE = 3;
export const CONTEXT_CHAR_BUDGET = 24_000;
/** Abstain unless some candidate has a full-text hit or a cosine similarity of at least this. */
export const ABSTAIN_MIN_SIMILARITY = 0.3;
/** At most this many source ids carried forward from earlier turns (multi-turn scope). */
export const MAX_SCOPED_SOURCE_IDS = 20;

const uuid = z.string().uuid();
const nullableInt = z.number().int().nullable();

const rpcRowSchema = z.object({
  kind: z.enum(['knowledge', 'bsb']),
  chunk_id: uuid,
  source_id: uuid,
  source_title: z.string(),
  source_version: z.string(),
  source_revision: z.union([z.number(), z.string().regex(/^\d+$/)]).nullable(),
  chunk_index: z.number().int().min(0),
  chunk_text: z.string(),
  metadata: z.record(z.unknown()).nullable(),
  start_offset: nullableInt,
  end_offset: nullableInt,
  content_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  similarity: z.number().nullable(),
  vector_rank: nullableInt,
  fts_rank: nullableInt,
  rrf_score: z.number(),
  /** R2-5: `match_unified_chunks_v2` adds the knowledge source's level from the same statement. */
  source_access_level: z.string().nullable().optional(),
});

/** Parses RPC rows; any malformed row is dropped rather than trusted. */
export function parseRetrievedRows(rows: unknown): Array<RetrievedChunk> {
  if (!Array.isArray(rows)) return [];
  const chunks: Array<RetrievedChunk> = [];
  for (const row of rows) {
    const parsed = rpcRowSchema.safeParse(row);
    if (!parsed.success) continue;
    const r = parsed.data;
    chunks.push({
      kind: r.kind,
      chunkId: r.chunk_id,
      sourceId: r.source_id.toLowerCase(),
      sourceTitle: r.source_title,
      sourceVersion: r.source_version,
      sourceRevision: r.source_revision === null ? null : Number(r.source_revision),
      chunkIndex: r.chunk_index,
      chunkText: r.chunk_text,
      metadata: r.metadata,
      startOffset: r.start_offset,
      endOffset: r.end_offset,
      contentSha256: r.content_sha256,
      similarity: r.similarity,
      vectorRank: r.vector_rank,
      ftsRank: r.fts_rank,
      rrfScore: r.rrf_score,
      accessLevel: r.source_access_level ?? null,
    });
  }
  return chunks;
}

export interface SearchRequest {
  embedding: ReadonlyArray<number>;
  queryText: string;
  scope: RetrievalScope;
  /** Restricts to these sources (follow-up turns); rechecked by the RPC and the BSB gate. */
  sourceIds?: ReadonlyArray<string>;
  /** Cancels the query (B3). */
  signal?: AbortSignal;
}

/** A retrieval backend: the RPC in production, an in-memory index in the CI eval. */
export type SearchFn = (request: SearchRequest) => Promise<Array<RetrievedChunk>>;

export class RetrievalError extends Error {
  readonly code: string | null;
  constructor(code: string | null) {
    super('Retrieval failed');
    this.name = 'RetrievalError';
    this.code = code;
  }
}

/**
 * The production backend: `match_unified_chunks` through the service-role client. Only the
 * scope decides `allowed_access_levels` and `include_bsb`. Errors carry the Postgres code only,
 * never PostgREST details (they can echo the query).
 */
export function rpcSearch(admin: SupabaseClient): SearchFn {
  return async (request) => {
    const sourceIds = request.sourceIds
      ?.filter((id) => uuid.safeParse(id).success)
      .slice(0, MAX_SCOPED_SOURCE_IDS);
    const query = admin.rpc('match_unified_chunks_v2', {
      query_embedding: JSON.stringify(request.embedding),
      query_text: request.queryText.slice(0, 2_000),
      allowed_access_levels: [...request.scope.allowedAccessLevels],
      include_bsb: request.scope.includeBsb,
      source_ids: sourceIds && sourceIds.length > 0 ? sourceIds : null,
    });
    const { data, error } = await (request.signal ? query.abortSignal(request.signal) : query);
    if (error) throw new RetrievalError(typeof error.code === 'string' ? error.code : null);
    return parseRetrievedRows(data);
  };
}

/** D5: a chunk counts as evidence with a full-text hit or a cosine of at least 0.30. */
export function meetsEvidenceThreshold(chunk: RetrievedChunk): boolean {
  return (
    chunk.ftsRank !== null ||
    (chunk.similarity !== null && chunk.similarity >= ABSTAIN_MIN_SIMILARITY)
  );
}

/** D5 abstention: no full-text hit and no candidate at cosine ≥ 0.30. */
export function shouldAbstain(chunks: ReadonlyArray<RetrievedChunk>): boolean {
  return !chunks.some(meetsEvidenceThreshold);
}

/**
 * #7: meeting-note chunks below the D5 threshold are dropped before selection, so a weak note
 * match never costs a Drive check or the BSB limit. Knowledge chunks are kept (no live check).
 */
export function dropWeakNoteChunks(chunks: ReadonlyArray<RetrievedChunk>): Array<RetrievedChunk> {
  return chunks.filter((chunk) => chunk.kind === 'knowledge' || meetsEvidenceThreshold(chunk));
}

/** Byte order of lowercase uuids, as Postgres orders `uuid` (not locale order). */
function compareIds(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * The RPC's final order (#12): `rrf_score DESC, similarity DESC NULLS LAST, chunk_id`, so the
 * app and `match_unified_chunks` break ties the same way.
 */
export function byScore(a: RetrievedChunk, b: RetrievedChunk): number {
  if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
  if (a.similarity !== b.similarity) {
    if (a.similarity === null) return 1;
    if (b.similarity === null) return -1;
    return b.similarity - a.similarity;
  }
  return compareIds(a.chunkId, b.chunkId);
}

interface SelectState {
  picked: Array<RetrievedChunk>;
  seen: Set<string>;
  perSource: Map<string, number>;
  chars: number;
}

function tryPick(state: SelectState, chunk: RetrievedChunk, limit: number): boolean {
  if (state.picked.length >= limit || state.seen.has(chunk.chunkId)) return false;
  const count = state.perSource.get(chunk.sourceId) ?? 0;
  if (count >= MAX_CHUNKS_PER_SOURCE) return false;
  if (state.chars + chunk.chunkText.length > CONTEXT_CHAR_BUDGET && state.picked.length > 0) {
    return false;
  }
  state.picked.push(chunk);
  state.seen.add(chunk.chunkId);
  state.perSource.set(chunk.sourceId, count + 1);
  state.chars += chunk.chunkText.length;
  return true;
}

function newState(): SelectState {
  return { picked: [], seen: new Set(), perSource: new Map(), chars: 0 };
}

/** Lookup: the best 8 by RRF score, at most 3 per source, within the character budget. */
export function selectLookupChunks(
  chunks: ReadonlyArray<RetrievedChunk>,
  limit: number = LOOKUP_CHUNKS
): Array<RetrievedChunk> {
  const state = newState();
  for (const chunk of [...chunks].sort(byScore)) tryPick(state, chunk, limit);
  return state.picked;
}

/**
 * Compare (D9): one result list per subquery. Each list gets an equal quota of the 12 slots,
 * filled round-robin so no side drowns out another; unused quota goes to the best leftovers.
 */
export function selectCompareChunks(
  perSubquery: ReadonlyArray<ReadonlyArray<RetrievedChunk>>,
  limit: number = COMPARE_CHUNKS
): Array<RetrievedChunk> {
  const lists = perSubquery.map((list) => [...list].sort(byScore));
  if (lists.length === 0) return [];
  const quota = Math.max(1, Math.floor(limit / lists.length));
  const state = newState();
  const taken = lists.map(() => 0);
  const cursors = lists.map(() => 0);
  let progressed = true;
  while (progressed && state.picked.length < limit) {
    progressed = false;
    lists.forEach((list, i) => {
      while ((cursors[i] ?? 0) < list.length && (taken[i] ?? 0) < quota) {
        const chunk = list[cursors[i] ?? 0];
        cursors[i] = (cursors[i] ?? 0) + 1;
        if (chunk && tryPick(state, chunk, limit)) {
          taken[i] = (taken[i] ?? 0) + 1;
          progressed = true;
          break;
        }
      }
    });
  }
  const leftovers = lists.flat().sort(byScore);
  for (const chunk of leftovers) tryPick(state, chunk, limit);
  return state.picked;
}

/** The BSB chunks of a selection, best first, as gate expectations (version and revision). */
export function bsbExpectations(chunks: ReadonlyArray<RetrievedChunk>): Array<NoteExpectation> {
  return chunks
    .filter((chunk) => chunk.kind === 'bsb')
    .map((chunk) => ({
      sourceId: chunk.sourceId,
      version: chunk.sourceVersion,
      revision: chunk.sourceRevision,
    }));
}

/**
 * Keeps knowledge chunks and only those BSB chunks whose note passed the live gate, that were
 * indexed from the exact snapshot the gate approved (revision and version, checked per chunk:
 * the gate checks one expectation per note, so a stale sibling chunk from a parallel search
 * must not ride along), and whose text is still exactly the note's text at the stored offsets.
 * A chunk that fails is dropped, never repaired.
 */
export function keepLiveChunks(
  chunks: ReadonlyArray<RetrievedChunk>,
  live: ReadonlyMap<string, LiveNote>
): Array<RetrievedChunk> {
  return chunks.flatMap((chunk) => {
    if (chunk.kind === 'knowledge') return [chunk];
    const note = live.get(chunk.sourceId);
    if (!note || chunk.startOffset === null || chunk.endOffset === null) return [];
    if (
      chunk.sourceRevision !== note.revision ||
      !isSameInstant(chunk.sourceVersion, note.version)
    ) {
      return [];
    }
    const text = note.okf.sourceText.slice(chunk.startOffset, chunk.endOffset);
    if (text !== chunk.chunkText) return [];
    // B2: the final gate re-reads this Google Doc right before the model request.
    return [{ ...chunk, driveFileId: note.driveFileId }];
  });
}

/** Numbers the selected chunks [1..n] in order: the n is the citation number. */
export function toContextSources(chunks: ReadonlyArray<RetrievedChunk>): Array<ContextSource> {
  return chunks.map((chunk, index) => ({
    n: index + 1,
    kind: chunk.kind,
    sourceId: chunk.sourceId,
    title: chunk.sourceTitle,
    date: chunk.sourceVersion,
    version: chunk.sourceVersion,
    revision: chunk.sourceRevision,
    chunkIndex: chunk.chunkIndex,
    text: chunk.chunkText,
    startOffset: chunk.startOffset,
    endOffset: chunk.endOffset,
    sha256: chunk.contentSha256,
    ...(chunk.driveFileId ? { driveFileId: chunk.driveFileId } : {}),
    ...(chunk.kind === 'knowledge' ? { accessLevel: chunk.accessLevel ?? null } : {}),
  }));
}

/** Short display locator for the Sources list (no text). */
export function locatorFor(source: Pick<ContextSource, 'kind' | 'chunkIndex'>): string {
  return source.kind === 'bsb'
    ? `Meeting note, passage ${source.chunkIndex + 1}`
    : `Document, section ${source.chunkIndex + 1}`;
}
