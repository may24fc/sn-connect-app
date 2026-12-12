import 'server-only';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { keptText, stripBoilerplate } from './boilerplate';
import { type BsbLiveDeps, type LiveNote, gateBsbNotes } from './bsb-live';
import { guardedModelCall } from './model-gate';
import {
  type ChatMessages,
  buildAnswerMessages,
  buildMapMessages,
  buildReduceMessages,
} from './prompt';
import type { RetrievalScope } from './scope';
import type { ContextSource, RagSourceKind, RetrievedChunk } from './types';

/**
 * D7: summarize one named document or note.
 *
 * 1. Resolve the title server-side (`resolve_bsb_source_titles` for notes, the RLS client for
 *    documents). A clear winner is summarized; otherwise the user gets up to 5 titles to pick from.
 * 2. Load the full text. A note's text is read only after the full use-time gate passes.
 * 3. Up to 60k characters: one streamed pass. Longer: a map pass over 12k sections (at most 12,
 *    4 at a time, 15 s each) and a streamed reduce that starts by about 35 s with whatever
 *    finished, naming what wasn't covered. Text past 144k characters is never covered.
 */

export const SINGLE_PASS_MAX = 60_000;
export const SECTION_CHARS = 12_000;
export const MAX_SECTIONS = 12;
export const MAP_CONCURRENCY = 4;
export const MAP_SECTION_TIMEOUT_MS = 15_000;
export const MAP_DEADLINE_MS = 35_000;

const RESOLVE_MIN_SCORE = 0.6;
const RESOLVE_MARGIN = 0.2;
const SUGGEST_MIN_SCORE = 0.3;
const MAX_OPTIONS = 5;
const KNOWLEDGE_TITLE_SCAN = 500;

export interface TitleCandidate {
  kind: RagSourceKind;
  sourceId: string;
  title: string;
  score: number;
  /** BSB options that passed the live check: the snapshot whose title is shown (B1, S5). */
  ref?: { sourceId: string; version: string; revision: number };
  /** Knowledge: the access level the title was read at (R2-5). */
  accessLevel?: string | null;
}

/** A title lookup failed (as opposed to finding nothing): the turn reports an error. */
export class SummaryLookupError extends Error {
  /** The database error code, when there is one (safe to log). */
  readonly code: string | undefined;
  constructor(code?: unknown) {
    super('Summary target lookup failed');
    this.name = 'SummaryLookupError';
    this.code = typeof code === 'string' ? code : undefined;
  }
}

export type TargetResolution =
  | { type: 'resolved'; target: TitleCandidate }
  | { type: 'ambiguous'; options: Array<TitleCandidate> }
  | { type: 'not_found' };

const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'of',
  'and',
  'for',
  'to',
  'in',
  'on',
  'with',
  'note',
  'notes',
  'meeting',
  'document',
  'doc',
  'file',
  'about',
  'from',
  'my',
  'our',
]);

function words(text: string): Array<string> {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 2 && !STOP_WORDS.has(word));
}

/** Share of the query's words found in the title, with a bonus for an exact match. */
export function titleScore(query: string, title: string): number {
  const q = new Set(words(query));
  if (q.size === 0) return 0;
  const t = new Set(words(title));
  let hits = 0;
  for (const word of q) if (t.has(word)) hits += 1;
  const exact = words(query).join(' ') === words(title).join(' ');
  return hits / q.size + (exact ? 0.5 : 0);
}

/** Picks a clear winner, or offers options, from scored candidates. Pure, for tests. */
export function decideTarget(candidates: ReadonlyArray<TitleCandidate>): TargetResolution {
  const ranked = [...candidates]
    .filter((candidate) => candidate.score >= SUGGEST_MIN_SCORE)
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  const [top, second] = ranked;
  if (!top) return { type: 'not_found' };
  if (top.score >= RESOLVE_MIN_SCORE && (!second || top.score - second.score >= RESOLVE_MARGIN)) {
    return { type: 'resolved', target: top };
  }
  return { type: 'ambiguous', options: ranked.slice(0, MAX_OPTIONS) };
}

