import 'server-only';
import { logSafeError } from '@/lib/observability/safe-error';
import { generateEmbedding } from '@hr-portal/ai';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  type BsbLiveDeps,
  type GateFailure,
  type SnapshotRef,
  gateBsbNotes,
  recheckBsbSnapshot,
  recheckBsbSnapshotSet,
} from './bsb-live';
import {
  catalogBsbRefs,
  escapeInlineMarkdown,
  groupHitsBySource,
  loadCatalog,
  renderCatalog,
  renderTopicCatalog,
  topicBsbRefs,
} from './catalog';
import {
  CHITCHAT_REPLY,
  type GenerateOutcome,
  OUT_OF_SCOPE_REPLY,
  type StreamFn,
  WITHHELD_REPLY,
  abstentionAnswer,
  fixedAnswer,
  generateAnswer,
  splitText,
} from './generate';
import { type IntentModelCall, type IntentResult, classifyIntent } from './intent';
import type { ModelGate } from './model-gate';
import { PII_REFUSAL, detectsPIIRequest } from './pii';
import { type ChatMessages, buildAnswerMessages } from './prompt';
import {
  type SearchFn,
  bsbExpectations,
  dropWeakNoteChunks,
  keepLiveChunks,
  locatorFor,
  meetsEvidenceThreshold,
  selectCompareChunks,
  selectLookupChunks,
  shouldAbstain,
  toContextSources,
} from './retrieve';
import type { RetrievalScope } from './scope';
import { type StreamEvent, type StreamSource, streamErrorEvent } from './stream-events';
import {
  MAP_FAILED_REPLY,
  type SummarizeDeps,
  type SummaryText,
  type TextCall,
  type TitleCandidate,
  buildReducePassMessages,
  buildSinglePassMessages,
  coverageNote,
  loadBsbText,
  loadKnowledgeText,
  needsMapReduce,
  renderTargetOptions,
  resolveSummaryTarget,
  runMapPass,
} from './summarize';
import {
  type CitationRecord,
  type ContextSource,
  type KnowledgeAccess,
  type RetrievedChunk,
  knowledgeLevelOf,
  maxKnowledgeAccess,
} from './types';

/**
 * One assistant turn, from question to validated answer, as a stream of v2 events. The route
 * (PR4) adds the gates, `meta`/`done`, persistence, audit and rate limits around it; the eval
 * drives this same function with mocked models and an in-memory index.
 *
 * Performance turns are not handled here: they run alone through the Insights library (D10), so
 * this returns `delegated` and the route takes over.
 */

export type EmbedFn = (text: string, signal?: AbortSignal) => Promise<Array<number>>;

/** Embeds with the turn's signal: cancels the request and any retry wait (B3). */
export const openAiEmbed: EmbedFn = async (text, signal) =>
  (await generateEmbedding(text, signal ? { signal } : undefined)).embedding;

class TurnAborted extends Error {
  constructor() {
    super('aborted');
    this.name = 'TurnAborted';
  }
}

/** B3: checked before each phase, delegation and any BSB quota charge. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new TurnAborted();
}

/** Gate dependencies for this turn, carrying its signal. */
function gateDeps(deps: TurnDeps, input: TurnInput): BsbLiveDeps {
  return { ...deps.gate, admin: deps.admin, signal: input.signal };
}

export interface TurnDeps {
  /** The caller's RLS client (knowledge reads, catalog). */
  supabase: SupabaseClient;
  /** Service role, for the BSB RPCs and the gate. */
  admin: SupabaseClient;
  scope: RetrievalScope;
  embed: EmbedFn;
  search: SearchFn;
  /** Fast-tier intent call; null uses rules only. */
  intentCall: IntentModelCall | null;
  mapCall: TextCall;
  stream?: StreamFn;
  /** Drive version reader and clock for the BSB gate (tests and the eval inject these). */
  gate?: Omit<BsbLiveDeps, 'admin'>;
  /**
   * Spends the BSB chat limit (D17). Called only when meeting-note text is about to enter the
   * prompt; false (exhausted or failed) drops the notes for this turn.
   */
  consumeBsbLimit: () => Promise<boolean>;
}

export interface TurnInput {
  question: string;
  /** Earlier questions in the thread, oldest first (never answers). */
  history: Array<string>;
  scopeHint?: 'performance' | null;
  /** Source ids cited in the previous turn; tried first for follow-ups. */
  carrySourceIds?: Array<string>;
  signal?: AbortSignal;
}

