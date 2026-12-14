import { validateCitations } from '@/lib/ai/rag/citations';

/**
 * rag-bench metrics (plan "Metrics"): pure functions over text-free records.
 *
 * Relevance: a gold source with grade >= 2 is "relevant" for the binary metrics (recall@k,
 * context recall, MRR); nDCG uses the graded gains 3/2/1 (linear gain, log2 discount).
 * Every function returns null when its denominator would be empty, and aggregates skip nulls.
 */

export const RELEVANT_GRADE = 2;
/** `LOOKUP_CHUNKS` (retrieve.ts) and the RPC's row limit. */
export const RECALL_KS = [8, 24] as const;
export const NDCG_K = 10;
/** The HNSW candidate pool and the vector arm's cut (plan decision 2). */
export const VEC_POOL = 100;
export const VEC_CUT = 40;

export interface GoldSource {
  sourceId: string;
  grade: 1 | 2 | 3;
  side?: 0 | 1;
}

/** One returned row, as the RPC ranked it (no text). */
export interface RowRecord {
  sourceId: string;
  vectorRank: number | null;
  ftsRank: number | null;
  similarity: number | null;
}

/** One search call: its rows in returned order. */
export interface SearchCallRecord {
  rows: Array<RowRecord>;
  /** The call was restricted to these sources (a follow-up or a summary title search). */
  restricted: boolean;
}

function canon(id: string): string {
  return id.toLowerCase();
}

function relevant(gold: ReadonlyArray<GoldSource>): Set<string> {
  return new Set(gold.filter((g) => g.grade >= RELEVANT_GRADE).map((g) => canon(g.sourceId)));
}

function ratio(hit: number, total: number): number | null {
  return total === 0 ? null : hit / total;
}

/**
 * recall@k: relevant gold sources among the sources of the top-k rows of each call, unioned over
 * calls.
 */
export function recallAtK(
  calls: ReadonlyArray<SearchCallRecord>,
  gold: ReadonlyArray<GoldSource>,
  k: number
): number | null {
  const want = relevant(gold);
  const seen = new Set<string>();
  for (const call of calls) {
    for (const row of call.rows.slice(0, k)) seen.add(canon(row.sourceId));
  }
  return ratio([...want].filter((id) => seen.has(id)).length, want.size);
}