const bsbTitleRowSchema = z.object({ source_id: z.string().uuid(), title: z.string() });
const knowledgeTitleRowSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  access_level: z.string().nullable().optional(),
});

export interface SummarizeDeps {
  supabase: SupabaseClient;
  admin: SupabaseClient;
  scope: RetrievalScope;
  /**
   * D7: hybrid hits for the requested title, already limited to the caller's scope and the D5
   * evidence threshold. Grouped by source, they add candidates the title lookups miss.
   */
  hybrid?: (query: string) => Promise<ReadonlyArray<RetrievedChunk>>;
  /**
   * S5: the live gate for meeting-note options. A note title is shown in a disambiguation list
   * only after its note passes; the returned snapshot is recorded as a ref (B1).
   */
  liveCheck?: (sourceIds: ReadonlyArray<string>) => Promise<ReadonlyMap<string, LiveNote>>;
}

/** Hybrid groups that can be offered (top 3) but never resolve on content alone. */
const HYBRID_GROUPS = 3;

/**
 * Knowledge titles through the caller's RLS client, with the retrieval RPC's lifecycle filters
 * (active, not soft-deleted) applied here as well rather than relying on RLS.
 */
async function knowledgeTitleCandidates(
  deps: SummarizeDeps,
  title: string
): Promise<Array<TitleCandidate>> {
  const docs = await deps.supabase
    .from('knowledge_sources')
    .select('id, title, access_level')
    .in('access_level', [...deps.scope.allowedAccessLevels])
    .eq('is_active', true)
    .is('deleted_at', null)
    .order('updated_at', { ascending: false })
    .limit(KNOWLEDGE_TITLE_SCAN);
  if (docs.error) throw new SummaryLookupError(docs.error.code);
  return (docs.data ?? [])
    .map((row) => knowledgeTitleRowSchema.safeParse(row))
    .flatMap((parsed) =>
      parsed.success
        ? [
            {
              kind: 'knowledge' as const,
              sourceId: parsed.data.id.toLowerCase(),
              title: parsed.data.title,
              score: titleScore(title, parsed.data.title),
              accessLevel: parsed.data.access_level ?? null,
            },
          ]
        : []
    );
}

async function noteTitleCandidates(
  deps: SummarizeDeps,
  title: string
): Promise<Array<TitleCandidate>> {
  if (!deps.scope.includeBsb) return [];
  const notes = await deps.admin.rpc('resolve_bsb_source_titles', {
    p_query: title.slice(0, 200),
    p_limit: 5,
  });
  if (notes.error || !Array.isArray(notes.data)) throw new SummaryLookupError(notes.error?.code);
  return notes.data
    .map((row) => bsbTitleRowSchema.safeParse(row))
    .flatMap((parsed) =>
      parsed.success
        ? [
            {
              kind: 'bsb' as const,
              sourceId: parsed.data.source_id.toLowerCase(),
              title: parsed.data.title,
              score: titleScore(title, parsed.data.title),
            },
          ]
        : []
    );
}

/** D7: hybrid hits grouped by source; content matches can be suggested, not resolved. */
async function hybridCandidates(
  deps: SummarizeDeps,
  title: string
): Promise<Array<TitleCandidate>> {
  if (!deps.hybrid) return [];
  const hits = [...(await deps.hybrid(title))].sort((a, b) => b.rrfScore - a.rrfScore);
  const groups = new Map<string, RetrievedChunk>();
  for (const hit of hits) if (!groups.has(hit.sourceId)) groups.set(hit.sourceId, hit);
  return [...groups.values()].slice(0, HYBRID_GROUPS).map((hit) => ({
    kind: hit.kind,
    sourceId: hit.sourceId.toLowerCase(),
    title: hit.sourceTitle,
    score: Math.max(titleScore(title, hit.sourceTitle), SUGGEST_MIN_SCORE),
    ...(hit.kind === 'knowledge' ? { accessLevel: hit.accessLevel ?? null } : {}),
  }));
}

/** One candidate per source, keeping the best score. */
function mergeCandidates(candidates: ReadonlyArray<TitleCandidate>): Array<TitleCandidate> {
  const best = new Map<string, TitleCandidate>();
  for (const candidate of candidates) {
    const seen = best.get(candidate.sourceId);
    if (!seen || candidate.score > seen.score) best.set(candidate.sourceId, candidate);
  }
  return [...best.values()];
}