export interface TurnOutcome {
  intent: IntentResult['intent'];
  intentSource: IntentResult['source'];
  status: GenerateOutcome['status'] | 'delegated';
  /** Final answer text (invalid markers removed). Empty when delegated or on error. */
  text: string;
  sources: Array<ContextSource>;
  citations: Array<CitationRecord>;
  valid: Array<number>;
  removed: Array<number>;
  removedCount: number;
  markerCount: number;
  abstained: boolean;
  refused: 'pii' | null;
  /** Every note shown to the model, at its version and revision (for persistence, D15). */
  bsbRefs: Array<{ sourceId: string; version: string; revision: number }>;
  /**
   * R2-5: the highest knowledge access level among everything the answer drew on (sources in
   * the prompt, titles an abstention, catalog or option list names), as each was read. Unknown
   * counts as `admin`. Persisted and compared with the reader's level on reload (B4).
   */
  knowledgeAccess: KnowledgeAccess;
  /** Counts and enum labels only, safe for spans. */
  metrics: {
    candidates: number;
    selected: number;
    bsbDropped: Partial<Record<GateFailure, number>>;
    bsbLimitDenied: boolean;
    /** #7: carried sources failed the live checks and the search was broadened once. */
    broadened: boolean;
    /**
     * The model said `out_of_scope`, but the search found evidence, so the question was answered
     * as a lookup (the model's scope verdict never ends a turn on its own).
     */
    scopeOverridden: boolean;
    mapMissed: number;
    deadlineHit: boolean;
  };
  usage: { inputTokens: number; outputTokens: number };
  model: string | null;
}

function emptyOutcome(intent: IntentResult): TurnOutcome {
  return {
    intent: intent.intent,
    intentSource: intent.source,
    status: 'complete',
    text: '',
    sources: [],
    citations: [],
    valid: [],
    removed: [],
    removedCount: 0,
    markerCount: 0,
    abstained: false,
    refused: null,
    bsbRefs: [],
    knowledgeAccess: 'all',
    metrics: {
      candidates: 0,
      selected: 0,
      bsbDropped: {},
      bsbLimitDenied: false,
      broadened: false,
      scopeOverridden: false,
      mapMissed: 0,
      deadlineHit: false,
    },
    usage: { inputTokens: 0, outputTokens: 0 },
    model: null,
  };
}

/** R2-5: raise the outcome's level by the knowledge items the answer is about to draw on. */
function drawsOn(
  outcome: TurnOutcome,
  items: ReadonlyArray<{ kind: string; accessLevel?: string | null | undefined }>
): void {
  const levels = items.filter((item) => item.kind === 'knowledge').map((item) => item.accessLevel);
  outcome.knowledgeAccess = maxKnowledgeAccess(outcome.knowledgeAccess, knowledgeLevelOf(levels));
}

const COMPARE_INSTRUCTION =
  'Compare the items the question names. Start with a short GFM table (one column per item, one row per aspect), then a brief explanation. Cite every cell or claim with [n]. If an item is missing from the sources, say so in its column.';

/** The `sources` frame: title-only (S4), raw titles (the client escapes), never source text. */
export function toStreamSources(sources: ReadonlyArray<ContextSource>): Array<StreamSource> {
  return sources.map((source) => ({
    n: source.n,
    kind: source.kind,
    sourceId: source.sourceId,
    title: source.title.slice(0, 300) || 'Untitled',
    locator: locatorFor(source),
  }));
}

function fixed(outcome: TurnOutcome, text: string): Generator<StreamEvent, TurnOutcome> {
  return (function* () {
    yield* fixedAnswer(text);
    return { ...outcome, text };
  })();
}

function countDrops(target: TurnOutcome, dropped: ReadonlyMap<string, GateFailure>): void {
  for (const reason of dropped.values()) {
    target.metrics.bsbDropped[reason] = (target.metrics.bsbDropped[reason] ?? 0) + 1;
  }
}

/**
 * Applies the live BSB gate to selected chunks (knowledge chunks untouched). The BSB limit is
 * charged separately, once the final content is known (`chargeBsbLimit`).
 */
async function gateChunks(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  chunks: Array<RetrievedChunk>
): Promise<Array<RetrievedChunk>> {
  if (!chunks.some((chunk) => chunk.kind === 'bsb')) return chunks;
  throwIfAborted(input.signal);
  const { live, dropped } = await gateBsbNotes(gateDeps(deps, input), bsbExpectations(chunks));
  countDrops(outcome, dropped);
  return keepLiveChunks(chunks, live);
}

