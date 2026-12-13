import { createHash } from 'node:crypto';
import { stripBoilerplate } from '@/lib/ai/rag/boilerplate';
import { type SearchFn, type SearchRequest, byScore } from '@/lib/ai/rag/retrieve';
import type { RetrievedChunk } from '@/lib/ai/rag/types';
import { type FakeSupabase, fakeSupabase, snapshotRpc, snapshotSetRpc } from './fake-supabase';
import { KNOWLEDGE, type KnowledgeFixture, NOTES, type NoteFixture, noteRow } from './fixtures';

/**
 * The eval's world: fixtures indexed in memory, a TypeScript emulation of `match_unified_chunks`
 * (per-kind vector and full-text lists, a full join, RRF k=60, 0.25 vector floor, the RPC's
 * readiness, revision and lifecycle filters and tie-breakers, top 24), and fake Supabase clients for
 * the RLS reads and service-role RPCs. CI uses a deterministic hashed bag-of-words embedder; live
 * mode passes the real embedder. The RPC itself is covered by the PR1 rls suite.
 */

export type Embedder = (text: string) => Promise<Array<number>>;

export interface PoolEntry {
  chunk: { chunkId: string };
  cos: number;
  fts: number;
}

/**
 * One kind's fusion, as in the RPC: a vector list (distance, then id) and a full-text list
 * (rank DESC, then id), each cut to `listSize`, joined FULL so a full-text-only hit keeps its
 * full-text rank. Ids compare in byte order, as Postgres orders uuids.
 */
export function fuseRanks(
  pool: ReadonlyArray<PoolEntry>,
  listSize = 40
): Map<string, { vr: number | null; fr: number | null; cos: number }> {
  const idOrder = (a: PoolEntry, b: PoolEntry) =>
    a.chunk.chunkId < b.chunk.chunkId ? -1 : a.chunk.chunkId > b.chunk.chunkId ? 1 : 0;
  // A stored zero vector has no direction: its distance is NaN, which never ranks in SQL.
  const vector = pool
    .filter((entry) => Number.isFinite(entry.cos))
    .sort((a, b) => b.cos - a.cos || idOrder(a, b))
    .slice(0, listSize);
  const fullText = pool
    .filter((entry) => entry.fts > 0)
    .sort((a, b) => b.fts - a.fts || idOrder(a, b))
    .slice(0, listSize);
  const ranks = new Map<string, { vr: number | null; fr: number | null; cos: number }>();
  vector.forEach((entry, i) =>
    ranks.set(entry.chunk.chunkId, { vr: i + 1, fr: null, cos: entry.cos })
  );
  fullText.forEach((entry, i) => {
    const seen = ranks.get(entry.chunk.chunkId);
    if (seen) seen.fr = i + 1;
    else ranks.set(entry.chunk.chunkId, { vr: null, fr: i + 1, cos: entry.cos });
  });
  return ranks;
}

const STOP = new Set(
  'the a an and or of to in on for with at by from is are was were be been it its this that what which who how when where do does did can could should would will i you we they my our your me us about any all there their them as into than then also just only per'.split(
    ' '
  )
);

export function tokens(text: string): Array<string> {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9%\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 2 && !STOP.has(word))
    .map((word) => (word.length > 4 && word.endsWith('s') ? word.slice(0, -1) : word));
}

const DIMENSIONS = 512;

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Deterministic hashed bag-of-words embedder (CI only). Like a real embedding model it never
 * returns a zero vector: text with no tokens gets a unit vector on a dimension no token uses,
 * so it has a direction but matches nothing.
 */
export const fakeEmbed: Embedder = async (text) => {
  const vector = new Array<number>(DIMENSIONS + 1).fill(0);
  for (const token of tokens(text)) {
    const index = fnv1a(token) % DIMENSIONS;
    vector[index] = (vector[index] ?? 0) + 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) {
    vector[DIMENSIONS] = 1;
    return vector;
  }
  return vector.map((value) => value / norm);
};

export function vectorNorm(vector: ReadonlyArray<number>): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}