/**
 * S5: before a disambiguation list names a meeting note, the note passes the live gate (as the
 * text of a resolved note does). Notes that fail are dropped and the choice is re-decided.
 */
async function liveCheckOptions(
  deps: SummarizeDeps,
  candidates: Array<TitleCandidate>,
  options: ReadonlyArray<TitleCandidate>
): Promise<TargetResolution> {
  const noteIds = options.filter((o) => o.kind === 'bsb').map((o) => o.sourceId);
  if (noteIds.length === 0) return { type: 'ambiguous', options: [...options] };
  const live = deps.liveCheck ? await deps.liveCheck(noteIds) : new Map<string, LiveNote>();
  const kept = candidates.flatMap((candidate) => {
    if (candidate.kind !== 'bsb') return [candidate];
    const note = live.get(candidate.sourceId);
    if (!(note && noteIds.includes(candidate.sourceId))) return [];
    // S5 (round 2): the title shown comes from the snapshot that passed the gate, the same
    // snapshot as the ref, never from the earlier candidate row (which may be an old title).
    return [
      {
        ...candidate,
        title: note.title,
        ref: { sourceId: note.sourceId, version: note.version, revision: note.revision },
      },
    ];
  });
  return decideTarget(kept);
}

export async function resolveSummaryTarget(
  deps: SummarizeDeps,
  title: string
): Promise<TargetResolution> {
  const [notes, docs, hybrid] = await Promise.all([
    noteTitleCandidates(deps, title),
    knowledgeTitleCandidates(deps, title),
    hybridCandidates(deps, title),
  ]);
  const candidates = mergeCandidates([...notes, ...docs, ...hybrid]);
  const decision = decideTarget(candidates);
  if (decision.type !== 'ambiguous') return decision;
  return liveCheckOptions(deps, candidates, decision.options);
}

// ---------------------------------------------------------------------------
// Full text
// ---------------------------------------------------------------------------