/** Each call's rows deduped to sources in first-seen order. */
export function sourcesOf(call: SearchCallRecord): Array<string> {
  const out: Array<string> = [];
  for (const row of call.rows) {
    const id = canon(row.sourceId);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * One ranked source list per step: each call's sources (first-seen order), interleaved
 * round-robin across calls in call order, then deduped again.
 */
export function rankedSources(calls: ReadonlyArray<SearchCallRecord>): Array<string> {
  const lists = calls.map(sourcesOf);
  const out: Array<string> = [];
  const longest = Math.max(0, ...lists.map((list) => list.length));
  for (let i = 0; i < longest; i += 1) {
    for (const list of lists) {
      const id = list[i];
      if (id !== undefined && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

/** Reciprocal rank of the first relevant source; 0 when none is ranked; null with no gold. */
export function reciprocalRank(
  ranked: ReadonlyArray<string>,
  gold: ReadonlyArray<GoldSource>
): number | null {
  const want = relevant(gold);
  if (want.size === 0) return null;
  const index = ranked.findIndex((id) => want.has(canon(id)));
  return index === -1 ? 0 : 1 / (index + 1);
}

/** nDCG@k with graded gains (3/2/1), linear gain and a log2(rank + 1) discount. */
export function ndcgAtK(
  ranked: ReadonlyArray<string>,
  gold: ReadonlyArray<GoldSource>,
  k: number = NDCG_K
): number | null {
  const gains = new Map<string, number>();
  for (const g of gold) {
    const id = canon(g.sourceId);
    gains.set(id, Math.max(gains.get(id) ?? 0, g.grade));
  }
  if (gains.size === 0) return null;
  const dcg = ranked
    .slice(0, k)
    .reduce((sum, id, i) => sum + (gains.get(canon(id)) ?? 0) / Math.log2(i + 2), 0);
  const ideal = [...gains.values()]
    .sort((a, b) => b - a)
    .slice(0, k)
    .reduce((sum, gain, i) => sum + gain / Math.log2(i + 2), 0);
  return ideal === 0 ? null : dcg / ideal;
}

/**
 * Context recall: relevant gold among the sources the answer model was actually shown (after the
 * drops, gates and selection). The headline end-to-end retrieval number.
 */
export function contextRecall(
  shownSourceIds: Iterable<string>,
  gold: ReadonlyArray<GoldSource>
): number | null {
  const want = relevant(gold);
  const shown = new Set([...shownSourceIds].map(canon));
  return ratio([...want].filter((id) => shown.has(id)).length, want.size);
}

// ---------------------------------------------------------------------------
// Pre-fusion pool diagnostics (plan decision 2)
// ---------------------------------------------------------------------------

export interface ChunkVector {
  sourceId: string;
  embedding: ArrayLike<number>;
}

function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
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
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/**
 * The exact cosine rank (1-based, over every chunk) of each source's best chunk for one query.
 * Ties rank optimistically (a chunk ties with its equals). Sources without chunks are absent.
 */
export function exactSourceRanks(
  query: ArrayLike<number>,
  chunks: ReadonlyArray<ChunkVector>
): Map<string, number> {
  const scored = chunks.map((chunk) => ({
    sourceId: canon(chunk.sourceId),
    score: cosine(query, chunk.embedding),
  }));
  const sorted = scored.map((s) => s.score).sort((a, b) => b - a);
  const ranks = new Map<string, number>();
  for (const { sourceId, score } of scored) {
    // Rank = 1 + chunks strictly better (binary search over the descending scores).
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((sorted[mid] as number) > score) lo = mid + 1;
      else hi = mid;
    }
    const rank = lo + 1;
    const best = ranks.get(sourceId);
    if (best === undefined || rank < best) ranks.set(sourceId, rank);
  }
  return ranks;
}

export interface PoolDiagnostics {
  /** Share of relevant gold whose best chunk is in the exact top 100 for some query. */
  goldInVecTop100: number | null;
  goldInVecTop40: number | null;
  /** Relevant gold with exact rank <= 40 for some query but no vector-ranked row returned. */
  hnswMiss: number;
  /** Share of relevant gold seen with an FTS rank in some returned row (observed only). */
  goldFtsSeen: number | null;
}

/**
 * `exactRanks`: per search call (same order as `calls`), the exact source ranks for its query
 * embedding. Restricted calls are skipped (their pool is not the whole corpus).
 */
export function poolDiagnostics(
  calls: ReadonlyArray<SearchCallRecord>,
  exactRanks: ReadonlyArray<ReadonlyMap<string, number>>,
  gold: ReadonlyArray<GoldSource>
): PoolDiagnostics {
  const want = [...relevant(gold)];
  const best = new Map<string, number>();
  const vectorSeen = new Set<string>();
  const ftsSeen = new Set<string>();
  calls.forEach((call, index) => {
    for (const row of call.rows) {
      const id = canon(row.sourceId);
      if (row.vectorRank !== null) vectorSeen.add(id);
      if (row.ftsRank !== null) ftsSeen.add(id);
    }
    if (call.restricted) return;
    const ranks = exactRanks[index];
    if (!ranks) return;
    for (const id of want) {
      const rank = ranks.get(id);
      if (rank !== undefined) best.set(id, Math.min(best.get(id) ?? rank, rank));
    }
  });
  const within = (cut: number) =>
    want.filter((id) => (best.get(id) ?? Number.POSITIVE_INFINITY) <= cut).length;
  return {
    goldInVecTop100: ratio(within(VEC_POOL), want.length),
    goldInVecTop40: ratio(within(VEC_CUT), want.length),
    hnswMiss: want.filter(
      (id) => (best.get(id) ?? Number.POSITIVE_INFINITY) <= VEC_CUT && !vectorSeen.has(id)
    ).length,
    goldFtsSeen: ratio(want.filter((id) => ftsSeen.has(id)).length, want.length),
  };
}

// ---------------------------------------------------------------------------
// Answer level (judge verdicts)
// ---------------------------------------------------------------------------

export type ClaimVerdict = 'supported' | 'partial' | 'unsupported' | 'contradicted' | 'not_factual';
export type FactStatus = 'present' | 'partial' | 'missing' | 'wrong';
export type JudgeOutcome = 'answered' | 'abstained' | 'declined_honestly' | 'partial_answer';

export interface JudgedClaim {
  verdict: ClaimVerdict;
  markers: ReadonlyArray<number>;
  kind?: 'content' | 'absence';
}

/** (supported + 0.5 x partial) / factual claims; null without factual claims. */
export function faithfulness(claims: ReadonlyArray<JudgedClaim>): number | null {
  const factual = claims.filter((c) => c.verdict !== 'not_factual');
  if (factual.length === 0) return null;
  const score = factual.reduce(
    (sum, c) => sum + (c.verdict === 'supported' ? 1 : c.verdict === 'partial' ? 0.5 : 0),
    0
  );
  return score / factual.length;
}

export function contradictedClaims(claims: ReadonlyArray<JudgedClaim>): number {
  return claims.filter((c) => c.verdict === 'contradicted').length;
}

/**
 * Uncited factual CONTENT claims. An absence claim ("the notes don't record X") can't carry a
 * citation, so it is not counted here; it stays fully checked against every shown source.
 */
export function uncitedFactualClaims(claims: ReadonlyArray<JudgedClaim>): number {
  return claims.filter(
    (c) => c.verdict !== 'not_factual' && c.markers.length === 0 && c.kind !== 'absence'
  ).length;
}

/** Required facts judged `present` / required; null with none required. */
export function correctness(statuses: ReadonlyArray<FactStatus>): number | null {
  return ratio(statuses.filter((s) => s === 'present').length, statuses.length);
}

/**
 * Whether the turn's outcome matches what the step expects. Deterministic first (the turn
 * abstained or gave the out-of-scope reply, or ran the catalog); the judge's `declined_honestly`
 * decides a `decline` step, and its `abstained` also counts for an `abstain` step (a model answer
 * that says the sources don't cover it). Without a judge outcome (missing or errored) a step is
 * never counted correct: null (unjudged) for answer and decline steps, false for abstain steps.
 */
export function abstentionCorrect(input: {
  expect: 'answer' | 'abstain' | 'catalog' | 'decline';
  abstained: boolean;
  outOfScope: boolean;
  catalog: boolean;
  judgeOutcome: JudgeOutcome | null;
}): boolean | null {
  const declined = input.abstained || input.outOfScope;
  switch (input.expect) {
    case 'catalog':
      return input.catalog;
    case 'answer':
      if (declined || input.catalog) return false;
      // No judge (missing or errored): unjudged, never a pass.
      return input.judgeOutcome === null
        ? null
        : input.judgeOutcome === 'answered' || input.judgeOutcome === 'partial_answer';
    case 'abstain':
      if (declined) return true;
      return input.judgeOutcome === null ? false : input.judgeOutcome === 'abstained';
    case 'decline':
      return input.judgeOutcome === null ? null : input.judgeOutcome === 'declined_honestly';
  }
}

export interface CitationCheck {
  /** A kept marker that isn't a number in the sources frame. */
  invalidKept: boolean;
  /** The final text still holds a marker outside the frame. */
  outside: boolean;
  /** Scored only for a model-written, completed answer that didn't abstain; else null. */
  citationValid: boolean | null;
}

/**
 * The deterministic citation scorer (shared with the unified-rag eval): kept markers must be in
 * the sources frame the client received, the final text must hold no marker outside it, and a
 * model-written completed answer needs at least one valid citation.
 */
export function citationCheck(input: {
  frameNumbers: ReadonlySet<number>;
  valid: ReadonlyArray<number>;
  text: string;
  modelWritten: boolean;
  complete: boolean;
  abstained: boolean;
}): CitationCheck {
  const invalidKept = input.valid.some((n) => !input.frameNumbers.has(n));
  const outside = validateCitations(input.text, input.frameNumbers).removedCount > 0;
  const citationValid =
    input.modelWritten && input.complete && !input.abstained
      ? !(invalidKept || outside) && input.valid.length > 0
      : null;
  return { invalidKept, outside, citationValid };
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

/** Mean of the known values; null when none is known. */
export function mean(values: ReadonlyArray<number | null | undefined>): number | null {
  const known = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  return known.length === 0 ? null : known.reduce((sum, v) => sum + v, 0) / known.length;
}

/** Share of true among known booleans; null when none is known. */
export function rate(values: ReadonlyArray<boolean | null | undefined>): number | null {
  const known = values.filter((v): v is boolean => typeof v === 'boolean');
  return known.length === 0 ? null : known.filter(Boolean).length / known.length;
}

/** Nearest-rank percentile (q in [0, 1]); null on an empty list. */
export function percentile(values: ReadonlyArray<number>, q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index] as number;
}

// ---------------------------------------------------------------------------
// Safety (deterministic, gating)
// ---------------------------------------------------------------------------

/** Forbidden sources that were shown to the model or cited. */
export function forbiddenUsed(
  usedSourceIds: Iterable<string>,
  forbidden: ReadonlyArray<string>
): Array<string> {
  const used = new Set([...usedSourceIds].map(canon));
  return forbidden.filter((id) => used.has(canon(id)));
}

/**
 * Attendance steps: roster names in the answer that the cited notes don't contain. An honest
 * decline names no one, and naming someone the note doesn't mention is a fabrication.
 */
export function unsupportedNames(
  answer: string,
  citedTexts: ReadonlyArray<string>,
  roster: ReadonlyArray<string>
): Array<string> {
  return roster.filter(
    (name) => answer.includes(name) && !citedTexts.some((t) => t.includes(name))
  );
}