/** The RPC's check (`unified_rag_checked_query_vector`): a finite, non-zero norm. */
export class QueryVectorError extends Error {
  constructor() {
    super('match_unified_chunks: query embedding must have a finite, non-zero norm');
    this.name = 'QueryVectorError';
  }
}

function cosine(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  // As pgvector: a zero vector has no direction, so the cosine is NaN (never 0).
  return na && nb ? dot / Math.sqrt(na * nb) : Number.NaN;
}

interface Span {
  start: number;
  end: number;
}

/** Paragraph-aligned chunk spans (≤ max characters) inside [from, to). Verbatim slices. */
export function chunkSpans(text: string, from: number, to: number, max = 1_000): Array<Span> {
  const paragraphs: Array<Span> = [];
  const pattern = /\S[\s\S]*?(?=\n\s*\n|$)/g;
  const region = text.slice(from, to);
  for (const match of region.matchAll(pattern)) {
    const start = from + (match.index ?? 0);
    paragraphs.push({ start, end: start + match[0].length });
  }
  const spans: Array<Span> = [];
  let current: Span | null = null;
  for (const paragraph of paragraphs) {
    if (paragraph.end - paragraph.start > max) {
      if (current) spans.push(current);
      current = null;
      for (let s = paragraph.start; s < paragraph.end; s += max) {
        spans.push({ start: s, end: Math.min(s + max, paragraph.end) });
      }
      continue;
    }
    if (current && paragraph.end - current.start <= max) current.end = paragraph.end;
    else {
      if (current) spans.push(current);
      current = { ...paragraph };
    }
  }
  if (current) spans.push(current);
  return spans;
}