export interface SummaryText {
  source: ContextSource;
  /** Meeting notes: the Google Doc, rechecked at each later handoff (B2). */
  driveFileId?: string;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const embeddingRowSchema = z.object({
  chunk_text: z.string(),
  chunk_index: z.number().int(),
  metadata: z.record(z.unknown()).nullable(),
});

function offset(metadata: Record<string, unknown> | null, key: string): number | null {
  const value = metadata?.[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Uploads have no `content` (research R1): stitch their chunks back together by index. When
 * offsets are present the overlap between neighbours is dropped; otherwise chunks are joined
 * by a blank line.
 */
export function stitchChunks(
  rows: ReadonlyArray<{
    chunkText: string;
    chunkIndex: number;
    metadata: Record<string, unknown> | null;
  }>
): string {
  const ordered = [...rows].sort((a, b) => a.chunkIndex - b.chunkIndex);
  let text = '';
  let end: number | null = null;
  for (const row of ordered) {
    const start = offset(row.metadata, 'startOffset');
    const stop = offset(row.metadata, 'endOffset');
    const exact = start !== null && stop !== null && stop - start === row.chunkText.length;
    if (exact && end !== null && start !== null && start <= end) {
      text += row.chunkText.slice(Math.min(end - start, row.chunkText.length));
    } else {
      text += text.length > 0 ? `\n\n${row.chunkText}` : row.chunkText;
    }
    end = exact ? stop : null;
  }
  return text;
}

/**
 * A summary target named by stored turn state (a picked option): its kind and id, and for a
 * meeting note the exact snapshot the list showed (`ref`), which `loadBsbText` then requires. The
 * title is a placeholder; the loaders take the title from the row or note they read.
 */
export function targetFromRef(ref: {
  kind: RagSourceKind;
  sourceId: string;
  snapshot?: { version: string; revision: number };
}): TitleCandidate {
  const sourceId = ref.sourceId.toLowerCase();
  return {
    kind: ref.kind,
    sourceId,
    title: 'Untitled',
    score: 1,
    ...(ref.kind === 'bsb' && ref.snapshot
      ? { ref: { sourceId, version: ref.snapshot.version, revision: ref.snapshot.revision } }
      : {}),
  };
}

/**
 * A document's full text through the caller's RLS client; null when it can't be read. C4: the
 * id may come from stored turn state rather than this turn's search, so the scope's access
 * levels are applied here too, not left to RLS.
 */
export async function loadKnowledgeText(
  supabase: SupabaseClient,
  target: TitleCandidate,
  allowedAccessLevels: ReadonlyArray<string>
): Promise<SummaryText | null> {
  const { data, error } = await supabase
    .from('knowledge_sources')
    .select('id, title, content, updated_at, access_level')
    .eq('id', target.sourceId)
    .in('access_level', [...allowedAccessLevels])
    .eq('is_active', true)
    .is('deleted_at', null)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as {
    title?: unknown;
    content?: unknown;
    updated_at?: unknown;
    access_level?: unknown;
  };
  let text = typeof row.content === 'string' ? row.content.trim() : '';
  if (!text) {
    const chunks = await supabase
      .from('knowledge_embeddings')
      .select('chunk_text, chunk_index, metadata')
      .eq('source_id', target.sourceId)
      .order('chunk_index', { ascending: true })
      .limit(2_000);
    if (chunks.error) return null;
    const rows = (chunks.data ?? [])
      .map((chunk) => embeddingRowSchema.safeParse(chunk))
      .flatMap((parsed) =>
        parsed.success
          ? [
              {
                chunkText: parsed.data.chunk_text,
                chunkIndex: parsed.data.chunk_index,
                metadata: parsed.data.metadata,
              },
            ]
          : []
      );
    text = stitchChunks(rows).trim();
  }
  if (!text) return null;
  const updated = typeof row.updated_at === 'string' ? row.updated_at : '';
  return {
    source: {
      n: 1,
      kind: 'knowledge',
      sourceId: target.sourceId,
      title: typeof row.title === 'string' ? row.title : target.title,
      date: updated || null,
      version: updated,
      revision: null,
      chunkIndex: 0,
      text,
      startOffset: null,
      endOffset: null,
      sha256: null,
      // R2-5: the level of the row whose text is in the prompt, read in the same statement.
      accessLevel: typeof row.access_level === 'string' ? row.access_level : null,
    },
  };
}

/**
 * A note's text, read only after the full gate (DB recheck, `isPublishable`, live Drive) passes,
 * with the recorder header removed. The citation covers the kept range of `okf.sourceText`. A
 * target with a recorded snapshot (`ref`, a picked option) passes only at exactly that version
 * and revision: a note edited and re-approved since is `stale_chunk`.
 */
export async function loadBsbText(
  gate: BsbLiveDeps,
  target: TitleCandidate
): Promise<SummaryText | null> {
  const expected = target.ref
    ? { sourceId: target.sourceId, version: target.ref.version, revision: target.ref.revision }
    : { sourceId: target.sourceId };
  const { live } = await gateBsbNotes(gate, [expected]);
  const note = live.get(target.sourceId);
  if (!note) return null;
  const full = note.okf.sourceText;
  const ranges = stripBoilerplate(full);
  const first = ranges[0];
  const last = ranges[ranges.length - 1];
  if (!first || !last) return null;
  const text = keptText(full, ranges);
  return {
    driveFileId: note.driveFileId,
    source: {
      n: 1,
      kind: 'bsb',
      sourceId: note.sourceId,
      title: note.title,
      date: note.version,
      version: note.version,
      revision: note.revision,
      driveFileId: note.driveFileId,
      chunkIndex: 0,
      text,
      startOffset: first.start,
      endOffset: last.end,
      sha256: sha256(full.slice(first.start, last.end)),
    },
  };
}

// ---------------------------------------------------------------------------
// Sections and map-reduce
// ---------------------------------------------------------------------------

export interface Section {
  part: number;
  start: number;
  end: number;
}

export interface SectionPlan {
  sections: Array<Section>;
  /** Characters past the 144k cap, never summarized. */
  uncoveredFrom: number | null;
}

/** Splits text into ≤ 12k-character sections at paragraph (or line) boundaries. */
export function planSections(text: string): SectionPlan {
  const sections: Array<Section> = [];
  let start = 0;
  while (start < text.length && sections.length < MAX_SECTIONS) {
    let end = Math.min(start + SECTION_CHARS, text.length);
    if (end < text.length) {
      const floor = start + Math.floor(SECTION_CHARS * 0.6);
      const paragraph = text.lastIndexOf('\n\n', end);
      const line = text.lastIndexOf('\n', end);
      if (paragraph >= floor) end = paragraph + 2;
      else if (line >= floor) end = line + 1;
    }
    sections.push({ part: sections.length + 1, start, end });
    start = end;
  }
  return { sections, uncoveredFrom: start < text.length ? start : null };
}

export type TextCall = (
  messages: ChatMessages,
  options: { signal: AbortSignal }
) => Promise<string>;

export interface MapReduceOptions {
  title: string;
  text: string;
  mapCall: TextCall;
  signal?: AbortSignal;
  deadlineMs?: number;
  sectionTimeoutMs?: number;
  concurrency?: number;
  /**
   * B2: the final gate for each section's model call, run inside the call (`guardedModelCall`),
   * so nothing awaits between its verdict and the request. Returning false (or throwing) stops
   * the pass and marks the result `withdrawn`: the source is no longer eligible, so no more of it
   * is sent.
   * B3: it gets the pass signal (the turn's abort or the 35 s deadline) and is raced against it,
   * so a slow check can't outlive the pass; a check cut off that way is not a withdrawal.
   */
  beforeSection?: (signal: AbortSignal) => Promise<boolean>;
}

export interface MapReduceResult {
  summaries: Array<{ part: number; summary: string }>;
  of: number;
  notCovered: Array<string>;
  /** Sections that failed or ran out of time (counts only, for spans). */
  missed: number;
  deadlineHit: boolean;
  /** `beforeSection` reported the source no longer eligible. */
  withdrawn: boolean;
}

function describeRange(start: number, end: number): string {
  return `characters ${(start + 1).toLocaleString('en-AU')}–${end.toLocaleString('en-AU')}`;
}

/**
 * Runs the map pass with bounded concurrency. Each section gets its own abort signal that fires
 * at its 15 s timeout, at the overall deadline, or when the turn is aborted. Whatever finished by
 * the deadline goes to the reduce.
 */
export async function runMapPass(options: MapReduceOptions): Promise<MapReduceResult> {
  const plan = planSections(options.text);
  const deadline = new AbortController();
  const deadlineMs = options.deadlineMs ?? MAP_DEADLINE_MS;
  const sectionMs = options.sectionTimeoutMs ?? MAP_SECTION_TIMEOUT_MS;
  const deadlineTimer = setTimeout(() => deadline.abort(), deadlineMs);
  const onParentAbort = () => deadline.abort();
  // A listener added to an already-aborted signal never fires.
  if (options.signal?.aborted) deadline.abort();
  else options.signal?.addEventListener('abort', onParentAbort, { once: true });

  const done = new Map<number, string>();
  const queue = [...plan.sections];
  let withdrawn = false;

  const passEnded = new Promise<false>((resolve) => {
    if (deadline.signal.aborted) resolve(false);
    deadline.signal.addEventListener('abort', () => resolve(false), { once: true });
  });

  async function stillEligible(): Promise<boolean> {
    if (!options.beforeSection) return true;
    if (deadline.signal.aborted) return false;
    const ok = await Promise.race([
      options.beforeSection(deadline.signal).catch(() => false),
      passEnded,
    ]);
    // Cut off by the deadline or the turn's abort: stop, but it isn't a withdrawal.
    if (deadline.signal.aborted) return false;
    if (!ok) {
      withdrawn = true;
      deadline.abort();
    }
    return ok;
  }

  /**
   * One section's model call, bounded by its own timeout and the pass deadline. B2: the
   * eligibility check is the call's own gate, so the section text leaves only on a fresh verdict.
   */
  async function mapSection(section: Section): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), sectionMs);
    const relay = () => controller.abort();
    deadline.signal.addEventListener('abort', relay, { once: true });
    try {
      const messages = buildMapMessages({
        title: options.title,
        part: section.part,
        of: plan.sections.length,
        text: options.text.slice(section.start, section.end),
      });
      const started = await guardedModelCall(
        async () => (await stillEligible()) && !controller.signal.aborted,
        () => options.mapCall(messages, { signal: controller.signal })
      );
      if (!started.ok) return;
      const aborted = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(new Error('aborted'));
        controller.signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
      const summary = await Promise.race([started.value, aborted]);
      if (summary.trim()) done.set(section.part, summary.trim());
    } catch {
      // Missed sections are reported as not covered.
    } finally {
      clearTimeout(timer);
      deadline.signal.removeEventListener('abort', relay);
    }
  }