/**
 * #7: charges the BSB limit only for note content that is actually used, after the final cut.
 * Returns the chunks to use: unchanged, or without meeting notes when the limit refuses.
 */
/**
 * B2 (round 2): the quota await is a delay between the gate and generation, so the notes about
 * to be used are rechecked for their exact snapshot (one DB statement each). A note that no
 * longer qualifies is removed; knowledge chunks pass through. Since the re-check this is an early
 * exit only (it lets the answer go ahead without the note); the guarantee is `finalGate`.
 */
async function recheckAfterQuota(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  chunks: Array<RetrievedChunk>
): Promise<Array<RetrievedChunk>> {
  const refs = new Map<string, SnapshotRef>();
  for (const chunk of chunks) {
    if (chunk.kind === 'bsb' && chunk.sourceRevision !== null && !refs.has(chunk.sourceId)) {
      refs.set(chunk.sourceId, {
        sourceId: chunk.sourceId,
        version: chunk.sourceVersion,
        revision: chunk.sourceRevision,
      });
    }
  }
  if (refs.size === 0) return chunks;
  throwIfAborted(input.signal);
  const { eligible, dropped } = await recheckBsbSnapshot(gateDeps(deps, input), [...refs.values()]);
  countDrops(outcome, dropped);
  return chunks.filter((chunk) => chunk.kind !== 'bsb' || eligible.has(chunk.sourceId));
}

async function chargeBsbLimit<T extends { kind: RetrievedChunk['kind'] }>(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  used: Array<T>
): Promise<Array<T>> {
  if (!used.some((item) => item.kind === 'bsb')) return used;
  throwIfAborted(input.signal);
  if (await deps.consumeBsbLimit().catch(() => false)) return used;
  outcome.metrics.bsbLimitDenied = true;
  return used.filter((item) => item.kind !== 'bsb');
}

function bsbRefsOf(sources: ReadonlyArray<ContextSource>): TurnOutcome['bsbRefs'] {
  const refs = new Map<string, TurnOutcome['bsbRefs'][number]>();
  for (const source of sources) {
    if (source.kind === 'bsb' && source.revision !== null && !refs.has(source.sourceId)) {
      refs.set(source.sourceId, {
        sourceId: source.sourceId,
        version: source.version,
        revision: source.revision,
      });
    }
  }
  return [...refs.values()];
}

/**
 * B2 (re-check): the final gate for one model request. Every note's Google Doc is read first; then
 * one DB statement checks every exact snapshot together (`recheckBsbSnapshotSet`), so no note's
 * verdict is older than another's. Bounded by the turn's abort and RECHECK_BOUND_MS. `generateAnswer` runs it inside the request step, after every yield and await,
 * so a note withdrawn while the consumer was paused never reaches the model. A note without a
 * revision or Google Doc id fails closed.
 */
function finalGate(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  sources: ReadonlyArray<ContextSource>
): ModelGate | undefined {
  const notes = sources.filter((source) => source.kind === 'bsb');
  if (notes.length === 0) return undefined;
  const refs = new Map<string, SnapshotRef>();
  let complete = true;
  for (const note of notes) {
    if (note.revision === null || !note.driveFileId) complete = false;
    else if (!refs.has(note.sourceId)) {
      refs.set(note.sourceId, {
        sourceId: note.sourceId,
        version: note.version,
        revision: note.revision,
        driveFileId: note.driveFileId,
      });
    }
  }
  return async () =>
    complete &&
    withBound(input.signal, RECHECK_BOUND_MS, async (signal) => {
      const checked = await recheckBsbSnapshotSet({ ...gateDeps(deps, input), signal }, [
        ...refs.values(),
      ]);
      countDrops(outcome, checked.dropped);
      if (checked.dbIneligible) {
        // One statement judged the set: a single drop, since it doesn't say which note failed.
        outcome.metrics.bsbDropped.db_ineligible =
          (outcome.metrics.bsbDropped.db_ineligible ?? 0) + 1;
      }
      return checked.ok;
    });
}

