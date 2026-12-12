/**
 * Shared types for the unified RAG library. Nothing here is persisted directly: persistence
 * (PR4) maps these to the shapes `persist_unified_turn_answer` accepts.
 */

export type RagSourceKind = 'knowledge' | 'bsb';

/** The knowledge access levels an answer can be stamped with (`unified_ai_turn_answers`). */
export type KnowledgeAccess = 'all' | 'admin';

/**
 * R2-5: the most restricted level among knowledge items, as retrieved. Anything that is not
 * exactly `all` (missing, unknown, `admin`) counts as `admin`: fail closed. No items: `all`.
 */
export function knowledgeLevelOf(
  levels: ReadonlyArray<string | null | undefined>
): KnowledgeAccess {
  return levels.every((level) => level === 'all') ? 'all' : 'admin';
}

/** The higher of two levels. */
export function maxKnowledgeAccess(a: KnowledgeAccess, b: KnowledgeAccess): KnowledgeAccess {
  return a === 'admin' || b === 'admin' ? 'admin' : 'all';
}

/** One row of `match_unified_chunks` (20261211000002), camel-cased and validated. */
export interface RetrievedChunk {
  kind: RagSourceKind;
  chunkId: string;
  sourceId: string;
  sourceTitle: string;
  /** Note version (BSB) or knowledge_sources.updated_at (knowledge). */
  sourceVersion: string;
  /** content_revision for BSB; null for knowledge. */
  sourceRevision: number | null;
  chunkIndex: number;
  chunkText: string;
  metadata: Record<string, unknown> | null;
  startOffset: number | null;
  endOffset: number | null;
  contentSha256: string | null;
  similarity: number | null;
  vectorRank: number | null;
  ftsRank: number | null;
  rrfScore: number;
  /** BSB: the Google Doc, set by the live gate so the final gate can re-read its version (B2). */
  driveFileId?: string;
  /** Knowledge: `knowledge_sources.access_level`, read in the retrieval statement itself (R2-5). */
  accessLevel?: string | null;
}

/**
 * One numbered source block shown to the model. `n` is the citation number; the text is the
 * verbatim chunk (or section) that the block carries.
 */
export interface ContextSource {
  n: number;
  kind: RagSourceKind;
  sourceId: string;
  title: string;
  /** ISO date for display in the block header; null when unknown. */
  date: string | null;
  version: string;
  revision: number | null;
  chunkIndex: number;
  text: string;
  startOffset: number | null;
  endOffset: number | null;
  sha256: string | null;
  /** BSB: the Google Doc the final gate re-reads before the model request (B2). */
  driveFileId?: string;
  /** Knowledge: the access level the source was read at (R2-5); missing counts as `admin`. */
  accessLevel?: string | null;
}

/** A citation record in the shape `unified_rag_citations_are_valid` accepts (no text). */
export type CitationRecord =
  | { n: number; kind: 'knowledge'; sourceId: string; chunkIndex: number; version?: string }
  | {
      n: number;
      kind: 'bsb';
      sourceId: string;
      chunkIndex: number;
      revision: number;
      version: string;
      start: number;
      end: number;
      sha256: string;
    };
