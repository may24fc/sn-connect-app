import 'server-only';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { keptText, stripBoilerplate } from './boilerplate';
import { type BsbLiveDeps, gateBsbNotes } from './bsb-live';
import {
  type ChatMessages,
  buildAnswerMessages,
  buildMapMessages,
  buildReduceMessages,
} from './prompt';
import type { RetrievalScope } from './scope';
import type { ContextSource, RagSourceKind } from './types';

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
const knowledgeTitleRowSchema = z.object({ id: z.string().uuid(), title: z.string() });

export interface SummarizeDeps {
  supabase: SupabaseClient;
  admin: SupabaseClient;
  scope: RetrievalScope;
}

export async function resolveSummaryTarget(
  deps: SummarizeDeps,
  title: string
): Promise<TargetResolution> {
  const [notes, docs] = await Promise.all([
    deps.scope.includeBsb
      ? deps.admin.rpc('resolve_bsb_source_titles', { p_query: title.slice(0, 200), p_limit: 5 })
      : null,
    deps.supabase
      .from('knowledge_sources')
      .select('id, title')
      .in('access_level', [...deps.scope.allowedAccessLevels])
      .order('updated_at', { ascending: false })
      .limit(KNOWLEDGE_TITLE_SCAN),
  ]);

  const candidates: Array<TitleCandidate> = [];
  if (notes && !notes.error && Array.isArray(notes.data)) {
    for (const row of notes.data) {
      const parsed = bsbTitleRowSchema.safeParse(row);
      if (parsed.success) {
        candidates.push({
          kind: 'bsb',
          sourceId: parsed.data.source_id.toLowerCase(),
          title: parsed.data.title,
          score: titleScore(title, parsed.data.title),
        });
      }
    }
  }
  if (!docs.error) {
    for (const row of docs.data ?? []) {
      const parsed = knowledgeTitleRowSchema.safeParse(row);
      if (parsed.success) {
        candidates.push({
          kind: 'knowledge',
          sourceId: parsed.data.id.toLowerCase(),
          title: parsed.data.title,
          score: titleScore(title, parsed.data.title),
        });
      }
    }
  }
  return decideTarget(candidates);
}

// ---------------------------------------------------------------------------
// Full text
// ---------------------------------------------------------------------------

export interface SummaryText {
  source: ContextSource;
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

/** A document's full text through the caller's RLS client; null when it can't be read. */
export async function loadKnowledgeText(
  supabase: SupabaseClient,
  target: TitleCandidate
): Promise<SummaryText | null> {
  const { data, error } = await supabase
    .from('knowledge_sources')
    .select('id, title, content, updated_at')
    .eq('id', target.sourceId)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as { title?: unknown; content?: unknown; updated_at?: unknown };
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
    },
  };
}

/**
 * A note's text, read only after the full gate (DB recheck, `isPublishable`, live Drive) passes,
 * with the recorder header removed. The citation covers the kept range of `okf.sourceText`.
 */
export async function loadBsbText(
  gate: BsbLiveDeps,
  target: TitleCandidate
): Promise<SummaryText | null> {
  const { live } = await gateBsbNotes(gate, [{ sourceId: target.sourceId }]);
  const note = live.get(target.sourceId);
  if (!note) return null;
  const full = note.okf.sourceText;
  const ranges = stripBoilerplate(full);
  const first = ranges[0];
  const last = ranges[ranges.length - 1];
  if (!first || !last) return null;
  const text = keptText(full, ranges);
  return {
    source: {
      n: 1,
      kind: 'bsb',
      sourceId: note.sourceId,
      title: note.title,
      date: note.version,
      version: note.version,
      revision: note.revision,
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
   * B2: runs before each section's model call. Returning false (or throwing) stops the pass and
   * marks the result `withdrawn`: the source is no longer eligible, so no more of it is sent.
   */
  beforeSection?: () => Promise<boolean>;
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

  async function stillEligible(): Promise<boolean> {
    if (!options.beforeSection) return true;
    const ok = await options.beforeSection().catch(() => false);
    if (!ok) {
      withdrawn = true;
      deadline.abort();
    }
    return ok;
  }

  /** One section's model call, bounded by its own timeout and the pass deadline. */
  async function mapSection(section: Section): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), sectionMs);
    const relay = () => controller.abort();
    deadline.signal.addEventListener('abort', relay, { once: true });
    try {
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
      const summary = await Promise.race([
        options.mapCall(
          buildMapMessages({
            title: options.title,
            part: section.part,
            of: plan.sections.length,
            text: options.text.slice(section.start, section.end),
          }),
          { signal: controller.signal }
        ),
        aborted,
      ]);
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
      if (!(await stillEligible()) || deadline.signal.aborted) return;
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