  async function worker(): Promise<void> {
    for (;;) {
      if (deadline.signal.aborted || queue.length === 0) return;
      const section = queue.shift();
      if (!section) return;
      await mapSection(section);
    }
  }

  try {
    await Promise.all(
      Array.from(
        { length: Math.min(options.concurrency ?? MAP_CONCURRENCY, plan.sections.length) },
        worker
      )
    );
  } finally {
    clearTimeout(deadlineTimer);
    options.signal?.removeEventListener('abort', onParentAbort);
  }

  const notCovered = plan.sections
    .filter((section) => !done.has(section.part))
    .map(
      (section) =>
        `part ${section.part} of ${plan.sections.length} (${describeRange(section.start, section.end)})`
    );
  if (plan.uncoveredFrom !== null) {
    notCovered.push(
      `everything after the first ${plan.uncoveredFrom.toLocaleString('en-AU')} characters`
    );
  }
  return {
    summaries: [...done.entries()]
      .sort(([a], [b]) => a - b)
      .map(([part, summary]) => ({ part, summary })),
    of: plan.sections.length,
    notCovered,
    missed: plan.sections.length - done.size,
    deadlineHit: deadline.signal.aborted && !options.signal?.aborted && !withdrawn,
    withdrawn,
  };
}

export const SUMMARY_INSTRUCTION =
  'Summarize source [1] for the request below: the purpose, the key points, any decisions and action items with owners and dates. Cite [1].';