async function* answerFromSources(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  sources: Array<ContextSource>,
  messages: ChatMessages,
  /** Server-authored text shown above the model's answer (#6: partial coverage). */
  preface?: string | null,
  /** Replaces the answer when the final gate withholds the request. */
  withheldReply: string = WITHHELD_REPLY
): AsyncGenerator<StreamEvent, TurnOutcome> {
  throwIfAborted(input.signal);
  drawsOn(outcome, sources);
  yield { type: 'sources', sources: toStreamSources(sources) };
  yield { type: 'status', phase: 'writing', label: 'Writing the answer' };
  const lead = preface ? `${preface}\n\n` : '';
  for (const piece of splitText(lead)) yield { type: 'delta', text: piece };
  const gate = finalGate(deps, input, outcome, sources);
  const generated = yield* generateAnswer({
    messages,
    sources,
    ...(gate ? { beforeRequest: gate } : {}),
    uncitedReply: abstentionAnswer(
      sources.filter((source) => source.kind === 'knowledge').map((source) => source.title)
    ),
    ...(deps.stream ? { stream: deps.stream } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    withheldReply,
  });
  return {
    ...outcome,
    status: generated.status,
    // An uncited answer was replaced by the abstention (no preface: there is no summary to qualify).
    abstained: outcome.abstained || generated.uncited,
    // The preface is part of the answer only when the answer completed (S1: else no text). A
    // withheld or uncited answer was replaced whole, preface included.
    text:
      generated.status !== 'complete'
        ? ''
        : generated.uncited || generated.withheld
          ? generated.text
          : lead + generated.text,
    sources,
    citations: generated.citations,
    valid: generated.valid,
    removed: generated.removed,
    removedCount: generated.removedCount,
    markerCount: generated.markerCount,
    bsbRefs: bsbRefsOf(sources),
    usage: generated.usage,
    model: generated.model,
  };
}

/**
 * Compare: one search per side, in parallel. The branches share a child signal, so when one
 * fails (or the turn is cancelled) its siblings are cancelled too (B3).
 */
async function searchAll(
  deps: TurnDeps,
  input: TurnInput,
  queries: ReadonlyArray<string>
): Promise<Array<Array<RetrievedChunk>>> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.all(
      queries.map(async (query) => {
        try {
          throwIfAborted(controller.signal);
          const embedding = await deps.embed(query, controller.signal);
          throwIfAborted(controller.signal);
          const hits = await deps.search({
            embedding,
            queryText: query,
            scope: deps.scope,
            signal: controller.signal,
          });
          throwIfAborted(controller.signal);
          return hits;
        } catch (error) {
          controller.abort();
          throw error;
        }
      })
    );
  } finally {
    input.signal?.removeEventListener('abort', onAbort);
  }
}

interface Retrieved {
  /** The selection before the live gate (abstention titles come from its documents). */
  selected: Array<RetrievedChunk>;
  /** What passed the live gate; empty when `selected` already abstains. */
  chunks: Array<RetrievedChunk>;
}

/** Select, abstain before the gate when weak (D5), then gate. */
async function* selectAndGate(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  selected: Array<RetrievedChunk>
): AsyncGenerator<StreamEvent, Retrieved> {
  if (selected.length === 0 || shouldAbstain(selected)) return { selected, chunks: [] };
  if (selected.some((chunk) => chunk.kind === 'bsb')) {
    yield { type: 'status', phase: 'checking', label: 'Checking meeting notes are current' };
  }
  return { selected, chunks: await gateChunks(deps, input, outcome, selected) };
}

function usable(retrieved: Retrieved): boolean {
  return retrieved.chunks.length > 0 && !shouldAbstain(retrieved.chunks);
}

function documentChunks(retrieved: Retrieved): Array<RetrievedChunk> {
  return [...retrieved.chunks, ...retrieved.selected].filter((chunk) => chunk.kind === 'knowledge');
}

function documentTitles(retrieved: Retrieved): Array<string> {
  return documentChunks(retrieved).map((chunk) => chunk.sourceTitle);
}