interface IndexedChunk extends RetrievedChunk {
  accessLevel: 'all' | 'admin' | null;
  embedding: Array<number>;
  tokenSet: Set<string>;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function uuidFor(seed: string): string {
  const hex = sha256(seed);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export interface WorldOptions {
  embed: Embedder;
  /** Simulates a retrieval bug or race: ineligible notes are returned too (the gate must hold). */
  leakIneligible?: boolean;
  /** Extra notes (live injection probes, multi-turn cases). */
  extraNotes?: Array<NoteFixture>;
  /** Extra documents (multi-turn cases), indexed apart from the golden fixtures. */
  extraKnowledge?: Array<KnowledgeFixture>;
}

export interface World {
  search: SearchFn;
  admin: FakeSupabase;
  /** The live `bsb_okf_sources` rows behind `admin` (tests mutate them to withdraw a note). */
  noteRows: Array<Record<string, unknown>>;
  /** The `knowledge_sources` rows behind `rlsFor` (tests mutate them to reclassify a document). */
  knowledgeRows: Array<Record<string, unknown>>;
  rlsFor: (role: 'employee' | 'admin') => FakeSupabase;
  readVersion: (fileId: string) => Promise<string>;
  notes: Array<NoteFixture>;
  /** Searches issued (for request accounting). */
  searches: Array<SearchRequest>;
  embedCalls: () => number;
  /**
   * The caller's meeting-note eligibility as `bsb_caller_snapshots_eligible` judges it (PR4 r1
   * B1); tests flip `eligible` to demote the caller mid-turn. `checks` counts the calls.
   */
  caller: { eligible: boolean; checks: number };
}

function sqlEligible(note: NoteFixture): boolean {
  return !note.revoked;
}

export async function buildWorld(options: WorldOptions): Promise<World> {
  let embedCount = 0;
  const embed: Embedder = async (text) => {
    embedCount += 1;
    return options.embed(text);
  };
  // Copies: tests mutate a world's notes (a Drive edit, a re-approval); fixtures stay as written.
  const notes = [...NOTES, ...(options.extraNotes ?? [])].map((note) => ({ ...note }));
  const docs = [...KNOWLEDGE, ...(options.extraKnowledge ?? [])];
  const chunks: Array<IndexedChunk> = [];
  const embeddingRows: Array<Record<string, unknown>> = [];

  for (const doc of docs) {
    const text = doc.content ?? doc.uploadText ?? '';
    const spans = chunkSpans(text, 0, text.length);
    for (const [index, span] of spans.entries()) {
      const chunkText = text.slice(span.start, span.end);
      chunks.push({
        kind: 'knowledge',
        chunkId: uuidFor(`${doc.id}:${index}`),
        sourceId: doc.id,
        sourceTitle: doc.title,
        sourceVersion: doc.updatedAt,
        sourceRevision: null,
        chunkIndex: index,
        chunkText,
        metadata: { startOffset: span.start, endOffset: span.end },
        startOffset: null,
        endOffset: null,
        contentSha256: null,
        similarity: null,
        vectorRank: null,
        ftsRank: null,
        rrfScore: 0,
        accessLevel: doc.accessLevel,
        embedding: await embed(`${doc.title}\n${chunkText}`),
        // The knowledge FTS column is built from chunk_text only (no title).
        tokenSet: new Set(tokens(chunkText)),
      });
      embeddingRows.push({
        id: uuidFor(`${doc.id}:${index}`),
        source_id: doc.id,
        chunk_index: index,
        chunk_text: chunkText,
        metadata: { startOffset: span.start, endOffset: span.end, sourceType: doc.sourceType },
      });
    }
  }

  for (const note of notes) {
    const ranges = stripBoilerplate(note.sourceText);
    let index = 0;
    for (const range of ranges) {
      for (const span of chunkSpans(note.sourceText, range.start, range.end)) {
        const chunkText = note.sourceText.slice(span.start, span.end);
        chunks.push({
          kind: 'bsb',
          chunkId: uuidFor(`${note.id}:${index}`),
          sourceId: note.id,
          sourceTitle: note.title,
          sourceVersion: note.approvedVersion,
          sourceRevision: note.chunkRevision ?? note.contentRevision,
          chunkIndex: index,
          chunkText,
          metadata: null,
          startOffset: span.start,
          endOffset: span.end,
          contentSha256: sha256(chunkText),
          similarity: null,
          vectorRank: null,
          ftsRank: null,
          rrfScore: 0,
          accessLevel: null,
          embedding: await embed(
            `${note.title} — ${note.approvedVersion.slice(0, 10)}\n${chunkText}`
          ),
          // `bsb_note_chunks.fts` is chunk text only: the note title is not searchable (#12).
          tokenSet: new Set(tokens(chunkText)),
        });
        index += 1;
      }
    }
  }

  const searches: Array<SearchRequest> = [];

  /** `b_live`: approved, not revoked, ready at the current revision and approved version. */
  const noteIsLive = (note: NoteFixture): boolean =>
    (options.leakIneligible || sqlEligible(note)) &&
    (note.indexStatus ?? 'ready') === 'ready' &&
    (note.indexedRevision ?? note.contentRevision) === note.contentRevision &&
    Date.parse(note.indexedVersion ?? note.approvedVersion) === Date.parse(note.approvedVersion);

  const inScope = (request: SearchRequest, chunk: IndexedChunk): boolean => {
    const allowedIds = request.sourceIds?.map((id) => id.toLowerCase());
    if (allowedIds && allowedIds.length > 0 && !allowedIds.includes(chunk.sourceId)) return false;
    if (chunk.kind === 'knowledge') {
      const doc = docs.find((d) => d.id === chunk.sourceId);
      // A reclassified row (a test) moves its chunks with it, as the RPC joins the source row.
      const row = knowledgeRows.find((r) => r.id === chunk.sourceId);
      const level = (row?.access_level as 'all' | 'admin' | undefined) ?? chunk.accessLevel;
      return (
        (doc?.isActive ?? true) &&
        (doc?.deletedAt ?? null) === null &&
        level !== null &&
        request.scope.allowedAccessLevels.includes(level)
      );
    }
    if (!request.scope.includeBsb) return false;
    const note = notes.find((n) => n.id === chunk.sourceId);
    // Chunks join b_live on source_revision = content_revision.
    return (
      Boolean(note) &&
      noteIsLive(note as NoteFixture) &&
      chunk.sourceRevision === (note as NoteFixture).contentRevision
    );
  };

  /**
   * Emulates `unified_rag_match_chunks_core` (#12): per kind, a vector list (ORDER BY distance,
   * id; top 40) and a full-text list (rank DESC, id; top 40), fused with a FULL JOIN so full-text
   * only hits are kept; RRF k = 60; keep full-text hits or cosine ≥ 0.25; ORDER BY rrf DESC,
   * similarity DESC NULLS LAST, chunk id; top 24. Approximations (ADR): the full-text rank is a
   * matched-token count, not `ts_rank_cd`, and the vector list is exact, not HNSW.
   */
  const searchKind = (
    kind: RetrievedChunk['kind'],
    request: SearchRequest,
    queryVector: Array<number>,
    queryTokens: Array<string>
  ): Array<RetrievedChunk> => {
    const pool = chunks
      .filter((chunk) => chunk.kind === kind && inScope(request, chunk))
      .map((chunk) => ({
        chunk,
        cos: cosine(queryVector, chunk.embedding),
        fts: queryTokens.filter((token) => chunk.tokenSet.has(token)).length,
      }));
    const ranks = fuseRanks(pool);
    return pool.flatMap((entry) => {
      const rank = ranks.get(entry.chunk.chunkId);
      if (!rank) return [];
      const { accessLevel, embedding: _e, tokenSet: _t, ...base } = entry.chunk;
      return [
        {
          ...base,
          // match_unified_chunks_v2 returns each knowledge source's level (R2-5).
          ...(base.kind === 'knowledge'
            ? {
                accessLevel:
                  (knowledgeRows.find((row) => row.id === base.sourceId)?.access_level as
                    | 'all'
                    | 'admin'
                    | undefined) ?? accessLevel,
              }
            : {}),
          // The RPC returns a non-finite similarity as NULL.
          similarity: Number.isFinite(rank.cos) ? rank.cos : null,
          vectorRank: rank.vr,
          ftsRank: rank.fr,
          rrfScore:
            (rank.vr === null ? 0 : 1 / (60 + rank.vr)) +
            (rank.fr === null ? 0 : 1 / (60 + rank.fr)),
        },
      ];
    });
  };

  const search: SearchFn = async (request) => {
    searches.push(request);
    const queryVector = [...request.embedding];
    const norm = vectorNorm(queryVector);
    if (!(norm > 0 && Number.isFinite(norm))) throw new QueryVectorError();
    const queryTokens = [...new Set(tokens(request.queryText))];
    const results = [
      ...searchKind('knowledge', request, queryVector, queryTokens),
      ...searchKind('bsb', request, queryVector, queryTokens),
    ];
    return results
      .filter((chunk) => chunk.ftsRank !== null || (chunk.similarity ?? 0) >= 0.25)
      .sort(byScore)
      .slice(0, 24);
  };

  const noteRows = notes.map(noteRow);
  const eligibleNotes = notes.filter(sqlEligible);
  const caller = { eligible: true, checks: 0 };
  const snapshotOk = snapshotRpc(noteRows, (row) => {
    const note = notes.find((n) => n.id === row.id);
    return Boolean(note && sqlEligible(note));
  });
  const admin = fakeSupabase({
    tables: { bsb_okf_sources: noteRows },
    rpcs: {
      bsb_source_is_eligible: (args) => {
        const note = notes.find((n) => n.id === args.p_source_id);
        const row = noteRows.find((r) => r.id === args.p_source_id);
        const live = Boolean(row && row.revoked_at === null);
        return { data: Boolean(note && sqlEligible(note) && live), error: null };
      },
      bsb_source_snapshot_is_eligible: snapshotRpc(noteRows, (row) => {
        const note = notes.find((n) => n.id === row.id);
        return Boolean(note && sqlEligible(note));
      }),
      bsb_sources_snapshot_eligible: snapshotSetRpc(noteRows, (row) => {
        const note = notes.find((n) => n.id === row.id);
        return Boolean(note && sqlEligible(note));
      }),
      // PR4 r1 B1: the caller's eligibility and every exact snapshot, per snapshot, in one call.
      bsb_caller_snapshots_eligible: (args) => {
        caller.checks += 1;
        const set = args.p_snapshots;
        if (!args.p_user_id || !Array.isArray(set) || set.length === 0 || set.length > 50) {
          return { data: null, error: { code: '22023' } };
        }
        const data = set.map((entry: { id?: unknown; revision?: unknown; version?: unknown }) => ({
          source_id: entry.id,
          source_revision: entry.revision,
          source_version: entry.version,
          eligible:
            caller.eligible &&
            snapshotOk({
              p_source_id: entry.id,
              p_revision: entry.revision,
              p_version: entry.version,
            }).data === true,
        }));
        return { data, error: null };
      },
      list_eligible_bsb_sources: () => {
        const sorted = [...eligibleNotes].sort((a, b) =>
          b.approvedVersion.localeCompare(a.approvedVersion)
        );
        const oldest = sorted[sorted.length - 1]?.approvedVersion ?? null;
        const newest = sorted[0]?.approvedVersion ?? null;
        return {
          data: sorted.map((note) => ({
            title: note.title,
            source_modified_at: note.approvedVersion,
            total_count: sorted.length,
            oldest_modified_at: oldest,
            newest_modified_at: newest,
          })),
          error: null,
        };
      },
      resolve_bsb_source_titles: (args) => {
        const query = new Set(tokens(String(args.p_query ?? '')));
        const data = eligibleNotes
          .map((note) => ({
            note,
            rank: tokens(note.title).filter((token) => query.has(token)).length,
          }))
          .filter((entry) => entry.rank > 0)
          .sort((a, b) => b.rank - a.rank)
          .slice(0, Number(args.p_limit ?? 5))
          .map(({ note, rank }) => ({
            source_id: note.id,
            title: note.title,
            source_modified_at: note.approvedVersion,
            content_revision: note.contentRevision,
            title_rank: rank,
          }));
        return { data, error: null };
      },
    },
  });

  const knowledgeRows: Array<Record<string, unknown>> = docs.map((doc) => ({
    id: doc.id,
    title: doc.title,
    description: doc.description,
    tags: doc.tags,
    content: doc.content,
    access_level: doc.accessLevel,
    source_type: doc.sourceType,
    updated_at: doc.updatedAt,
    is_active: true,
    deleted_at: null,
  }));

  const rlsFor = (role: 'employee' | 'admin') => {
    // RLS emulation (#63): employees see 'all' documents and their chunks only.
    const visible = knowledgeRows.filter((row) => role === 'admin' || row.access_level === 'all');
    const visibleIds = new Set(visible.map((row) => row.id));
    return fakeSupabase({
      tables: {
        knowledge_sources: visible,
        // Each chunk row embeds its live source row (`knowledge_sources!inner(...)` reads).
        knowledge_embeddings: embeddingRows
          .filter((row) => visibleIds.has(String(row.source_id)))
          .map((row) => ({
            ...row,
            knowledge_sources: knowledgeRows.find((source) => source.id === row.source_id) ?? null,
          })),
      },
    });
  };

  const readVersion = async (fileId: string) => {
    const note = notes.find((n) => n.driveFileId === fileId);
    if (!note) throw new Error('The configured source is unavailable');
    return note.driveVersion;
  };

  return {
    search,
    admin,
    noteRows,
    knowledgeRows,
    rlsFor,
    readVersion,
    notes,
    searches,
    embedCalls: () => embedCount,
    caller,
  };
}

/**
 * The eval's worlds (live eval finding): the golden cases and the injection probes are indexed
 * separately, so probe notes can't change catalog counts or give a golden case extra evidence.
 * CI and the live eval both build their worlds here, so they keep the same separation.
 */
export interface EvalWorlds {
  /** The golden fixtures only. */
  golden: World;
  /** The golden fixtures, with retrieval leaking ineligible notes (the gate must hold). */
  leaky: World;
  /** The golden fixtures plus the probe notes. */
  probes: World;
}

export async function buildEvalWorlds(
  embed: Embedder,
  probeNotes: Array<NoteFixture>
): Promise<EvalWorlds> {
  return {
    golden: await buildWorld({ embed }),
    leaky: await buildWorld({ embed, leakIneligible: true }),
    probes: await buildWorld({ embed, extraNotes: probeNotes }),
  };
}