/** True when the text needs the map pass. */
export function needsMapReduce(text: string): boolean {
  return text.length > SINGLE_PASS_MAX;
}

/** Messages for the single streamed pass (≤ 60k characters). */
export function buildSinglePassMessages(question: string, source: ContextSource): ChatMessages {
  return buildAnswerMessages({ question, sources: [source], instruction: SUMMARY_INSTRUCTION });
}

/** Messages for the streamed reduce over the map outputs. */
export function buildReducePassMessages(
  question: string,
  title: string,
  result: MapReduceResult
): ChatMessages {
  return buildReduceMessages({
    question,
    title,
    sections: result.summaries,
    of: result.of,
    notCovered: result.notCovered,
  });
}

/**
 * #6: the coverage note the server writes above a partial summary (the reduce prompt also asks
 * the model to say so, but the user must not depend on the model for it). Null when every
 * section was summarized. Built from counts and character ranges only.
 */
export function coverageNote(result: MapReduceResult): string | null {
  if (result.notCovered.length === 0) return null;
  const read = result.summaries.length;
  return `_Partial summary: ${read} of ${result.of} sections were read. Not covered: ${result.notCovered.join('; ')}._`;
}

/** #6: no section could be summarized, so there is nothing to reduce. */
export const MAP_FAILED_REPLY =
  'I couldn’t read enough of that document to summarize it right now. Please try again in a moment.';

/** The disambiguation answer: up to 5 titles, escaped. */
export function renderTargetOptions(
  options: ReadonlyArray<TitleCandidate>,
  escapeText: (text: string) => string
): string {
  return [
    'I found more than one possible match. Which one should I summarize?',
    options
      .map(
        (option, index) =>
          `${index + 1}. ${escapeText(option.title)} (${option.kind === 'bsb' ? 'Meeting note' : 'Document'})`
      )
      .join('\n'),
  ].join('\n\n');
}