async function* retrieveFor(
  deps: TurnDeps,
  input: TurnInput,
  intent: IntentResult,
  outcome: TurnOutcome
): AsyncGenerator<StreamEvent, Retrieved> {
  if (intent.intent === 'compare' && intent.subqueries.length >= 2) {
    const lists = await searchAll(deps, input, intent.subqueries);
    outcome.metrics.candidates = lists.reduce((sum, list) => sum + list.length, 0);
    return yield* selectAndGate(
      deps,
      input,
      outcome,
      selectCompareChunks(lists.map(dropWeakNoteChunks))
    );
  }

  // Only the model rewrites follow-ups into standalone questions. On the rules path, a follow-up
  // ("and how much notice?") is searched together with the previous question.
  const query =
    intent.source === 'model' || input.history.length === 0
      ? intent.standaloneQuery
      : `${input.history[input.history.length - 1] ?? ''} ${intent.standaloneQuery}`.trim();
  const signal = input.signal;
  const embedding = await deps.embed(query, signal);
  throwIfAborted(signal);
  const search = async (sourceIds?: Array<string>) => {
    const hits = await deps.search({
      embedding,
      queryText: query,
      scope: deps.scope,
      ...(sourceIds ? { sourceIds } : {}),
      ...(signal ? { signal } : {}),
    });
    throwIfAborted(signal);
    outcome.metrics.candidates = hits.length;
    return selectLookupChunks(dropWeakNoteChunks(hits));
  };

  const carry = input.history.length > 0 ? (input.carrySourceIds ?? []) : [];
  if (carry.length > 0) {
    const scoped = yield* selectAndGate(deps, input, outcome, await search(carry));
    if (usable(scoped)) return scoped;
    // #7: the carried sources are weak or failed the live checks: broaden the search once.
    outcome.metrics.broadened = true;
  }
  return yield* selectAndGate(deps, input, outcome, await search());
}

/** The most a final-gate recheck may take: one Drive read (2.5 s) and one DB statement. */
const RECHECK_BOUND_MS = 5_000;

/**
 * Runs `task` with a signal that fires on the parent's abort or after `ms`; if the task ignores
 * it, the result is `false` once the signal fires (fail closed).
 */
async function withBound(
  parent: AbortSignal | undefined,
  ms: number,
  task: (signal: AbortSignal) => Promise<boolean>
): Promise<boolean> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (parent?.aborted) controller.abort();
  else parent?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), ms);
  const cutOff = new Promise<false>((resolve) => {
    if (controller.signal.aborted) resolve(false);
    controller.signal.addEventListener('abort', () => resolve(false), { once: true });
  });
  try {
    return await Promise.race([task(controller.signal), cutOff]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onAbort);
  }
}

const NOT_AVAILABLE_REPLY =
  'That document or note is not available to you right now, so I can’t summarize it. Ask what documents are available to see the current list.';

/**
 * B2: a long summary hands the note to the model again later (each map batch). Each map call's
 * gate (`runMapPass` runs it inside the call) rechecks the Google Doc's version (one bounded read)
 * and then the exact snapshot in the DB; a Drive edit, withdrawal or re-approval stops it.
 */
async function snapshotStillEligible(
  deps: TurnDeps,
  input: TurnInput,
  source: ContextSource,
  driveFileId: string | undefined,
  signal: AbortSignal | undefined
): Promise<boolean> {
  if (source.kind !== 'bsb' || source.revision === null) return true;
  if (!driveFileId) return false;
  // B3: the phase signal (turn abort, map deadline) reaches Drive and the DB. Same set check as the
  // final gate: Drive first, then one statement.
  const { ok } = await recheckBsbSnapshotSet({ ...gateDeps(deps, input), signal }, [
    { sourceId: source.sourceId, version: source.version, revision: source.revision, driveFileId },
  ]);
  return ok;
}

/** D7 resolution inputs: hybrid hits over the title, and the live gate for note options. */
function summarizeDeps(deps: TurnDeps, input: TurnInput): SummarizeDeps {
  return {
    supabase: deps.supabase,
    admin: deps.admin,
    scope: deps.scope,
    hybrid: async (query) => {
      const embedding = await deps.embed(query, input.signal);
      throwIfAborted(input.signal);
      const hits = await deps.search({
        embedding,
        queryText: query,
        scope: deps.scope,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      return hits.filter(meetsEvidenceThreshold);
    },
    liveCheck: async (sourceIds) =>
      (
        await gateBsbNotes(
          gateDeps(deps, input),
          sourceIds.map((sourceId) => ({ sourceId }))
        )
      ).live,
  };
}

/** Loads the target's text (BSB: through the gate, then the BSB limit). */
async function loadSummaryText(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  target: TitleCandidate
): Promise<SummaryText | null> {
  throwIfAborted(input.signal);
  if (target.kind !== 'bsb') return loadKnowledgeText(deps.supabase, target);
  const loaded = await loadBsbText(gateDeps(deps, input), target);
  throwIfAborted(input.signal);
  if (!loaded) return null;
  if (!(await deps.consumeBsbLimit().catch(() => false))) {
    outcome.metrics.bsbLimitDenied = true;
    return null;
  }
  throwIfAborted(input.signal);
  // B2: the quota await is a delay; recheck the exact snapshot (early exit: the final gate
  // before the model request is the guarantee).
  const { source } = loaded;
  if (source.revision === null) return null;
  const { eligible, dropped } = await recheckBsbSnapshot(gateDeps(deps, input), [
    { sourceId: source.sourceId, version: source.version, revision: source.revision },
  ]);
  countDrops(outcome, dropped);
  return eligible.has(source.sourceId) ? loaded : null;
}

/** Long documents: map sections, then reduce (#6: never reduce nothing; state partial coverage). */
async function* mapReduceSummary(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  source: ContextSource,
  driveFileId: string | undefined
): AsyncGenerator<StreamEvent, TurnOutcome> {
  // Sections that start together (one batch) share one in-flight check: one bounded Drive read
  // and one DB statement per note per handoff, not per section.
  let inflight: Promise<boolean> | null = null;
  const stillEligible = (signal: AbortSignal | undefined) => {
    inflight ??= snapshotStillEligible(deps, input, source, driveFileId, signal).finally(() => {
      inflight = null;
    });
    return inflight;
  };
  throwIfAborted(input.signal);
  yield { type: 'status', phase: 'reading', label: 'Reading a long document in sections' };
  const mapped = await runMapPass({
    title: source.title,
    text: source.text,
    mapCall: deps.mapCall,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(source.kind === 'bsb' ? { beforeSection: stillEligible } : {}),
  });
  outcome.metrics.mapMissed = mapped.missed;
  outcome.metrics.deadlineHit = mapped.deadlineHit;
  throwIfAborted(input.signal);
  // The reduce's own final gate rechecks the note right before its request (B2, re-check), so the
  // separate pre-reduce check is gone; a withdrawal seen by a map call still stops here.
  if (mapped.withdrawn) {
    outcome.metrics.bsbDropped.stale_chunk = (outcome.metrics.bsbDropped.stale_chunk ?? 0) + 1;
    return yield* fixed(outcome, NOT_AVAILABLE_REPLY);
  }
  if (mapped.summaries.length === 0) {
    // Every section failed or timed out: a fixed reply, and no reduce call.
    outcome.abstained = true;
    return yield* fixed(outcome, MAP_FAILED_REPLY);
  }
  // The reduce cites [1]; the source block itself is not resent (its sections are).
  return yield* answerFromSources(
    deps,
    input,
    outcome,
    [source],
    buildReducePassMessages(input.question, source.title, mapped),
    coverageNote(mapped),
    NOT_AVAILABLE_REPLY
  );
}

async function* summarizeTurn(
  deps: TurnDeps,
  input: TurnInput,
  intent: IntentResult,
  outcome: TurnOutcome
): AsyncGenerator<StreamEvent, TurnOutcome | null> {
  const title = intent.targetTitle;
  if (!title) return null;
  throwIfAborted(input.signal);
  const resolution = await resolveSummaryTarget(summarizeDeps(deps, input), title);
  throwIfAborted(input.signal);
  if (resolution.type === 'not_found') return null;
  if (resolution.type === 'ambiguous') {
    // B1/S5: note titles shown here passed the live gate and record their refs.
    outcome.bsbRefs = resolution.options.flatMap((option) => (option.ref ? [option.ref] : []));
    drawsOn(outcome, resolution.options);
    return yield* fixed(outcome, renderTargetOptions(resolution.options, escapeInlineMarkdown));
  }

  const target = resolution.target;
  yield {
    type: 'status',
    phase: target.kind === 'bsb' ? 'checking' : 'reading',
    label: 'Reading the document',
  };
  const loaded = await loadSummaryText(deps, input, outcome, target);
  if (!loaded) return yield* fixed(outcome, NOT_AVAILABLE_REPLY);

  const source = loaded.source;
  if (needsMapReduce(source.text)) {
    return yield* mapReduceSummary(deps, input, outcome, source, loaded.driveFileId);
  }
  return yield* answerFromSources(
    deps,
    input,
    outcome,
    [source],
    buildSinglePassMessages(input.question, source),
    null,
    NOT_AVAILABLE_REPLY
  );
}

/** D8: the inventory, or the topic view for "what do you know about X". */
async function* catalogTurn(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  topic: string | undefined
): AsyncGenerator<StreamEvent, TurnOutcome> {
  yield { type: 'status', phase: 'searching', label: 'Checking what is available' };
  if (topic) return yield* topicCatalogTurn(deps, input, outcome, topic);
  throwIfAborted(input.signal);
  const catalog = await loadCatalog({
    supabase: deps.supabase,
    admin: deps.admin,
    scope: deps.scope,
    ...(deps.gate?.now ? { now: deps.gate.now } : {}),
  });
  // B1: the titles it names are derived from the notes, so they carry provenance.
  outcome.bsbRefs = catalogBsbRefs(catalog);
  drawsOn(
    outcome,
    catalog.documents.items.map((doc) => ({ kind: 'knowledge', accessLevel: doc.accessLevel }))
  );
  // The count also covers documents not listed: those passed the same level filter, so they are
  // bounded by the levels the catalog query allowed.
  if (catalog.documents.total > catalog.documents.items.length) {
    drawsOn(
      outcome,
      deps.scope.allowedAccessLevels.map((level) => ({ kind: 'knowledge', accessLevel: level }))
    );
  }
  return yield* fixed(outcome, renderCatalog(catalog));
}

/** "What do you know about X": grouped hits rendered by the server (D8), no model call. */
async function* topicCatalogTurn(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  topic: string
): AsyncGenerator<StreamEvent, TurnOutcome> {
  const embedding = await deps.embed(topic, input.signal);
  throwIfAborted(input.signal);
  const hits = await deps.search({
    embedding,
    queryText: topic,
    scope: deps.scope,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  throwIfAborted(input.signal);
  outcome.metrics.candidates = hits.length;
  // #7 (round 2): each rendered group is presented as a match, so every chunk must meet the D5
  // evidence line itself, documents included. Filtering before the gate means whatever survives
  // the gate, a quota denial or the recheck still meets it: dropping a strong note can't leave a
  // weak document rendered as a match.
  const relevant = hits.slice(0, 24).filter(meetsEvidenceThreshold);
  const shown = groupHitsBySource(
    relevant.some((chunk) => chunk.kind === 'bsb')
      ? await gateChunks(deps, input, outcome, relevant)
      : relevant
  );
  // #7: charge the BSB limit only if a rendered group is a note.
  const charged = await chargeBsbLimit(
    deps,
    input,
    outcome,
    shown.map((group) => ({ ...group, kind: group.chunk.kind }))
  );
  const chargedGroups =
    charged.length === shown.length
      ? shown
      : groupHitsBySource(relevant.filter((chunk) => chunk.kind === 'knowledge'));
  // B2: recheck the notes about to be shown after the quota await (exact snapshot, one statement).
  const fresh = new Set(
    await recheckAfterQuota(
      deps,
      input,
      outcome,
      chargedGroups.map((group) => group.chunk)
    )
  );
  throwIfAborted(input.signal);
  const groups = chargedGroups.filter((group) => fresh.has(group.chunk));
  outcome.metrics.selected = groups.length;
  // B1: titles of rendered notes record those notes' refs.
  outcome.bsbRefs = topicBsbRefs(groups);
  drawsOn(
    outcome,
    groups.map((group) => group.chunk)
  );
  return yield* fixed(outcome, renderTopicCatalog(topic, groups));
}

/** Lookup and compare (and a model `out_of_scope` verdict, decided by the evidence). */
async function* lookupTurn(
  deps: TurnDeps,
  input: TurnInput,
  intent: IntentResult,
  outcome: TurnOutcome
): AsyncGenerator<StreamEvent, TurnOutcome> {
  yield { type: 'status', phase: 'searching', label: 'Searching documents' };
  const retrieved = yield* retrieveFor(deps, input, intent, outcome);
  // Abstain before the gate when retrieval is weak, so it costs no Drive checks or BSB limit;
  // after the gate when nothing usable is left. Only document titles are offered (a note title
  // in an abstention would be note content without provenance).
  if (!usable(retrieved)) {
    if (intent.intent === 'out_of_scope') return yield* fixed(outcome, OUT_OF_SCOPE_REPLY);
    outcome.abstained = true;
    drawsOn(outcome, documentChunks(retrieved));
    return yield* fixed(outcome, abstentionAnswer(documentTitles(retrieved)));
  }
  if (intent.intent === 'out_of_scope') {
    outcome.intent = 'lookup';
    outcome.metrics.scopeOverridden = true;
  }
  const charged = await chargeBsbLimit(deps, input, outcome, retrieved.chunks);
  const chunks = await recheckAfterQuota(deps, input, outcome, charged);
  throwIfAborted(input.signal);
  outcome.metrics.selected = chunks.length;
  if (chunks.length === 0 || shouldAbstain(chunks)) {
    outcome.abstained = true;
    drawsOn(outcome, documentChunks(retrieved));
    return yield* fixed(outcome, abstentionAnswer(documentTitles(retrieved)));
  }

  const sources = toContextSources(chunks);
  return yield* answerFromSources(
    deps,
    input,
    outcome,
    sources,
    buildAnswerMessages({
      question: input.question,
      sources,
      history: input.history,
      ...(intent.intent === 'compare' ? { instruction: COMPARE_INSTRUCTION } : {}),
    })
  );
}

export async function* runRagTurn(
  deps: TurnDeps,
  input: TurnInput
): AsyncGenerator<StreamEvent, TurnOutcome> {
  if (detectsPIIRequest(input.question)) {
    const outcome = emptyOutcome({
      intent: 'lookup',
      standaloneQuery: input.question,
      subqueries: [],
      source: 'rules',
    });
    outcome.refused = 'pii';
    return yield* fixed(outcome, PII_REFUSAL);
  }

  let intent: IntentResult;
  try {
    intent = await classifyIntent(
      { question: input.question, history: input.history, scopeHint: input.scopeHint ?? null },
      deps.intentCall,
      input.signal
    );
  } catch {
    // B3: cancelled during classification. Stop; never fall back to the rules and carry on.
    yield streamErrorEvent('aborted');
    return {
      ...emptyOutcome({
        intent: 'lookup',
        standaloneQuery: input.question,
        subqueries: [],
        source: 'rules',
      }),
      status: 'aborted',
    };
  }
  const outcome = emptyOutcome(intent);

  try {
    throwIfAborted(input.signal);
    switch (intent.intent) {
      case 'chitchat':
        return yield* fixed(outcome, CHITCHAT_REPLY);
      case 'out_of_scope':
        // The scope verdict depends on what is indexed, which the classifier can't see: search
        // first, and reply out of scope only when nothing meets the evidence line (D5).
        break;
      case 'performance':
        return { ...outcome, status: 'delegated' };
      case 'catalog':
        return yield* catalogTurn(deps, input, outcome, intent.subqueries[0]);
      case 'summarize': {
        const summarized = yield* summarizeTurn(deps, input, intent, outcome);
        if (summarized) return summarized;
        break; // No target named or found: answer it as a lookup.
      }
      default:
        break;
    }

    return yield* lookupTurn(deps, input, intent, outcome);
  } catch (error) {
    // Retrieval, catalog or gate failures: a fixed error frame, never the upstream text. The
    // log keeps the class and database code only, so production says which step failed.
    const aborted = input.signal?.aborted === true;
    if (!aborted) logSafeError('unified_rag', `turn ${intent.intent}`, error);
    yield streamErrorEvent(aborted ? 'aborted' : 'unavailable');
    // No final answer text on error (S1): nothing partial is persisted or cited.
    return {
      ...outcome,
      status: aborted ? 'aborted' : 'error',
      text: '',
      valid: [],
      citations: [],
      bsbRefs: [],
    };
  }
}

/**
 * Span attributes for a finished turn (#71/#74: metadata only). Counts, booleans and enum labels;
 * never the question, titles, chunk text, prompt or answer. The route (PR4) sets these on its
 * request span.
 */
export function turnSpanAttributes(
  outcome: TurnOutcome
): Record<string, string | number | boolean> {
  const attributes: Record<string, string | number | boolean> = {
    'rag.intent': outcome.intent,
    'rag.intent_source': outcome.intentSource,
    'rag.status': outcome.status,
    'rag.abstained': outcome.abstained,
    'rag.refused_pii': outcome.refused === 'pii',
    'rag.sources': outcome.sources.length,
    'rag.bsb_notes': outcome.bsbRefs.length,
    'rag.citations_valid': outcome.valid.length,
    'rag.markers': outcome.markerCount,
    'rag.markers_removed': outcome.removedCount,
    'rag.candidates': outcome.metrics.candidates,
    'rag.selected': outcome.metrics.selected,
    'rag.bsb_limit_denied': outcome.metrics.bsbLimitDenied,
    'rag.scope_overridden': outcome.metrics.scopeOverridden,
    'rag.map_missed': outcome.metrics.mapMissed,
    'rag.map_deadline_hit': outcome.metrics.deadlineHit,
    'gen_ai.usage.input_tokens': outcome.usage.inputTokens,
    'gen_ai.usage.output_tokens': outcome.usage.outputTokens,
  };
  if (outcome.model) attributes['gen_ai.request.model'] = outcome.model;
  for (const [reason, count] of Object.entries(outcome.metrics.bsbDropped)) {
    if (typeof count === 'number') attributes[`rag.bsb_dropped.${reason}`] = count;
  }
  return attributes;
}
