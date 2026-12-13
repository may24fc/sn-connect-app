import 'server-only';
import { isSameInstant } from '@/lib/bsb/okf';
import { logSafeError } from '@/lib/observability/safe-error';
import { generateEmbedding } from '@hr-portal/ai';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import {
  BSB_LIVE_MAX_NOTES,
  type BsbLiveDeps,
  type GateFailure,
  type GateResult,
  type LiveNote,
  type SnapshotRef,
  gateBsbNotes,
  recheckBsbSnapshot,
  recheckBsbSnapshotSet,
  recheckCallerSnapshots,
  snapshotKey,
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
  type ConversationState,
  FIXED_TURN_STATE,
  type KindRestriction,
  type LabelledRef,
  type NoteSnapshot,
  type NoteSnapshotRef,
  type OptionList,
  type OptionRef,
  REPLAY_MAX_ANSWERS,
  type Referent,
  type ReferentDropReason,
  type ReplayCandidate,
  type ReplayDropReason,
  type TurnState,
  admitReplay,
  labelReferents,
  listState,
  regateReferents,
  replayInScope,
  replayNotesToGate,
  stateForRefs,
  stateRef,
  subjectState,
  withinRefBudget,
} from './conversation';
import { NO_LIST_REPLY, type NoListReason, type OptionPick, matchOptionPick } from './followup';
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
import {
  type IntentModelCall,
  type IntentResult,
  catalogRendering,
  classifyByRules,
  classifyIntent,
  isBareCollectionRequest,
} from './intent';
import type { ModelGate } from './model-gate';
import { NEGATORS, foldNegations } from './negation';
import { PII_REFUSAL, detectsPIIRequest } from './pii';
import {
  type Plan,
  type PlannerAction,
  type PlannerFallbackReason,
  type PlannerItem,
  type PlannerModelCall,
  type SourceKindFilter,
  runPlanner,
} from './planner';
import {
  type ChatMessages,
  type PreparedAnswerPrompt,
  buildAnswerMessages,
  prepareAnswerPrompt,
  renderAnswerPrompt,
} from './prompt';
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
  targetFromRef,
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

export interface EmbedOptions {
  /**
   * PR4 r1 S1: one request, no retries (neither the app's backoff nor the SDK's). Set when the
   * query is planner text written after meeting-note input, so a note revoked after the planner
   * gate can't be resent by a retry.
   */
  noRetry?: boolean;
}

export type EmbedFn = (
  text: string,
  signal?: AbortSignal,
  options?: EmbedOptions
) => Promise<Array<number>>;

/** Embeds with the turn's signal: cancels the request and any retry wait (B3). */
export const openAiEmbed: EmbedFn = async (text, signal, options) =>
  (
    await generateEmbedding(text, {
      ...(signal ? { signal } : {}),
      ...(options?.noRetry ? { maxRetries: 0, sdkMaxRetries: 0 } : {}),
    })
  ).embedding;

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
  /**
   * The authenticated caller (PR4 r1 B1): the final pre-planner check judges this user's
   * meeting-note eligibility with the note snapshots. Absent: no note reaches the planner.
   */
  callerId?: string | null;
  /** The caller's RLS client (knowledge reads, catalog). */
  supabase: SupabaseClient;
  /** Service role, for the BSB RPCs and the gate. */
  admin: SupabaseClient;
  scope: RetrievalScope;
  embed: EmbedFn;
  search: SearchFn;
  /** Fast-tier intent call; null uses rules only. */
  intentCall: IntentModelCall | null;
  /**
   * The follow-up planner (plan §4.4), on turns with history. Absent or null: follow-ups keep
   * the intent call (`rag.plan_source = rules`).
   */
  plannerCall?: PlannerModelCall | null;
  /** Records a phase's duration (`referents`, `plan`); the route passes `recordTiming`. */
  timing?: (operation: 'referents' | 'plan', startedAt: number) => void;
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
  /**
   * What earlier turns left (`loadConversationState`): the previous turn's cited sources (tried
   * first for follow-ups, #7), the live option list (the pick shortcut) and the subject. Absent
   * on a first turn.
   */
  conversation?: Pick<ConversationState, 'cited' | 'list' | 'subject' | 'metrics'> &
    Partial<Pick<ConversationState, 'citedRefs' | 'replay'>>;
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
  /**
   * Every note shown to the model, at its version and revision (for persistence, D15). After
   * `runRagTurn`, also every note in `provenanceRefs` (§13 rule 3).
   */
  bsbRefs: Array<{ sourceId: string; version: string; revision: number }>;
  /**
   * §13 rule 3, M2: the meeting-note snapshots the planner read, recorded when its free text was
   * read (`PlannerText.read`). Kept apart from `bsbRefs` (which paths overwrite) and merged into
   * it once, in `runRagTurn`.
   */
  provenanceRefs: Array<{ sourceId: string; version: string; revision: number }>;
  /**
   * PR4 r1 S3: the plan the server ran was shaped by document input (a document title whose text
   * was used, or a replayed answer that drew on documents), so the stored turn counts as using
   * documents even when every source is a meeting note (a later notes-only request skips it).
   */
  documentInput?: boolean;
  /**
   * PR4 r2 X5: the note snapshots of every replayed answer admitted to the planner input, when the
   * server ran that plan (ids and snapshots only, never text). Recorded apart from the stamp, so
   * an evaluation can check that each one was stored.
   */
  replayedNotes?: Array<NoteSnapshotRef>;
  /**
   * R2-5: the highest knowledge access level among everything the answer drew on (sources in
   * the prompt, titles an abstention, catalog or option list names), as each was read. Unknown
   * counts as `admin`. Persisted and compared with the reader's level on reload (B4).
   */
  knowledgeAccess: KnowledgeAccess;
  /**
   * The text-free state stored with the answer (plan §4.1): what a later turn can refer back to.
   * Null on errors and aborts. Meeting-note refs are always a subset of `bsbRefs` (C3).
   */
  turnState: TurnState | null;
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
    /**
     * `none`: a first turn (the intent call, unchanged). `shortcut`: a bare pick decided on the
     * message alone, with no intent or planner call (C2). `model`: the planner's plan was used.
     * `fallback`: the planner failed (timeout, invalid output, an error) and the rules ran.
     * `rules`: a follow-up without a planner configured (the intent call, as before PR3).
     */
    planSource: 'none' | 'shortcut' | 'model' | 'rules' | 'fallback';
    /** The planner's action (before the low-confidence rule), when its plan was used. */
    planAction: PlannerAction | null;
    planConfidence: 'high' | 'low' | null;
    /** Labels the plan pointed at (offered ones only). */
    planRefs: number;
    /** Why the planner's output wasn't used (enum), when it wasn't. */
    planFallback: PlannerFallbackReason | 'referents' | 'note_replay' | null;
    /** Referents shown to the planner after re-gating. */
    referentsOffered: number;
    /** Earlier answers shown to the planner (C5: never the answer prompt). */
    replayedAnswers: number;
    /** Of those, answers that used meeting notes (§13; each re-gated at its snapshot first). */
    replayedNoteAnswers: number;
    /**
     * §13 rule 3: the turn used the planner's free text (its rewrite or subqueries as a query, or
     * the rewrite in the answer prompt).
     */
    plannerTextUsed: boolean;
    /** Meeting-note snapshots recorded for the planner's provenance (§13 rule 3). */
    provenanceNotes: number;
    /**
     * PR4 r1 B3: a note the answer would use is at a different snapshot than the one the planner
     * read, so the answer was withheld and only the older dependency was stored.
     */
    provenanceConflict?: boolean;
    /** The turn asked the user which item they meant (a server re-list or a point question). */
    clarified: boolean;
    /** A search scoped to planner refs was weak and abstained without broadening (M7). */
    scopedNoBroaden: boolean;
    /**
     * R8: a rewrite written after a replayed answer named something neither the caller nor this
     * turn's sources say, so it fed retrieval only and stayed out of the answer prompt.
     */
    rewriteUngrounded: boolean;
    /**
     * PR4 live run 2: the planner chose `catalog` for a message that isn't catalog-shaped (no
     * topic, list or overview wording in the caller's words), so the turn ran as `answer` with
     * no refs. The planner proposes; the rules dispose.
     */
    catalogCoerced: boolean;
    /**
     * Review r3 B3: the step the server actually ran (the first step entered; a pick that runs a
     * summary stays `pick`, a lookup that abstains stays `answer`), apart from `intent`.
     */
    executedAction: ExecutedAction | null;
    /**
     * Review r3 B4: the source kinds of the plan the server ran (after the caller's restriction
     * and a catalog coercion); null when no plan ran.
     */
    admittedKinds: SourceKindFilter | null;
    /** Why a bare pick found nothing to pick (enum), when it did. */
    pickMiss: NoListReason | null;
    /** Earlier turns or refs left out of this turn's context, by reason (loading, C3 filter). */
    referentsDropped: Partial<
      Record<ReferentDropReason | ReplayDropReason | 'state_filtered', number>
    >;
    /** Earlier turns that carried no stored state (legacy). */
    stateMissing: number;
    /** The state read failed and the turn ran with earlier questions only. */
    stateReadFailed: boolean;
  };
  usage: { inputTokens: number; outputTokens: number };
  model: string | null;
}

/** Review r3 B3: the step a turn ran (`metrics.executedAction`). */
export type ExecutedAction =
  | 'answer'
  | 'pick'
  | 'summarize'
  | 'compare'
  | 'catalog'
  | 'clarify'
  | 'fixed'
  | 'delegated';

/** Records the step a turn runs; the first step entered wins (a pick's summary stays a pick). */
function ran(outcome: TurnOutcome, action: ExecutedAction): void {
  outcome.metrics.executedAction ??= action;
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
    provenanceRefs: [],
    knowledgeAccess: 'all',
    turnState: FIXED_TURN_STATE,
    metrics: {
      candidates: 0,
      selected: 0,
      bsbDropped: {},
      bsbLimitDenied: false,
      broadened: false,
      scopeOverridden: false,
      mapMissed: 0,
      deadlineHit: false,
      planSource: 'none',
      planAction: null,
      planConfidence: null,
      planRefs: 0,
      planFallback: null,
      referentsOffered: 0,
      replayedAnswers: 0,
      replayedNoteAnswers: 0,
      plannerTextUsed: false,
      provenanceNotes: 0,
      clarified: false,
      scopedNoBroaden: false,
      rewriteUngrounded: false,
      catalogCoerced: false,
      executedAction: null,
      admittedKinds: null,
      pickMiss: null,
      referentsDropped: {},
      stateMissing: 0,
      stateReadFailed: false,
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

/**
 * Every server-rendered reply (catalog, topic view, summary options, re-lists, fixed replies)
 * goes through here. PR4 r2 X2: before anything is emitted, a reply that names a meeting note at a
 * different snapshot than one the planner read (`provenanceRefs`) is replaced by the withheld
 * reply, with no state; its refs stay, and `runRagTurn` keeps the OLDER snapshot of each note, so
 * persist redacts the turn. Nothing note-derived is streamed.
 */
function fixed(outcome: TurnOutcome, text: string): Generator<StreamEvent, TurnOutcome> {
  ran(outcome, 'fixed');
  if (provenanceConflict(outcome.provenanceRefs, outcome.bsbRefs)) {
    outcome.metrics.provenanceConflict = true;
    return emitFixed({ ...outcome, turnState: FIXED_TURN_STATE }, WITHHELD_REPLY);
  }
  return emitFixed(outcome, text);
}

function emitFixed(outcome: TurnOutcome, text: string): Generator<StreamEvent, TurnOutcome> {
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

/**
 * PR4 r1 B3: a note this request would use (`used`) is at a different snapshot than one the
 * planner read (`provenance`), or the provenance itself holds two snapshots of one note. The two
 * can't be stored together (persist keeps one ref per note, and every note citation must match
 * its ref), and the answer would mix two versions of the note.
 */
export function provenanceConflict(
  provenance: ReadonlyArray<NoteSnapshotRef>,
  used: ReadonlyArray<NoteSnapshotRef>
): boolean {
  const read = new Map<string, Set<string>>();
  for (const ref of provenance) {
    const id = ref.sourceId.toLowerCase();
    const keys = read.get(id) ?? new Set<string>();
    keys.add(snapshotKey(ref));
    read.set(id, keys);
  }
  if ([...read.values()].some((keys) => keys.size > 1)) return true;
  return used.some((ref) => {
    const keys = read.get(ref.sourceId.toLowerCase());
    return keys !== undefined && !keys.has(snapshotKey(ref));
  });
}

/**
 * PR4 r1 B3: the answer is withheld before any provider call. The turn stores no citation and a
 * fixed state; its refs are the notes it would have used, which `runRagTurn` merges with the
 * provenance keeping the OLDER snapshot of each note, so persist reaches its redaction branch
 * (the older snapshot is no longer current) instead of raising.
 */
function withheldForConflict(
  outcome: TurnOutcome,
  sources: ReadonlyArray<ContextSource>,
  reply: string
): Generator<StreamEvent, TurnOutcome> {
  outcome.metrics.provenanceConflict = true;
  return emitFixed({ ...outcome, bsbRefs: bsbRefsOf(sources), turnState: FIXED_TURN_STATE }, reply);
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
  withheldReply: string = WITHHELD_REPLY,
  /** What the answer is about (plan §4.1); a replaced answer stores a fixed state instead. */
  state: TurnState = subjectState('answer', [])
): AsyncGenerator<StreamEvent, TurnOutcome> {
  throwIfAborted(input.signal);
  if (provenanceConflict(outcome.provenanceRefs, bsbRefsOf(sources))) {
    return yield* withheldForConflict(outcome, sources, withheldReply);
  }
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
    turnState:
      generated.status === 'complete' && !generated.uncited && !generated.withheld
        ? state
        : FIXED_TURN_STATE,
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
  return searchSides(
    deps,
    input,
    queries.map((query) => ({ query }))
  );
}

/** One search per side, optionally restricted to one source (a planner ref). */
async function searchSides(
  deps: TurnDeps,
  input: TurnInput,
  sides: ReadonlyArray<{ query: string; sourceId?: string; noRetry?: boolean }>
): Promise<Array<Array<RetrievedChunk>>> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.all(
      sides.map(async ({ query, sourceId, noRetry }) => {
        try {
          throwIfAborted(controller.signal);
          const embedding = await deps.embed(
            query,
            controller.signal,
            noRetry ? { noRetry: true } : undefined
          );
          throwIfAborted(controller.signal);
          const hits = await deps.search({
            embedding,
            queryText: query,
            scope: deps.scope,
            ...(sourceId ? { sourceIds: [sourceId] } : {}),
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

  const carry = input.history.length > 0 ? (input.conversation?.cited ?? []) : [];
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
  if (target.kind !== 'bsb') {
    return loadKnowledgeText(deps.supabase, target, deps.scope.allowedAccessLevels);
  }
  // A picked note from stored state: only with BSB scope (the loader would refuse anyway).
  if (!deps.scope.includeBsb) return null;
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
  driveFileId: string | undefined,
  request: string,
  state: TurnState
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
  // PR4 r1 B3: before any map call sends the note's text.
  if (provenanceConflict(outcome.provenanceRefs, bsbRefsOf([source]))) {
    return yield* withheldForConflict(outcome, [source], NOT_AVAILABLE_REPLY);
  }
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
    buildReducePassMessages(request, source.title, mapped),
    coverageNote(mapped),
    NOT_AVAILABLE_REPLY,
    state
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
    ran(outcome, 'clarify');
    // B1/S5: note titles shown here passed the live gate and record their refs.
    outcome.bsbRefs = resolution.options.flatMap((option) => (option.ref ? [option.ref] : []));
    drawsOn(outcome, resolution.options);
    // Plan §4.1: the options in displayed order, so "2" means the second line (no text stored).
    outcome.turnState = listState(
      'options',
      'summarize',
      resolution.options.map((option) => stateRef(option.kind, option.sourceId))
    );
    return yield* fixed(outcome, renderTargetOptions(resolution.options, escapeInlineMarkdown));
  }
  return yield* summarizeTarget(deps, input, outcome, resolution.target, input.question);
}

/**
 * Summarizes one resolved target: a title match, or a picked option (no title resolution, M6).
 * `request` is what the summary answers: the user's question, or for a pick the list's origin
 * question (never "Number 1", never model text). The target's text goes through the gated
 * loaders either way.
 */
async function* summarizeTarget(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  target: TitleCandidate,
  request: string,
  origin?: string
): AsyncGenerator<StreamEvent, TurnOutcome> {
  ran(outcome, 'summarize');
  yield {
    type: 'status',
    phase: target.kind === 'bsb' ? 'checking' : 'reading',
    label: 'Reading the document',
  };
  const loaded = await loadSummaryText(deps, input, outcome, target);
  if (!loaded) return yield* fixed(outcome, NOT_AVAILABLE_REPLY);

  const source = loaded.source;
  const state = subjectState('summary', [stateRef(source.kind, source.sourceId)], origin);
  if (needsMapReduce(source.text)) {
    return yield* mapReduceSummary(
      deps,
      input,
      outcome,
      source,
      loaded.driveFileId,
      request,
      state
    );
  }
  return yield* answerFromSources(
    deps,
    input,
    outcome,
    [source],
    buildSinglePassMessages(request, source),
    null,
    NOT_AVAILABLE_REPLY,
    state
  );
}

/**
 * D8: the inventory, or the topic view for "what do you know about X". Review r5: the sink guard.
 * What renders is decided here on the caller's words (`catalogRendering`), whoever routed the turn
 * here; a catalog that may not render is answered as a lookup of the caller's own words, with
 * `catalogCoerced`. On the intent-model and rules paths `deps` is the caller's scope (their
 * restriction only). The planner path makes the same decision first (`coerceCatalog`, before any
 * plan scope applies), so a planner catalog that reaches here always renders.
 */
async function* catalogTurn(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  topic: string | undefined
): AsyncGenerator<StreamEvent, TurnOutcome> {
  const rendering = catalogRendering(input.question, topic);
  if (rendering === 'answer') {
    outcome.metrics.catalogCoerced = true;
    outcome.intent = 'lookup';
    const callerWords: IntentResult = {
      intent: 'lookup',
      standaloneQuery: input.question.trim(),
      subqueries: [],
      source: 'rules',
    };
    return yield* lookupTurn(deps, input, callerWords, outcome);
  }
  ran(outcome, 'catalog');
  yield { type: 'status', phase: 'searching', label: 'Checking what is available' };
  if (rendering === 'topic' && topic) return yield* topicCatalogTurn(deps, input, outcome, topic);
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
  // Plan §4.1: the numbered groups, in rendered order; picking one looks it up.
  if (groups.length > 0) {
    outcome.turnState = listState(
      'topic',
      'lookup',
      groups.map((group) => stateRef(group.chunk.kind, group.chunk.sourceId))
    );
  }
  return yield* fixed(outcome, renderTopicCatalog(topic, groups));
}

/** Lookup and compare (and a model `out_of_scope` verdict, decided by the evidence). */
async function* lookupTurn(
  deps: TurnDeps,
  input: TurnInput,
  intent: IntentResult,
  outcome: TurnOutcome
): AsyncGenerator<StreamEvent, TurnOutcome> {
  ran(outcome, 'answer');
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
    }),
    null,
    WITHHELD_REPLY,
    intent.intent === 'compare'
      ? subjectState(
          'compare',
          sources.map((source) => stateRef(source.kind, source.sourceId))
        )
      : subjectState('answer', [])
  );
}

/**
 * Item 4 (review round 1): a picked document is used only if the caller's own RLS client can read
 * it right now, with the scope's access levels and the lifecycle filters (as `loadKnowledgeText`).
 */
async function readCallerDocument(
  deps: TurnDeps,
  input: TurnInput,
  sourceId: string
): Promise<{ title: string; accessLevel: string | null } | null> {
  let query = deps.supabase
    .from('knowledge_sources')
    .select('id, title, access_level')
    .eq('id', sourceId)
    .in('access_level', [...deps.scope.allowedAccessLevels])
    .eq('is_active', true)
    .is('deleted_at', null);
  if (input.signal) query = query.abortSignal(input.signal);
  const { data, error } = await query.maybeSingle();
  throwIfAborted(input.signal);
  if (error || !data) return null;
  const row = data as { title?: unknown; access_level?: unknown };
  return {
    title: typeof row.title === 'string' ? row.title : 'Untitled',
    accessLevel: typeof row.access_level === 'string' ? row.access_level : null,
  };
}

async function callerCanReadDocument(
  deps: TurnDeps,
  input: TurnInput,
  sourceId: string
): Promise<boolean> {
  return (await readCallerDocument(deps, input, sourceId)) !== null;
}

/**
 * Review r3: an abstention on a document pick names the document only with a title the caller's
 * RLS returns now (never a search-result title); if it can't be read, the title-free reply.
 */
function documentPickAbstention(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  sourceId: string
): AsyncGenerator<StreamEvent, TurnOutcome> {
  return (async function* () {
    outcome.abstained = true;
    const doc = await readCallerDocument(deps, input, sourceId);
    if (!doc) return yield* fixed(outcome, NOT_AVAILABLE_REPLY);
    drawsOn(outcome, [{ kind: 'knowledge', accessLevel: doc.accessLevel }]);
    return yield* fixed(outcome, abstentionAnswer([doc.title]));
  })();
}

const rlsChunkSchema = z.object({
  id: z.string(),
  chunk_text: z.string(),
  knowledge_sources: z.object({
    title: z.string(),
    access_level: z.string().nullable().optional(),
  }),
});

/**
 * Review r2: on a document pick the TEXT given to the model is read through the caller's RLS, not
 * the service-role search. One statement re-reads the selected chunk rows, joined (inner) to an
 * active, not-deleted source whose level is in the scope; each chunk takes that text, title and
 * level. A chunk the caller can't read now is dropped. A read error drops everything (fail closed).
 */
async function rereadDocumentChunks(
  deps: TurnDeps,
  input: TurnInput,
  sourceIds: ReadonlyArray<string>,
  chunks: ReadonlyArray<RetrievedChunk>
): Promise<Array<RetrievedChunk>> {
  const ids = chunks.filter((chunk) => chunk.kind === 'knowledge').map((chunk) => chunk.chunkId);
  if (ids.length === 0 || sourceIds.length === 0) return [];
  let query = deps.supabase
    .from('knowledge_embeddings')
    .select('id, chunk_text, knowledge_sources!inner(title, access_level)')
    .in('source_id', [...sourceIds])
    .in('id', ids)
    .in('knowledge_sources.access_level', [...deps.scope.allowedAccessLevels])
    .eq('knowledge_sources.is_active', true)
    .is('knowledge_sources.deleted_at', null);
  if (input.signal) query = query.abortSignal(input.signal);
  const { data, error } = await query;
  throwIfAborted(input.signal);
  if (error) {
    logSafeError('unified_rag', 'reread document chunks', error);
    return [];
  }
  const rows = new Map<string, z.infer<typeof rlsChunkSchema>>();
  for (const raw of Array.isArray(data) ? data : []) {
    const row = rlsChunkSchema.safeParse(raw);
    if (row.success) rows.set(row.data.id, row.data);
  }
  return chunks.flatMap((chunk) => {
    const row = chunk.kind === 'knowledge' ? rows.get(chunk.chunkId) : undefined;
    if (!row) return [];
    return [
      {
        ...chunk,
        chunkText: row.chunk_text,
        sourceTitle: row.knowledge_sources.title,
        accessLevel: row.knowledge_sources.access_level ?? null,
      },
    ];
  });
}

/** A chunk of a meeting note at exactly the snapshot a list showed. */
function atSnapshot(chunk: RetrievedChunk, snapshot: NoteSnapshot): boolean {
  return (
    chunk.sourceRevision === snapshot.revision &&
    isSameInstant(chunk.sourceVersion, snapshot.version)
  );
}

/**
 * Whether a picked topic-list entry may be used at all, checked before any provider call: a
 * document through the caller's RLS (item 4); a meeting note only with BSB scope and through the
 * full gate at exactly the snapshot the list showed (item 2). A newer revision is `stale_chunk`.
 */
async function pickedEntryAvailable(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  ref: OptionRef
): Promise<boolean> {
  if (ref.kind === 'knowledge') return callerCanReadDocument(deps, input, ref.sourceId);
  const snapshot = deps.scope.includeBsb ? ref.snapshot : undefined;
  if (!snapshot) return false;
  const { live, dropped } = await gateBsbNotes(gateDeps(deps, input), [
    { sourceId: ref.sourceId, version: snapshot.version, revision: snapshot.revision },
  ]);
  countDrops(outcome, dropped);
  throwIfAborted(input.signal);
  return live.has(ref.sourceId);
}

/**
 * A picked topic-list entry: a lookup scoped to that one source, with the list's origin question
 * (M6). M7: no broadening; a weak scoped result abstains. The entry is checked first
 * (`pickedEntryAvailable`); only chunks of that entry survive the search (a meeting note's only at
 * the shown snapshot), and they go through the same gate, quota and final gate as any lookup.
 */
async function* scopedLookup(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  ref: OptionRef,
  request: string,
  origin: string
): AsyncGenerator<StreamEvent, TurnOutcome> {
  if (ref.kind === 'bsb') {
    yield { type: 'status', phase: 'checking', label: 'Checking meeting notes are current' };
  }
  if (!(await pickedEntryAvailable(deps, input, outcome, ref))) {
    return yield* fixed(outcome, NOT_AVAILABLE_REPLY);
  }
  yield { type: 'status', phase: 'searching', label: 'Searching documents' };
  const embedding = await deps.embed(request, input.signal);
  throwIfAborted(input.signal);
  const hits = await deps.search({
    embedding,
    queryText: request,
    scope: deps.scope,
    sourceIds: [ref.sourceId],
    ...(input.signal ? { signal: input.signal } : {}),
  });
  throwIfAborted(input.signal);
  outcome.metrics.candidates = hits.length;
  const fromEntry = hits.filter(
    (hit) =>
      hit.kind === ref.kind &&
      hit.sourceId.toLowerCase() === ref.sourceId &&
      (hit.kind !== 'bsb' || (ref.snapshot !== undefined && atSnapshot(hit, ref.snapshot)))
  );
  if (ref.kind === 'bsb' && fromEntry.length < hits.length) {
    outcome.metrics.bsbDropped.stale_chunk =
      (outcome.metrics.bsbDropped.stale_chunk ?? 0) + (hits.length - fromEntry.length);
  }
  const retrieved = yield* selectAndGate(
    deps,
    input,
    outcome,
    selectLookupChunks(dropWeakNoteChunks(fromEntry))
  );
  const charged = usable(retrieved)
    ? await chargeBsbLimit(deps, input, outcome, retrieved.chunks)
    : [];
  const rechecked = await recheckAfterQuota(deps, input, outcome, charged);
  throwIfAborted(input.signal);
  // A document's text comes from the caller's RLS read, never the search (review r2).
  const chunks =
    ref.kind === 'knowledge' && rechecked.length > 0
      ? await rereadDocumentChunks(deps, input, [ref.sourceId], rechecked)
      : rechecked;
  outcome.metrics.selected = chunks.length;
  if (rechecked.length > 0 && chunks.length === 0) {
    // The caller lost access since the entry check: no text and no title from the search.
    outcome.abstained = true;
    return yield* fixed(outcome, NOT_AVAILABLE_REPLY);
  }
  if (chunks.length === 0 || shouldAbstain(chunks)) {
    // Every title on a document pick comes from a caller-RLS read (review r3).
    if (ref.kind === 'knowledge') {
      return yield* documentPickAbstention(deps, input, outcome, ref.sourceId);
    }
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
    buildAnswerMessages({ question: request, sources, history: input.history }),
    null,
    WITHHELD_REPLY,
    subjectState('answer', [], origin)
  );
}

/**
 * C2: a bare pick. With a live list it runs the list's pending action on exactly that option;
 * without one it is a fixed reply with no provider call. No intent call, no title resolution, no
 * planner (the summary or answer itself still uses the generation model). A meeting-note option
 * runs only at the snapshot the list showed.
 */
async function* pickTurn(
  deps: TurnDeps,
  input: TurnInput,
  pick: OptionPick,
  outcome: TurnOutcome
): AsyncGenerator<StreamEvent, TurnOutcome> {
  outcome.metrics.planSource = 'shortcut';
  if (pick.type === 'no_list') {
    outcome.metrics.pickMiss = pick.reason;
    return yield* fixed(outcome, NO_LIST_REPLY);
  }
  return yield* runPick(deps, input, outcome, pick.ref, pick.list);
}

/**
 * Runs a chosen option (the shortcut, or a planner `pick`): the list's pending action on exactly
 * that option, with the list's origin question as the request (M6). A planner pick also carries
 * the caller's new message ("the follow-up one, just the action items", review r1 S5); a bare pick
 * has nothing to add ("1" is not a request). A meeting-note option runs only at the snapshot the
 * list showed.
 */
async function* runPick(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  ref: OptionRef,
  list: OptionList,
  followUp?: string
): AsyncGenerator<StreamEvent, TurnOutcome> {
  ran(outcome, 'pick');
  const request = followUp ? `${list.request} (follow-up: ${followUp.trim()})` : list.request;
  if (list.pending === 'summarize') {
    outcome.intent = 'summarize';
    if (ref.kind === 'bsb' && !ref.snapshot) return yield* fixed(outcome, NOT_AVAILABLE_REPLY);
    return yield* summarizeTarget(
      deps,
      input,
      outcome,
      targetFromRef(ref),
      request,
      list.originTurnId
    );
  }
  outcome.intent = 'lookup';
  return yield* scopedLookup(deps, input, outcome, ref, request, list.originTurnId);
}

// ---------------------------------------------------------------------------
// The follow-up planner (plan §4.4, §12 C5, §13)
// ---------------------------------------------------------------------------

/** M7: a search scoped to the sources the user pointed at is never broadened. */
export const SCOPED_ABSTAIN_REPLY =
  "I couldn't find that in the selected source. Ask me to search everything.";

/** Criterion 3: a point of an earlier meeting-note answer that its sources don't show. */
export const POINT_CLARIFY_REPLY =
  "I couldn't find that point in the sources of my last answer. Which point do you mean? Quote a few words from it, or ask me to search everything.";

export const CLARIFY_HEADING = 'Which one do you mean?';

/** S1: a compare with fewer than two sides the server can search, and no list to re-show. */
export const COMPARE_CLARIFY_REPLY =
  'Which two things should I compare? Name both, or ask me to list the options first.';

/** What of a plan any step may read: no free text (§13 review M1). */
type PlanStructure = Omit<Plan, 'standaloneQuery' | 'subqueries'>;

/**
 * §13 rule 3, review M1: the planner's free text (its rewrite and subqueries). The only way to read
 * it is `read(outcome)`, which first records the meeting-note snapshots the planner read as the
 * turn's provenance (`outcome.provenanceRefs`, merged into the stored refs once, in `runRagTurn`).
 * Only `plannedLookup` and `plannedCompare` read it; every other path is structure-only by
 * construction (the text never leaves this object), so a future path can't use it unstamped.
 */
class PlannerText {
  readonly #standaloneQuery: string;
  readonly #subqueries: ReadonlyArray<string>;
  readonly #provenance: ReadonlyArray<NoteSnapshotRef>;
  readonly #documentInput: boolean;
  readonly #fromPlanner: boolean;

  constructor(
    plan: Pick<Plan, 'standaloneQuery' | 'subqueries'>,
    provenance: ReadonlyArray<NoteSnapshotRef>,
    documentInput: boolean,
    fromPlanner = true
  ) {
    this.#standaloneQuery = plan.standaloneQuery;
    this.#subqueries = [...plan.subqueries];
    this.#provenance = [...provenance];
    this.#documentInput = documentInput;
    this.#fromPlanner = fromPlanner;
  }

  /**
   * Review r3 B1: the caller's own words standing in for a rejected plan's text (a coerced
   * catalog): no planner text, no provenance, no rewrite block.
   */
  static callerOnly(question: string): PlannerText {
    return new PlannerText({ standaloneQuery: question.trim(), subqueries: [] }, [], false, false);
  }

  /** How many distinct subqueries there are (a count, no text: compare side counting, S1). */
  get distinctSubqueries(): number {
    return new Set(this.#subqueries.map((subquery) => subquery.toLowerCase())).size;
  }

  /**
   * Records provenance on the outcome (the notes, and S3's document input), then returns the
   * text. `noteDerived`: the text was written after meeting-note input (S1: its embedding request
   * is never retried).
   */
  read(outcome: TurnOutcome): {
    standaloneQuery: string;
    subqueries: ReadonlyArray<string>;
    noteDerived: boolean;
    fromPlanner: boolean;
  } {
    if (this.#fromPlanner) outcome.metrics.plannerTextUsed = true;
    stamp(outcome, this.#provenance);
    if (this.#documentInput) outcome.documentInput = true;
    return {
      standaloneQuery: this.#standaloneQuery,
      subqueries: this.#subqueries,
      noteDerived: this.#provenance.length > 0,
      fromPlanner: this.#fromPlanner,
    };
  }
}

/** Adds note snapshots to the turn's provenance (merged into the stored refs in `runRagTurn`). */
function stamp(outcome: TurnOutcome, notes: ReadonlyArray<NoteSnapshotRef>): void {
  for (const note of notes) {
    outcome.provenanceRefs.push({
      sourceId: note.sourceId,
      version: note.version,
      revision: note.revision,
    });
  }
}

interface PlanContext {
  /** The plan's structure (action, refs, kinds, confidence); its text is behind `text`. */
  plan: PlanStructure;
  /** The planner's free text, readable only with provenance recorded (§13 rule 3, M1). */
  text: PlannerText;
  /** The referents offered to the planner (re-gated), by label. */
  byLabel: Map<string, Referent>;
  /** The offered list (distance verified), or null. */
  list: OptionList | null;
  /** That list's re-gated options, in display order. */
  options: Array<Referent>;
  /**
   * §13 (supersedes C1 option b): the planner read meeting-note-derived input (an offered note
   * title or a replayed note answer). Its free text is still used, with provenance: see
   * `provenance`.
   */
  notesSeen: boolean;
  /**
   * The rewrite the answer prompt may carry (framed as data), capped where it is prepared. Null in
   * the context as planned; `plannedLookup`/`plannedCompare` set it from `text.read` (stamped).
   */
  rewrite: string | null;
  /** Knowledge levels of everything the planner read (offered documents, replayed answers). */
  levels: Array<string | null | undefined>;
  /**
   * PR4 r1 B2: every snapshot of every replayed meeting-note answer the planner read. A plan made
   * after one can carry note information in its structure too (action, refs, kinds), so running
   * it, whatever the action, stamps the turn with all of them.
   */
  replayNotes: Array<NoteSnapshotRef>;
  /** S3: a replayed answer drew on documents (running the plan counts as document input). */
  replayDocuments: boolean;
}

type Planning =
  | { type: 'plan'; context: PlanContext }
  | { type: 'fallback'; reason: PlannerFallbackReason | 'referents' | 'note_replay' };

type PlanMetrics = Pick<
  TurnOutcome['metrics'],
  | 'planSource'
  | 'planAction'
  | 'planConfidence'
  | 'planRefs'
  | 'planFallback'
  | 'referentsOffered'
  | 'replayedAnswers'
  | 'replayedNoteAnswers'
> & { referentsDropped: TurnOutcome['metrics']['referentsDropped'] };

/** Words that name meeting-note content. */
const NOTE_KIND = /\b(?:meetings?|notes?|transcripts?|huddles?|calls?|minutes)\b/i;
/** A negated note reference ("not the meeting notes", "without transcripts"): exclusivity. */
const NEGATED_NOTES =
  /\b(?:not|no|without|excluding|except)\b(?:\s+(?:in|from|the|any|my|our))*\s+(?:meeting\s+)?(?:notes?|meetings?|transcripts?|huddles?|calls?|minutes)\b/gi;
/** "only/just/exclusively … documents", "knowledge base only". */
const EXCLUSIVE_DOCUMENTS =
  /\b(?:only|just|exclusively|solely)\b(?:\s+(?:in|from|the|search|use|using|look|at))*\s+(?:the\s+)?(?:knowledge base|documents?|policies|policy documents)\b|\b(?:knowledge base|documents?|policies)\s+only\b/i;
/**
 * PR4 live multi-turn run 1, review r1 B5: a message that is ONLY a source pivot: the source
 * phrase plus filler ("and in the knowledge base?", "what about in the documents?", "check the
 * knowledge base"). Product rule (2026-12-13): that names where to look, so it restricts. A source
 * phrase inside a longer question ("what does it say in the knowledge base, and what did Alex say
 * yesterday?") is not one: the planner decides.
 */
function sourcePivot(source: string): RegExp {
  return new RegExp(
    `^\\s*(?:(?:and|but|so|ok|okay|now|then),?\\s+)*(?:please\\s+)?(?:(?:what|how)\\s+about\\s+)?(?:(?:check|search|look|try)\\s+)?(?:(?:in|at|from|within|through)\\s+)?(?:(?:the|our|my)\\s+)?${source}(?:\\s+(?:instead|then|please))*\\s*[?.!]*\\s*$`,
    'i'
  );
}
/** The document source nouns a restriction names. */
const DOCUMENTS_SOURCE = '(?:knowledge base|documents?|docs|policies|policy documents)';
const DOCUMENTS_PIVOT = sourcePivot('(?:knowledge base|documents|docs|policies|policy documents)');

/**
 * Owner decision (2026-12-13): an ADDITIVE mention of a source means "also", never "only": "not
 * just in the knowledge base", "not only the meeting notes", "as well as the documents", "also in
 * the knowledge base". Its spans are masked only for the exclusive check of that same source
 * (a bare pivot is matched on the original message, review r2 B5) (a mention of the other source still vetoes as before). A trailing "too" or "as well"
 * ("the documents too?") is no pivot filler, so it doesn't restrict either; no trailing match here,
 * which would also cut "X as well" out of "X as well as Y".
 */
function additiveSource(source: string): RegExp {
  return new RegExp(
    `\\b(?:not\\s+(?:just|only|solely|exclusively)|as\\s+well\\s+as|also|in\\s+addition\\s+to|along\\s+with|besides)\\b(?:\\s+(?:in|from|at|the|our|my|search|use|using|look|check))*\\s+${source}\\b`,
    'gi'
  );
}
const ADDITIVE_DOCUMENTS = additiveSource(DOCUMENTS_SOURCE);

/**
 * S2, R7 (review r1, r2): the caller's own words ask for documents only. It fires only when the
 * message is exclusive ("only/just/exclusively … the knowledge base", "documents only", "not the
 * meeting notes") and names no note-kind word other than a negated one, or when the whole
 * message is a source pivot ("and in the knowledge base?", `sourcePivot`). Anything else ("compare
 * the policy in the knowledge base with the huddle transcript", "what does it say in the knowledge
 * base, and what did Alex say yesterday?") is left to the planner. It binds the whole turn's scope (planner and
 * rules path), keeps note titles and note-answer replays out of the planner input, and binds
 * `sourceKinds`.
 */
export function asksForDocumentsOnly(question: string): boolean {
  // Review r2 B5: a bare pivot is the ORIGINAL message; masking an additive span could leave one
  // behind ("check the knowledge base along with the policies"). The mask serves only to see
  // whether a separate exclusive phrase remains.
  if (DOCUMENTS_PIVOT.test(question)) return true;
  const masked = question.replace(ADDITIVE_DOCUMENTS, ' ');
  const negated = masked.match(NEGATED_NOTES) !== null;
  const rest = masked.replace(NEGATED_NOTES, ' ');
  if (NOTE_KIND.test(rest)) return false;
  return negated || EXCLUSIVE_DOCUMENTS.test(rest);
}

/** Words that name document content. */
const DOCUMENT_KIND =
  /\b(?:knowledge base|documents?|docs?|polic(?:y|ies)|procedures?|handbooks?|guides?|specs?)\b/i;
/**
 * PR4 r1 S2: a negation aimed at the document source itself ("not from the documents", "excluding
 * the knowledge base", "except the policy documents"). A hypothetical "no documents" ("what
 * happens if there are no documents?") or a bare "not the documents" is not one.
 */
const NEGATED_DOCUMENTS =
  /\b(?:not\s+(?:from|in|using|searching)|excluding|except(?:\s+for)?|ignoring|without\s+(?:using|searching))\s+(?:the\s+|my\s+|our\s+|any\s+)?(?:knowledge base|documents?|docs|policy documents)\b/gi;
/**
 * A meeting-note source noun: "meeting notes", "meeting minutes", "transcripts", "huddle notes".
 * Never the verb "note" ("just note what changed") and never bare "notes" or "minutes".
 */
const NOTES_SOURCE =
  '(?:meeting\\s+(?:notes?|transcripts?|minutes)|transcripts?|(?:huddle|call)\\s+notes?)';
/** A bare exclusion of the document source: "not the documents", "no knowledge base". */
const EXCLUDED_DOCUMENTS =
  /\b(?:not|no|without)\b(?:\s+(?:in|from|the|any|my|our))*\s+(?:knowledge base|documents?|docs|policy documents)\b/gi;
/** "only/just/exclusively … the meeting notes", "transcripts only". */
const EXCLUSIVE_NOTES = new RegExp(
  `\\b(?:only|just|exclusively|solely)\\b(?:\\s+(?:in|from|the|search|use|using|look|at|my|our))*\\s+${NOTES_SOURCE}\\b|\\b${NOTES_SOURCE}\\s+only\\b`,
  'i'
);
/** Review r1 B5, the mirror of `DOCUMENTS_PIVOT` (equal treatment): "and in the meeting notes?". */
const NOTES_PIVOT = sourcePivot(NOTES_SOURCE);
/** The mirror of `ADDITIVE_DOCUMENTS`: "not only the meeting notes", "the transcripts too". */
const ADDITIVE_NOTES = additiveSource(NOTES_SOURCE);

/**
 * §13 rule 4, the mirror of R7: the caller's own words ask for meeting notes only. PR4 r1 S2: it
 * needs explicit source-restriction wording, either an exclusive word with a meeting-note source
 * noun ("only the meeting notes", "transcripts only") or a negation aimed at the document source
 * ("not from the documents"), and no other document-kind word; or the whole message is a source
 * pivot ("and in the meeting notes?", review r1 B5). Like documents-only it binds the
 * whole turn: no document titles or document-backed replays reach the planner, `sourceKinds` is
 * `meeting_notes`, and the scope reads no document (planner and rules path).
 */
export function asksForNotesOnly(question: string): boolean {
  // Review r2 B5, the mirror: pivots on the original message, the mask for the exclusive check.
  if (NOTES_PIVOT.test(question)) return true;
  const masked = question.replace(ADDITIVE_NOTES, ' ');
  const negated = masked.match(NEGATED_DOCUMENTS) !== null;
  // PR4 r2 X4: a bare exclusion of documents ("only the meeting notes, not the documents") is
  // part of a restriction, not a document-kind word, so it never vetoes one. It restricts nothing
  // on its own: the result still needs an exclusive notes clause or a negation aimed at documents
  // ("not the documents, what did we agree?" stays unrestricted).
  const rest = masked.replace(NEGATED_DOCUMENTS, ' ').replace(EXCLUDED_DOCUMENTS, ' ');
  if (DOCUMENT_KIND.test(rest)) return false;
  return negated || EXCLUSIVE_NOTES.test(rest);
}

/** The explicit restriction in the caller's own words (R7 and its §13 mirror), if any. */
export function requestedKinds(question: string): KindRestriction {
  if (asksForDocumentsOnly(question)) return 'documents';
  if (asksForNotesOnly(question)) return 'meeting_notes';
  return null;
}

/**
 * R2, §13 rule 4: the explicit restriction, applied to scope before either execution path.
 * Documents only: no meeting-note scope. Meeting notes only: no document access level, so no
 * search, title read, catalog or pick reaches a document.
 */
function restrictedDeps(deps: TurnDeps, restriction: KindRestriction): TurnDeps {
  if (restriction === 'documents') return { ...deps, scope: { ...deps.scope, includeBsb: false } };
  if (restriction === 'meeting_notes') {
    return { ...deps, scope: { ...deps.scope, allowedAccessLevels: [] } };
  }
  return deps;
}

/**
 * What of the plan the server acts on, settled before any execution decision: the structure, and
 * the free text behind its provenance-recording accessor (§13 rule 3, M1). The caller's explicit
 * restriction binds `sourceKinds` (S2, rule 4). (The C1 option b strip of the text is gone: the
 * accessor, not admission, is what keeps unstamped text out of every path.)
 */
function admitPlan(
  plan: Plan,
  restriction: KindRestriction,
  provenance: ReadonlyArray<NoteSnapshotRef>,
  documentInput: boolean
): { plan: PlanStructure; text: PlannerText } {
  const { standaloneQuery, subqueries, ...structure } = plan;
  return {
    plan: { ...structure, sourceKinds: restriction ?? structure.sourceKinds },
    text: new PlannerText({ standaloneQuery, subqueries }, provenance, documentInput),
  };
}

/**
 * §13 rule 3, review M2: the stored refs are what the answer used plus the planner's provenance,
 * merged once (here, before `stateForRefs`). One ref per note (lowercased id); when the two
 * snapshots differ the LOWER revision is kept, so persist stores the redaction marker (the note
 * has moved past what one of them read) rather than a newer snapshot than the planner saw.
 */
export function mergeProvenance(
  used: TurnOutcome['bsbRefs'],
  provenance: TurnOutcome['bsbRefs']
): TurnOutcome['bsbRefs'] {
  const refs = new Map<string, TurnOutcome['bsbRefs'][number]>();
  for (const ref of [...used, ...provenance]) {
    const key = ref.sourceId.toLowerCase();
    const seen = refs.get(key);
    if (!seen || ref.revision < seen.revision) refs.set(key, ref);
  }
  return [...refs.values()];
}

/** `sourceKinds`, applied before selection, so a filtered kind never reaches the gate or quota. */
function keepKinds(
  chunks: ReadonlyArray<RetrievedChunk>,
  kinds: SourceKindFilter,
  scope: RetrievalScope
): Array<RetrievedChunk> {
  if (kinds === 'documents') return chunks.filter((chunk) => chunk.kind === 'knowledge');
  if (kinds === 'meeting_notes') {
    return scope.includeBsb ? chunks.filter((chunk) => chunk.kind === 'bsb') : [];
  }
  return [...chunks];
}

function roleOf(referent: Referent, list: OptionList | null): string {
  if (referent.role === 'option') {
    return `option ${referent.label.slice(1)} shown in turn -${(list?.turnsAgo ?? 0) + 1}`;
  }
  return referent.role === 'subject' ? 'current subject' : 'cited by the last answer';
}

function addDrops(
  target: TurnOutcome['metrics']['referentsDropped'],
  dropped: Partial<Record<string, number>>
): void {
  const into = target as Record<string, number>;
  for (const [reason, value] of Object.entries(dropped)) {
    if (typeof value === 'number' && value > 0) into[reason] = (into[reason] ?? 0) + value;
  }
}

/**
 * The referents the planner may be offered: none of the notes when the caller asked for documents
 * only, none of the documents when they asked for meeting notes only (§13 rule 4).
 */
function offeredReferents(input: TurnInput, restriction: KindRestriction): Array<LabelledRef> {
  const conversation = input.conversation;
  if (!conversation) return [];
  return labelReferents({
    list: conversation.list,
    subject: conversation.subject,
    citedRefs: conversation.citedRefs ?? [],
  }).filter(
    (item) =>
      (restriction !== 'documents' || item.ref.kind === 'knowledge') &&
      (restriction !== 'meeting_notes' || item.ref.kind === 'bsb')
  );
}

/**
 * §13 rule 3: the meeting-note snapshots the planner read, one per note. PR4 r1 B3: when two
 * differ the LOWER revision is kept (as in `mergeProvenance`), so a newer snapshot never hides an
 * older dependency (conflicts are excluded before planning; this is the backstop).
 */
export function notesRead(
  referents: ReadonlyArray<Referent>,
  replay: ReadonlyArray<ReplayCandidate>
): Array<NoteSnapshotRef> {
  const notes = new Map<string, NoteSnapshotRef>();
  const add = (note: NoteSnapshotRef) => {
    const key = note.sourceId.toLowerCase();
    const seen = notes.get(key);
    if (!seen || note.revision < seen.revision) notes.set(key, note);
  };
  for (const referent of referents) {
    if (referent.kind === 'bsb' && referent.live) {
      add({
        sourceId: referent.sourceId,
        version: referent.live.version,
        revision: referent.live.revision,
      });
    }
  }
  for (const candidate of replay) candidate.notes.forEach(add);
  return [...notes.values()];
}

const NO_NOTES_GATED: GateResult = { live: new Map(), dropped: new Map() };

/** B1: the knowledge levels of everything the planner read (offered documents, replayed answers). */
function levelsRead(
  regated: Awaited<ReturnType<typeof regateReferents>>,
  replay: ReadonlyArray<ReplayCandidate>
): Array<string | null | undefined> {
  return [
    ...regated.referents
      .filter((referent) => referent.kind === 'knowledge')
      .map((referent) => referent.accessLevel),
    ...replay.flatMap((candidate) => [
      candidate.knowledgeAccess,
      ...candidate.cited.map((id) => regated.readable.get(id.toLowerCase())?.accessLevel ?? null),
    ]),
  ];
}

/**
 * Re-gates the referents (M4) and the replay candidates (criterion 10, §13 rule 2), then calls
 * the planner. Both checks run right before the planner input is assembled: a candidate is
 * replayed only if every document it cited is readable through the caller's RLS and every note it
 * used passes the live gate for this caller at exactly its recorded snapshot. Throws only when the
 * turn is aborted; every other failure is a fallback.
 */
async function* planFollowUp(
  deps: TurnDeps,
  input: TurnInput,
  call: PlannerModelCall,
  metrics: PlanMetrics
): AsyncGenerator<StreamEvent, Planning> {
  const conversation = input.conversation;
  const restriction = requestedKinds(input.question);
  const labelled = offeredReferents(input, restriction);
  const scoped = replayInScope(conversation?.replay ?? [], deps.scope, restriction);
  addDrops(metrics.referentsDropped, scoped.dropped);
  const candidates = scoped.candidates;
  const replayNotes = replayNotesToGate(candidates);
  const startedAt = performance.now();
  let regated: Awaited<ReturnType<typeof regateReferents>>;
  let replayGate: GateResult;
  try {
    [regated, replayGate] = await Promise.all([
      labelled.length > 0 || candidates.length > 0
        ? regateReferents(
            { supabase: deps.supabase, scope: deps.scope, gate: gateDeps(deps, input) },
            labelled,
            candidates.flatMap((candidate) => candidate.cited)
          )
        : {
            referents: [],
            dropped: {},
            readable: new Map<string, { accessLevel: string | null }>(),
          },
      replayNotes.length > 0 ? gateBsbNotes(gateDeps(deps, input), replayNotes) : NO_NOTES_GATED,
    ]);
  } catch (error) {
    if (input.signal?.aborted) throw new TurnAborted();
    logSafeError('unified_rag', 'regate referents', error);
    return { type: 'fallback', reason: 'referents' };
  } finally {
    deps.timing?.('referents', startedAt);
  }
  throwIfAborted(input.signal);
  addDrops(metrics.referentsDropped, regated.dropped);

  const admitted = admitReplay(candidates, regated.readable, replayGate.live);
  addDrops(metrics.referentsDropped, admitted.dropped);
  // M2: the provenance must fit persist's ref cap with room for the notes the answer itself may
  // use (one gate's worth); a replay that wouldn't fit is dropped, never the persist.
  const budgeted = withinRefBudget(
    admitted.replay,
    regated.referents.flatMap((referent) => (referent.kind === 'bsb' ? [referent.sourceId] : [])),
    BSB_LIVE_MAX_NOTES
  );
  addDrops(metrics.referentsDropped, budgeted.dropped);
  // PR4 r1 B3: one snapshot per note across offered titles and replays.
  const consistent = withoutConflicts(regated.referents, budgeted.replay);
  addDrops(metrics.referentsDropped, consistent.dropped);

  // M9: no new phase; this label only when the planner model is called.
  yield { type: 'status', phase: 'reading', label: 'Reading the conversation' };
  // PR4 r1 B1: after every read above and the status yield, one check over the exact note
  // snapshots the planner input is about to contain, with the caller's own eligibility. The
  // planner request is built from the survivors and sent with no await in between.
  const checked = await finalPlannerCheck(
    deps,
    input,
    consistent.referents,
    consistent.replay,
    replayGate.live
  );
  addDrops(metrics.referentsDropped, checked.dropped);
  throwIfAborted(input.signal);
  const referents = checked.referents;
  // S4: the two-answer cap applies to the answers that passed every check.
  const replay = checked.replay.slice(0, REPLAY_MAX_ANSWERS);
  const list = labelled.some((item) => item.role === 'option')
    ? (conversation?.list ?? null)
    : null;
  const items: Array<PlannerItem> = referents.map((referent) => ({
    label: referent.label,
    kind: referent.kind,
    role: roleOf(referent, list),
    title: referent.title,
  }));
  metrics.referentsOffered = items.length;
  metrics.replayedAnswers = replay.length;
  metrics.replayedNoteAnswers = replay.filter((candidate) => candidate.notes.length > 0).length;
  const planStartedAt = performance.now();
  const result = await runPlanner(
    {
      message: input.question,
      history: input.history,
      items,
      replay: replay.map((candidate) => ({ turn: candidate.turn, text: candidate.text })),
      scopeHint: input.scopeHint ?? null,
    },
    call,
    input.signal
  ).finally(() => deps.timing?.('plan', planStartedAt));
  if (result.source === 'fallback') return { type: 'fallback', reason: result.reason };

  const provenance = notesRead(referents, replay);
  const notesSeen = provenance.length > 0;
  const replayDocuments = replay.some(usedDocuments);
  const { plan, text } = admitPlan(
    result.plan,
    restriction,
    provenance,
    replayDocuments || referents.some((referent) => referent.kind === 'knowledge')
  );
  const options = referents
    .filter((referent) => referent.role === 'option')
    .sort((a, b) => Number(a.label.slice(1)) - Number(b.label.slice(1)));
  return {
    type: 'plan',
    context: {
      plan,
      text,
      byLabel: new Map(referents.map((referent) => [referent.label, referent])),
      list,
      options,
      notesSeen,
      // Set only from `text.read` (stamped); capped and neutralized where it is prepared (R8).
      rewrite: null,
      levels: levelsRead({ ...regated, referents }, replay),
      replayNotes: replay.flatMap((candidate) => candidate.notes),
      replayDocuments,
    },
  };
}

/** S3: a replayed answer that drew on documents (unknown counts as documents). */
function usedDocuments(candidate: ReplayCandidate): boolean {
  return candidate.usesDocuments || candidate.cited.length > 0;
}

/** A referent's note snapshot, as gated (titles), or null for a document. */
function titleSnapshot(referent: Referent): (NoteSnapshotRef & { driveFileId: string }) | null {
  if (referent.kind !== 'bsb' || !referent.live) return null;
  return {
    sourceId: referent.sourceId,
    version: referent.live.version,
    revision: referent.live.revision,
    driveFileId: referent.live.driveFileId,
  };
}

/**
 * PR4 r1 B3 (pre-planner): the same note seen at two snapshots within this turn (a title gated at
 * one, a replay recorded at another, or two replays) is a conflict. Every title and replay that
 * involves that note is left out of the planner input, so no newer snapshot can stand in for an
 * older dependency.
 */
export function withoutConflicts(
  referents: ReadonlyArray<Referent>,
  replay: ReadonlyArray<ReplayCandidate>
): {
  referents: Array<Referent>;
  replay: Array<ReplayCandidate>;
  dropped: Partial<Record<ReplayDropReason, number>>;
} {
  const seen = new Map<string, Set<string>>();
  const see = (note: NoteSnapshotRef) => {
    const id = note.sourceId.toLowerCase();
    const keys = seen.get(id) ?? new Set<string>();
    keys.add(snapshotKey(note));
    seen.set(id, keys);
  };
  for (const referent of referents) {
    const snapshot = titleSnapshot(referent);
    if (snapshot) see(snapshot);
  }
  for (const candidate of replay) candidate.notes.forEach(see);
  const conflicting = new Set(
    [...seen.entries()].filter(([, keys]) => keys.size > 1).map(([id]) => id)
  );
  if (conflicting.size === 0)
    return { referents: [...referents], replay: [...replay], dropped: {} };
  let count = 0;
  const keptReferents = referents.filter((referent) => {
    const drop = referent.kind === 'bsb' && conflicting.has(referent.sourceId.toLowerCase());
    if (drop) count += 1;
    return !drop;
  });
  const keptReplay = replay.filter((candidate) => {
    const drop = candidate.notes.some((note) => conflicting.has(note.sourceId.toLowerCase()));
    if (drop) count += 1;
    return !drop;
  });
  return { referents: keptReferents, replay: keptReplay, dropped: { snapshot_conflict: count } };
}

/**
 * PR4 r1 B1: the final pre-planner check (`recheckCallerSnapshots`): every note snapshot in the
 * proposed planner input (titles at their gated snapshot, replays at their recorded ones), Drive
 * first, then one statement with the caller's eligibility. A title survives if its snapshot
 * passed; a replay only if every one of its notes did. Anything else (no caller, a failed
 * statement) leaves every note out. Documents and document-only replays pass through.
 */
async function finalPlannerCheck(
  deps: TurnDeps,
  input: TurnInput,
  referents: ReadonlyArray<Referent>,
  replay: ReadonlyArray<ReplayCandidate>,
  replayLive: ReadonlyMap<string, LiveNote>
): Promise<{
  referents: Array<Referent>;
  replay: Array<ReplayCandidate>;
  dropped: Partial<Record<ReplayDropReason, number>>;
}> {
  const refs = new Map<string, SnapshotRef>();
  for (const referent of referents) {
    const snapshot = titleSnapshot(referent);
    if (snapshot) refs.set(snapshotKey(snapshot), snapshot);
  }
  for (const candidate of replay) {
    for (const note of candidate.notes) {
      const driveFileId = replayLive.get(note.sourceId)?.driveFileId;
      refs.set(snapshotKey(note), { ...note, ...(driveFileId ? { driveFileId } : {}) });
    }
  }
  if (refs.size === 0) return { referents: [...referents], replay: [...replay], dropped: {} };
  const checked = await recheckCallerSnapshots(gateDeps(deps, input), deps.callerId, [
    ...refs.values(),
  ]);
  const passes = (note: NoteSnapshotRef) =>
    !checked.failed && checked.eligible.has(snapshotKey(note));
  let count = 0;
  const keptReferents = referents.filter((referent) => {
    const snapshot = titleSnapshot(referent);
    const keep = referent.kind !== 'bsb' || (snapshot !== null && passes(snapshot));
    if (!keep) count += 1;
    return keep;
  });
  const keptReplay = replay.filter((candidate) => {
    const keep = candidate.notes.every(passes);
    if (!keep) count += 1;
    return keep;
  });
  return {
    referents: keptReferents,
    replay: keptReplay,
    dropped: count > 0 ? { planner_gate: count } : {},
  };
}

function intentForAction(action: PlannerAction, context: PlanContext): IntentResult['intent'] {
  switch (action) {
    case 'pick':
    case 'clarify':
      return context.list?.pending === 'summarize' ? 'summarize' : 'lookup';
    case 'answer':
      return 'lookup';
    default:
      return action;
  }
}

/** The intent the outcome starts from; execution may refine it. */
function intentFromPlan(input: TurnInput, context: PlanContext): IntentResult {
  return {
    intent: intentForAction(context.plan.action, context),
    standaloneQuery: input.question,
    subqueries: [],
    source: 'model',
  };
}

/** The rules path after a planner failure: no second model call (plan §4.4 fallback). */
function rulesIntent(input: TurnInput): IntentResult {
  const rules = classifyByRules({
    question: input.question,
    history: input.history,
    scopeHint: input.scopeHint ?? null,
  });
  return {
    intent: rules.intent,
    standaloneQuery: input.question.trim(),
    targetTitle: rules.targetTitle,
    subqueries: rules.subqueries ?? [],
    source: 'fallback',
  };
}

/** The option a planner label points at, with the snapshot the list showed. */
function optionFor(context: PlanContext, referent: Referent): OptionRef | null {
  if (referent.role !== 'option' || !context.list) return null;
  return context.list.options[Number(referent.label.slice(1)) - 1] ?? null;
}

/** The server's re-list (criterion 11): the re-gated options, numbered as shown now. */
export function renderClarifyOptions(options: ReadonlyArray<Pick<Referent, 'kind' | 'title'>>) {
  return [
    CLARIFY_HEADING,
    options
      .map(
        (option, index) =>
          `${index + 1}. ${escapeInlineMarkdown(option.title.replace(/\s+/g, ' ').trim() || 'Untitled')} (${option.kind === 'bsb' ? 'Meeting note' : 'Document'})`
      )
      .join('\n'),
  ].join('\n\n');
}

/**
 * B2, R1 (review r1, r2): the options a re-list may show, checked right before it is shown (the
 * planner call was a wait): first each document through the caller's RLS, with that read's title
 * and level; last each meeting note through the full live gate at exactly the snapshot the list
 * showed, with the gate's title. Only the survivors are shown and stored.
 */
async function regateOptionsForDisplay(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  context: PlanContext & { list: OptionList }
): Promise<Array<Referent>> {
  const notes = deps.scope.includeBsb
    ? context.options.flatMap((option) => {
        const snapshot = option.kind === 'bsb' ? optionFor(context, option)?.snapshot : undefined;
        return snapshot
          ? [{ sourceId: option.sourceId, version: snapshot.version, revision: snapshot.revision }]
          : [];
      })
    : [];
  const documents = await Promise.all(
    context.options.map((option) =>
      option.kind === 'knowledge' ? readCallerDocument(deps, input, option.sourceId) : null
    )
  );
  throwIfAborted(input.signal);
  // R1 (review r2): the exact-snapshot note gate is the last await before the list is rendered
  // and stored; nothing awaits between it and the caller's synchronous render.
  const gate = notes.length > 0 ? await gateBsbNotes(gateDeps(deps, input), notes) : null;
  throwIfAborted(input.signal);
  if (gate) countDrops(outcome, gate.dropped);
  return context.options.flatMap((option, index): Array<Referent> => {
    if (option.kind === 'knowledge') {
      const doc = documents[index];
      return doc ? [{ ...option, title: doc.title, accessLevel: doc.accessLevel }] : [];
    }
    const live = gate?.live.get(option.sourceId);
    return live ? [{ ...option, title: live.title, live }] : [];
  });
}

/**
 * Clarify: the server re-lists the options that pass their checks now (no model text), renumbered;
 * if none does, the fixed no-list reply. The new list keeps the pending action and the original
 * request (`origin`), and records the shown notes' snapshots.
 */
async function* clarifyTurn(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  context: PlanContext & { list: OptionList }
): AsyncGenerator<StreamEvent, TurnOutcome> {
  ran(outcome, 'clarify');
  const { list } = context;
  const options = await regateOptionsForDisplay(deps, input, outcome, context);
  if (options.length === 0) return yield* fixed(outcome, NO_LIST_REPLY);
  outcome.metrics.clarified = true;
  outcome.intent = list.pending === 'summarize' ? 'summarize' : 'lookup';
  outcome.bsbRefs = options.flatMap((option) =>
    option.kind === 'bsb' && option.live
      ? [
          {
            sourceId: option.sourceId,
            version: option.live.version,
            revision: option.live.revision,
          },
        ]
      : []
  );
  drawsOn(outcome, options);
  outcome.turnState = listState(
    list.shape,
    list.pending,
    options.map((option) => stateRef(option.kind, option.sourceId)),
    list.originTurnId
  );
  return yield* fixed(outcome, renderClarifyOptions(options));
}

/**
 * Re-reads the document chunks about to be used through the caller's RLS (as a document pick
 * does, review r2): ids from stored state are a moment in time. Meeting-note chunks pass through
 * (their gate and final gate cover them).
 */
async function rereadKnowledgeChunks(
  deps: TurnDeps,
  input: TurnInput,
  chunks: ReadonlyArray<RetrievedChunk>
): Promise<Array<RetrievedChunk>> {
  const documents = chunks.filter((chunk) => chunk.kind === 'knowledge');
  if (documents.length === 0) return [...chunks];
  const reread = await rereadDocumentChunks(
    deps,
    input,
    [...new Set(documents.map((chunk) => chunk.sourceId))],
    documents
  );
  const byId = new Map(reread.map((chunk) => [chunk.chunkId, chunk]));
  return chunks.flatMap((chunk) => {
    if (chunk.kind !== 'knowledge') return [chunk];
    const fresh = byId.get(chunk.chunkId);
    return fresh ? [fresh] : [];
  });
}

/** What a planned search abstains with. Scoped searches never broaden (M7). */
function plannedAbstention(
  outcome: TurnOutcome,
  context: PlanContext,
  refs: ReadonlyArray<Referent>,
  retrieved: Retrieved | null,
  outOfScope: boolean
): Generator<StreamEvent, TurnOutcome> {
  if (refs.length > 0) {
    outcome.abstained = true;
    outcome.metrics.scopedNoBroaden = true;
    if (context.notesSeen && refs.every((ref) => ref.role === 'cited')) {
      outcome.metrics.clarified = true;
      return fixed(outcome, POINT_CLARIFY_REPLY);
    }
    return fixed(outcome, SCOPED_ABSTAIN_REPLY);
  }
  if (outOfScope) return fixed(outcome, OUT_OF_SCOPE_REPLY);
  outcome.abstained = true;
  if (!retrieved) return fixed(outcome, abstentionAnswer([]));
  drawsOn(outcome, documentChunks(retrieved));
  return fixed(outcome, abstentionAnswer(documentTitles(retrieved)));
}

/**
 * Function words a rewrite may add without adding content (R8). Polarity is content (review r3
 * B6): "no", "not", "never" and "without" (and the "not" of "n't") must be grounded, and only by
 * the user's own words (review r4 B6, `NEGATIONS`).
 */
const GROUNDING_STOP_WORDS = new Set(
  (
    'a an the and or but if then than so of to in on at by for with from into about as is are was ' +
    'were be been being do does did done have has had can could will would shall should may might ' +
    'must it its this that these those there here what which who whom whose when where why how ' +
    'i me my we our you your he she they them their his her any all each every some more most ' +
    'other such only also just very much many get gets got please tell give show explain ' +
    'say said says one ones ' +
    // PR4 live run 2: the request nouns of "tell/give/explain" carry no fact either.
    'detail details information info specifics elaborate describe'
  ).split(' ')
);

/**
 * PR4 live run 2: number words fold to numerals on both sides ("the second point" grounds "point
 * 2" and "2nd"; "four week" grounds "4 weeks"). "one" stays a function word (above).
 */
const NUMBER_WORDS: Readonly<Record<string, string>> = {
  first: '1',
  second: '2',
  third: '3',
  fourth: '4',
  fifth: '5',
  sixth: '6',
  seventh: '7',
  eighth: '8',
  ninth: '9',
  tenth: '10',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  ten: '10',
  eleven: '11',
  twelve: '12',
};

/**
 * One token's grounding form, the same on both sides (PR4 live run 2): a number word or ordinal
 * ("2nd") is its numeral. Review r4 B6: nothing else is folded; plurals are not (a plural and its
 * singular are different words to R8: "partners" does not ground "partner").
 */
function groundingForm(token: string): string {
  return NUMBER_WORDS[token] ?? /^(\d+)(?:st|nd|rd|th)$/.exec(token)?.[1] ?? token;
}

/**
 * Clitics after an apostrophe (straight or curly) carry no fact: a possessive or contraction
 * ("Rivera's", "it's", "we'll", "I'm", "they're", "I've", "she'd") keeps its word. A negative
 * contraction keeps its polarity (review r3 B6): "doesn't" → "does not", "can't"/"cannot" →
 * "can not", "won't" → "will not", and "not" must then be grounded.
 */
function withoutClitics(text: string): string {
  return foldNegations(text).replace(/(?<=[\p{L}\p{N}])'(?:s|re|ve|ll|d|m)\b/gu, '');
}

function contentWords(text: string): Set<string> {
  const tokens =
    withoutClitics(text.normalize('NFKC').toLowerCase()).match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(tokens.filter((token) => !GROUNDING_STOP_WORDS.has(token)).map(groundingForm));
}

/*
 * Review r4 B6, r5: polarity. A negator in the rewrite (the closed class `NEGATORS`: not, no,
 * never, neither, nor, none, nobody, nothing, nowhere, without, cannot; "n't" reads as "not") is
 * grounded only by the user's own words (this question or an earlier one), never by a source
 * body: a body's "Do not edit it" can't turn "Publish the roster" into "Don't publish".
 */

/** What one answer prompt showed, split by who wrote it (review r4 B6). */
export interface GroundingText {
  /** The user's words: this turn's question and the earlier questions, as shown. */
  questions: ReadonlyArray<string>;
  /** Source bodies (never titles). */
  bodies: ReadonlyArray<string>;
}

/**
 * R8's check, shared by the engine and the eval (review r1 B4; review r4 B6, owner decision
 * 2026-12-13: fail-closed simple rules): the content words of `rewrite` not found as they are in
 * what the prompt showed, after only clitic splitting and number folding. A negation must be in
 * the user's questions.
 */
export function ungroundedWords(rewrite: string, shown: GroundingText): Array<string> {
  const asked = contentWords(shown.questions.join('\n'));
  const available = new Set([...asked, ...contentWords(shown.bodies.join('\n'))]);
  return [...contentWords(rewrite)].filter((word) =>
    NEGATORS.has(word)
      ? !asked.has(word)
      : !available.has(word) && !groundsByBase(inflectionBase(word), available)
  );
}

/**
 * Owner (2026-12-13, after the live run; review r6 B3): a one-way inflection fold with exactly
 * ONE candidate base, fail closed. A REWRITE word ending in "-ing" or "-ed" loses the suffix, and:
 * - a doubled final consonant is undone ("planned" → "plan", "stripped" → "strip");
 * - else a stem ending consonant-vowel-consonant (one vowel before one final consonant, the final
 *   consonant not w/x/y) takes "e" ("stored" → "store", "striped" → "stripe");
 * - else the stem is the base ("booking" → "book").
 * The stem and the base both need at least 4 letters, and only that base may ground the word:
 * "striped" is never grounded by "strip"; "opened" ("opene") is not grounded by "open", nor
 * "hoped" (stem "hop") by "hope", nor "moped" by "mope" (accepted, fail closed). Shown words
 * are never shortened or folded ("booking" in a body does not ground "book"), and nothing else
 * folds (no "-s"/"-es": "news" never grounds "new").
 */
export function inflectionBase(word: string): string | null {
  const stem = /^(\p{L}+?)(?:ing|ed)$/u.exec(word)?.[1];
  // Re-check r6: the stem itself (before any "e" or undoubling) needs 4+ letters too, so "moped"
  // (stem "mop") never folds to "mope".
  if (!stem || stem.length < 4) return null;
  const base = /([^aeiou])\1$/.test(stem)
    ? stem.slice(0, -1)
    : /[^aeiou][aeiou][^aeiouwxy]$/.test(stem)
      ? `${stem}e`
      : stem;
  return base.length >= 4 ? base : null;
}

function groundsByBase(base: string | null, available: ReadonlySet<string>): boolean {
  return base !== null && available.has(base);
}

/**
 * R8 (review r2, final pass; unconditional since 2026-12-13): the planner's rewrite may resolve a
 * reference ("the second point") but must add no fact or token of its own. It reads the prompt in
 * its rendered form (`prepareAnswerPrompt`: the capped, neutralized rewrite; neutralized,
 * truncated titles; neutralized bodies; the questions as shown), the same strings
 * `renderAnswerPrompt` concatenates. Every content word of the rewrite (case-folded, function
 * words ignored) must be in the shown questions, or in a shown source's text. Nothing is
 * transformed after this check.
 *
 * Titles never ground (live run 3): a title can carry an instruction (C1), and the planner reads
 * the titles of the items it was shown; a rewrite that copied title words would otherwise count as
 * grounded the moment that document is retrieved, and ride into `<rewritten_request>` (the user's
 * resolved request) instead of staying in the data-framed `title` attribute.
 */
export function rewriteGrounded(prepared: PreparedAnswerPrompt): boolean {
  if (!prepared.rewrite) return true;
  const shown: GroundingText = {
    questions: [prepared.question, ...prepared.history],
    bodies: prepared.sources.map((source) => source.text),
  };
  return ungroundedWords(prepared.rewrite, shown).length === 0;
}

/**
 * The answer prompt of a planned step. The rewrite rides along, framed as data, only when it is
 * grounded (R8), whatever the planner was shown: otherwise it stays a retrieval query, and the
 * trace records that (a boolean, no text).
 */
function answerMessages(
  input: TurnInput,
  outcome: TurnOutcome,
  context: PlanContext,
  sources: Array<ContextSource>,
  instruction?: string
): ChatMessages {
  const prepared = prepareAnswerPrompt({
    question: input.question,
    sources,
    history: input.history,
    ...(context.rewrite ? { rewrite: context.rewrite } : {}),
    ...(instruction ? { instruction } : {}),
  });
  // R8 for every rewrite (user, 2026-12-13: equal treatment of documents and notes, faithfulness
  // to sources). This reverses PR3 C1 option b: document titles alone no longer let a rewrite ride.
  if (prepared.rewrite && !rewriteGrounded(prepared)) {
    outcome.metrics.rewriteUngrounded = true;
    return renderAnswerPrompt({ ...prepared, rewrite: null });
  }
  return renderAnswerPrompt(prepared);
}

/**
 * `answer` (and `out_of_scope`): with refs, one search restricted to those sources, and no
 * broadening (M7); without, an unscoped search with no carry (a topic switch). `sourceKinds`
 * filters before selection.
 */
async function* plannedLookup(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  context: PlanContext,
  refs: ReadonlyArray<Referent>,
  outOfScope: boolean
): AsyncGenerator<StreamEvent, TurnOutcome> {
  ran(outcome, 'answer');
  yield { type: 'status', phase: 'searching', label: 'Searching documents' };
  // §13 rule 3, M1: the planner's rewrite is the query; reading it records its provenance, even
  // if R8 later keeps it out of the answer prompt.
  const { standaloneQuery: query, noteDerived, fromPlanner } = context.text.read(outcome);
  const ids = new Set(refs.map((ref) => ref.sourceId.toLowerCase()));
  // S1: text written after meeting-note input is sent once, never retried.
  const embedding = await deps.embed(
    query,
    input.signal,
    noteDerived ? { noRetry: true } : undefined
  );
  throwIfAborted(input.signal);
  const hits = await deps.search({
    embedding,
    queryText: query,
    scope: deps.scope,
    ...(ids.size > 0 ? { sourceIds: [...ids] } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  throwIfAborted(input.signal);
  outcome.metrics.candidates = hits.length;
  const inScope = ids.size > 0 ? hits.filter((hit) => ids.has(hit.sourceId.toLowerCase())) : hits;
  const kept = keepKinds(inScope, context.plan.sourceKinds, deps.scope);
  const retrieved = yield* selectAndGate(
    deps,
    input,
    outcome,
    selectLookupChunks(dropWeakNoteChunks(kept))
  );
  if (!usable(retrieved)) {
    return yield* plannedAbstention(outcome, context, refs, retrieved, outOfScope);
  }
  if (outOfScope) {
    outcome.intent = 'lookup';
    outcome.metrics.scopeOverridden = true;
  }
  const charged = await chargeBsbLimit(deps, input, outcome, retrieved.chunks);
  const rechecked = await recheckAfterQuota(deps, input, outcome, charged);
  throwIfAborted(input.signal);
  const chunks = ids.size > 0 ? await rereadKnowledgeChunks(deps, input, rechecked) : rechecked;
  outcome.metrics.selected = chunks.length;
  if (chunks.length === 0 || shouldAbstain(chunks)) {
    return yield* plannedAbstention(outcome, context, refs, ids.size > 0 ? null : retrieved, false);
  }
  const sources = toContextSources(chunks);
  return yield* answerFromSources(
    deps,
    input,
    outcome,
    sources,
    answerMessages(input, outcome, { ...context, rewrite: fromPlanner ? query : null }, sources),
    null,
    WITHHELD_REPLY,
    subjectState('answer', [])
  );
}

interface CompareSide {
  query: string;
  sourceId?: string;
  /** S1: the query is planner text written after meeting-note input (sent once). */
  noRetry?: boolean;
}

function distinctRefSides(refs: ReadonlyArray<Referent>): number {
  return new Set(refs.map((ref) => `${ref.kind}:${ref.sourceId.toLowerCase()}`)).size;
}

/**
 * S1 (review r1): the sides a compare will actually search, after resolving refs: one per distinct
 * source (two labels for the same source are one side), then one per distinct subquery. Built
 * from text already read (stamped); `distinctRefSides` + `text.distinctSubqueries` counts the
 * same sides without reading it.
 */
function compareSides(
  text: { standaloneQuery: string; subqueries: ReadonlyArray<string>; noteDerived: boolean },
  refs: ReadonlyArray<Referent>
): Array<CompareSide> {
  const query = text.standaloneQuery;
  const once = text.noteDerived ? { noRetry: true } : {};
  const sides = new Map<string, CompareSide>();
  for (const ref of refs) {
    const sourceId = ref.sourceId.toLowerCase();
    sides.set(`${ref.kind}:${sourceId}`, { query, sourceId, ...once });
  }
  for (const subquery of text.subqueries) {
    sides.set(`q:${subquery.toLowerCase()}`, { query: subquery, ...once });
  }
  return [...sides.values()];
}

/**
 * `compare`: one search per side (a ref's search restricted to that source, a subquery's
 * unscoped); then the compare selection (D9). The caller checked there are at least two sides.
 */
async function* plannedCompare(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  context: PlanContext,
  refs: ReadonlyArray<Referent>
): AsyncGenerator<StreamEvent, TurnOutcome> {
  ran(outcome, 'compare');
  yield { type: 'status', phase: 'searching', label: 'Searching documents' };
  // §13 rule 3, M1: every side's query is the planner's rewrite or one of its subqueries; reading
  // them records their provenance.
  const text = context.text.read(outcome);
  const sides = compareSides(text, refs);
  const lists = await searchSides(deps, input, sides);
  outcome.metrics.candidates = lists.reduce((sum, list) => sum + list.length, 0);
  const perSide = lists.map((list, index) => {
    const sourceId = sides[index]?.sourceId;
    const scoped = sourceId ? list.filter((hit) => hit.sourceId.toLowerCase() === sourceId) : list;
    return dropWeakNoteChunks(keepKinds(scoped, context.plan.sourceKinds, deps.scope));
  });
  const retrieved = yield* selectAndGate(deps, input, outcome, selectCompareChunks(perSide));
  const allScoped = sides.every((side) => side.sourceId);
  if (!usable(retrieved)) {
    return yield* plannedAbstention(outcome, context, allScoped ? refs : [], retrieved, false);
  }
  const charged = await chargeBsbLimit(deps, input, outcome, retrieved.chunks);
  const rechecked = await recheckAfterQuota(deps, input, outcome, charged);
  throwIfAborted(input.signal);
  const chunks = refs.length > 0 ? await rereadKnowledgeChunks(deps, input, rechecked) : rechecked;
  outcome.metrics.selected = chunks.length;
  if (chunks.length === 0 || shouldAbstain(chunks)) {
    return yield* plannedAbstention(outcome, context, allScoped ? refs : [], null, false);
  }
  const sources = toContextSources(chunks);
  return yield* answerFromSources(
    deps,
    input,
    outcome,
    sources,
    answerMessages(
      input,
      outcome,
      { ...context, rewrite: text.standaloneQuery },
      sources,
      COMPARE_INSTRUCTION
    ),
    null,
    WITHHELD_REPLY,
    subjectState(
      'compare',
      sources.map((source) => stateRef(source.kind, source.sourceId))
    )
  );
}

/**
 * PR4 live run 2, review r3 B1: a planner `catalog` for a message that isn't catalog-shaped is
 * rejected before ANY of the planner's scope applies: the turn runs as `answer` with no refs, only
 * the caller-derived kinds (`requestedKinds` of their words, else any) and the caller's own words
 * as the query; nothing of the rejected plan (refs, `sourceKinds`, rewrite) steers it. A planner
 * steered by an injected title can't turn a question into the inventory, or steer its search.
 * Review r4 B1: every such catalog, whatever its confidence (a low-confidence one would otherwise
 * reach the low-confidence rule with its own scope still applied).
 */
function coerceCatalog(input: TurnInput, context: PlanContext): PlanContext | null {
  const { plan } = context;
  if (plan.action !== 'catalog') return null;
  if (catalogRendering(input.question, plannedTopic(input)) !== 'answer') return null;
  return {
    ...context,
    plan: {
      ...plan,
      action: 'answer',
      refs: [],
      sourceKinds: requestedKinds(input.question) ?? 'any',
    },
    text: PlannerText.callerOnly(input.question),
  };
}

/** The action to run and the referents it points at, after the low-confidence rule. */
function resolveAction(
  input: TurnInput,
  context: PlanContext
): { action: PlannerAction; refs: Array<Referent>; pending: boolean } {
  const { plan } = context;
  const pending = context.list !== null && context.options.length > 0;
  const refs = plan.refs.flatMap((label) => {
    const referent = context.byLabel.get(label);
    return referent ? [referent] : [];
  });
  // A bare collection request is the inventory whatever the plan says (B4; review r5).
  if (isBareCollectionRequest(input.question)) return { action: 'catalog', refs: [], pending };
  // Criterion 11: unsure → re-list when a list is pending, else search everything.
  if (plan.confidence === 'low') {
    return { action: pending ? 'clarify' : 'answer', refs: [], pending };
  }
  return { action: plan.action, refs, pending };
}

/**
 * C1, B3 (review r1): whether a catalog turn is the inventory or a topic view, and its topic, come
 * from the caller's own words (the rules), never from the planner.
 */
function plannedTopic(input: TurnInput): string | undefined {
  const rules = classifyByRules({ question: input.question, history: [] });
  return rules.intent === 'catalog' ? rules.subqueries?.[0] : undefined;
}

/**
 * `summarize`: one ref → that source directly (an option at its shown snapshot); no ref → today's
 * title resolution over the caller's own words; nothing found → a lookup. S3 (review r1): the
 * model can't name a source; a conversational reference resolves only through the label map.
 */
async function* plannedSummary(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  context: PlanContext,
  referent: Referent | undefined
): AsyncGenerator<StreamEvent, TurnOutcome> {
  if (referent) {
    const option = optionFor(context, referent);
    if (referent.kind === 'bsb' && option && !option.snapshot) {
      return yield* fixed(outcome, NOT_AVAILABLE_REPLY);
    }
    return yield* summarizeTarget(
      deps,
      input,
      outcome,
      targetFromRef(option ?? { kind: referent.kind, sourceId: referent.sourceId }),
      input.question
    );
  }
  const title = classifyByRules({ question: input.question, history: [] }).targetTitle;
  if (title) {
    const intent: IntentResult = {
      intent: 'summarize',
      standaloneQuery: input.question,
      subqueries: [],
      source: 'model',
      targetTitle: title,
    };
    const summarized = yield* summarizeTurn(deps, input, intent, outcome);
    if (summarized) return summarized;
  }
  outcome.intent = 'lookup';
  return yield* plannedLookup(deps, input, outcome, context, [], false);
}

/**
 * The execution map (plan §4.4). The plan only chooses among fixed steps; every step retrieves
 * and gates this turn's sources itself; the model's text carries its provenance (§13 rule 3).
 */
/**
 * S2 (review r1): a documents-only plan runs with meeting notes out of scope for the whole turn:
 * retrieval (so notes can't take the search's slots), title resolution, the topic view, and every
 * option a step may pick or re-list. No note reaches the gate, the quota or a prompt.
 */
function documentsOnlyTurn(
  deps: TurnDeps,
  context: PlanContext
): { deps: TurnDeps; context: PlanContext } {
  if (context.plan.sourceKinds !== 'documents') return { deps, context };
  const isDocument = (referent: Referent) => referent.kind === 'knowledge';
  return {
    deps: { ...deps, scope: { ...deps.scope, includeBsb: false } },
    context: {
      ...context,
      byLabel: new Map([...context.byLabel].filter(([, referent]) => isDocument(referent))),
      options: context.options.filter(isDocument),
    },
  };
}

/** `compare` with fewer than two real sides asks which (S1); it never fills a side itself. */
async function* plannedCompareOrClarify(
  deps: TurnDeps,
  input: TurnInput,
  outcome: TurnOutcome,
  context: PlanContext,
  refs: ReadonlyArray<Referent>,
  pending: boolean
): AsyncGenerator<StreamEvent, TurnOutcome> {
  // Counted without reading the text: a compare that ends in a question stays structure-only.
  if (distinctRefSides(refs) + context.text.distinctSubqueries >= 2) {
    return yield* plannedCompare(deps, input, outcome, context, refs);
  }
  const list = context.list;
  if (pending && list) return yield* clarifyTurn(deps, input, outcome, { ...context, list });
  outcome.metrics.clarified = true;
  return yield* fixed(outcome, COMPARE_CLARIFY_REPLY);
}

async function* executePlan(
  baseDeps: TurnDeps,
  input: TurnInput,
  baseContext: PlanContext,
  outcome: TurnOutcome
): AsyncGenerator<StreamEvent, TurnOutcome> {
  // B1 (review r1): an accepted plan shaped this turn after the model read these inputs, so the
  // turn is stamped at the highest level among them, whatever text is used and whatever runs
  // (the delegated performance turn included).
  drawsOn(
    outcome,
    baseContext.levels.map((level) => ({ kind: 'knowledge', accessLevel: level }))
  );
  // PR4 r1 B2: after a replayed meeting-note answer, the plan's structure (action, refs, kinds)
  // can carry what the note said too, so running it, whatever the action, stamps the turn with
  // every replayed note snapshot. (Note titles alone keep PR3's rule: structure from a list the
  // user was already shown stays unstamped; their text is stamped when read.) S3: likewise a
  // replayed answer that drew on documents makes this turn a document-input turn.
  stamp(outcome, baseContext.replayNotes);
  if (baseContext.replayDocuments) outcome.documentInput = true;
  // Review r3 B1: a rejected catalog is replaced before any planner scope applies.
  const coerced = coerceCatalog(input, baseContext);
  const planned = coerced ?? baseContext;
  outcome.metrics.catalogCoerced = coerced !== null;
  outcome.metrics.admittedKinds = planned.plan.sourceKinds;
  const { deps, context } = documentsOnlyTurn(baseDeps, planned);
  const { action, refs, pending } = resolveAction(input, context);
  outcome.intent = intentForAction(action, context);
  const list = context.list;

  switch (action) {
    case 'chitchat':
      return yield* fixed(outcome, CHITCHAT_REPLY);
    case 'performance':
      // §13 rule 3: this path can't carry meeting-note refs (the route stores a reflection
      // pointer), so it stays structure-only: the delegated turn gets the caller's message and
      // none of the planner's text. A plan made after a replayed note answer never gets here
      // (B2: `decideIntent` routes it by the caller's words instead).
      ran(outcome, 'delegated');
      return { ...outcome, status: 'delegated' };
    case 'catalog':
      return yield* catalogTurn(deps, input, outcome, plannedTopic(input));
    case 'clarify':
      if (pending && list) return yield* clarifyTurn(deps, input, outcome, { ...context, list });
      outcome.intent = 'lookup';
      return yield* plannedLookup(deps, input, outcome, context, [], false);
    case 'pick': {
      const option = refs[0] ? optionFor(context, refs[0]) : null;
      if (option && list) {
        return yield* runPick(deps, input, outcome, option, list, input.question);
      }
      return yield* fixed(outcome, NOT_AVAILABLE_REPLY);
    }
    case 'summarize': {
      // Live run 3: after a list that asked "Which one should I summarize?", the planner prompt
      // allows `pick` (planner.ts:165) and `summarize` with that option's label (planner.ts:166)
      // for the same choice. Run it as the pick: the list's request and origin, never the bare
      // follow-up ("the follow-up one") as the summary's request.
      const option = refs[0] ? optionFor(context, refs[0]) : null;
      if (option && list?.pending === 'summarize') {
        return yield* runPick(deps, input, outcome, option, list, input.question);
      }
      return yield* plannedSummary(deps, input, outcome, context, refs[0]);
    }
    case 'compare':
      return yield* plannedCompareOrClarify(deps, input, outcome, context, refs, pending);
    case 'out_of_scope':
      return yield* plannedLookup(deps, input, outcome, context, [], true);
    default:
      return yield* plannedLookup(deps, input, outcome, context, refs, false);
  }
}

/**
 * Decides how this turn runs: the planner on a follow-up (when configured), else the intent call.
 * A planner failure falls back to the rules with no second model call; only the caller's abort
 * throws (the turn stops).
 */
async function* decideIntent(
  deps: TurnDeps,
  input: TurnInput,
  metrics: PlanMetrics
): AsyncGenerator<StreamEvent, { intent: IntentResult; planning: Planning | null }> {
  let planning: Planning | null = null;
  if (input.history.length > 0 && deps.plannerCall) {
    try {
      planning = yield* planFollowUp(deps, input, deps.plannerCall, metrics);
    } catch (error) {
      if (input.signal?.aborted) throw error;
      logSafeError('unified_rag', 'plan', error);
      planning = { type: 'fallback', reason: 'error' };
    }
  }
  if (
    planning?.type === 'plan' &&
    planning.context.plan.action === 'performance' &&
    planning.context.replayNotes.length > 0
  ) {
    // PR4 r1 B2: delegation can't carry the replayed notes' refs, so a performance plan made
    // after a replayed meeting-note answer is not run; the caller's own words decide (rules).
    planning = { type: 'fallback', reason: 'note_replay' };
  }
  if (planning?.type === 'plan') {
    const { plan } = planning.context;
    Object.assign(metrics, {
      planSource: 'model',
      planAction: plan.action,
      planConfidence: plan.confidence,
      planRefs: plan.refs.length,
    });
    return { intent: intentFromPlan(input, planning.context), planning };
  }
  if (planning?.type === 'fallback') {
    Object.assign(metrics, { planSource: 'fallback', planFallback: planning.reason });
    return { intent: rulesIntent(input), planning };
  }
  const intent = await classifyIntent(
    { question: input.question, history: input.history, scopeHint: input.scopeHint ?? null },
    deps.intentCall,
    input.signal
  );
  return { intent, planning: null };
}

/**
 * The source kinds a stored turn used (`context_used`), which later turns read to decide whether
 * its answer may be replayed under a kind restriction. PR4 r1 S3: a turn whose planner read
 * document input (a document title or an answer that drew on documents) counts as using documents
 * even when it retrieved only notes, so a notes-only request never replays it as notes-only. A
 * turn that stores a note ref counts as using notes, which covers any note input the planner read
 * (B2 stamps it).
 */
export function contextUsed(
  outcome: Pick<TurnOutcome, 'sources' | 'bsbRefs' | 'documentInput'>
): 'knowledge' | 'bsb' | 'combined' {
  const usesBsb = outcome.bsbRefs.length > 0;
  const usesKnowledge =
    outcome.documentInput === true || outcome.sources.some((source) => source.kind === 'knowledge');
  if (usesBsb && usesKnowledge) return 'combined';
  return usesBsb ? 'bsb' : 'knowledge';
}

/**
 * §13 rule 3, M2, PR4 r1 B3: merges the provenance into the stored refs (one per note, the older
 * snapshot kept). Backstop for a conflict no earlier check caught: the stored answer is the
 * withheld reply with no citation and a fixed state, so persist stores only the older dependency
 * and redacts the turn rather than raising on a citation that doesn't match its ref.
 */
export function reconcileProvenance(ran: TurnOutcome): TurnOutcome {
  const bsbRefs = mergeProvenance(ran.bsbRefs, ran.provenanceRefs);
  const provenanceNotes = new Set(ran.provenanceRefs.map((ref) => ref.sourceId.toLowerCase())).size;
  const metrics = { ...ran.metrics, provenanceNotes };
  if (ran.metrics.provenanceConflict || !provenanceConflict(ran.provenanceRefs, ran.bsbRefs)) {
    return { ...ran, bsbRefs, metrics };
  }
  return {
    ...ran,
    bsbRefs,
    text: ran.status === 'complete' ? WITHHELD_REPLY : ran.text,
    citations: [],
    valid: [],
    removed: [],
    removedCount: 0,
    markerCount: 0,
    turnState: FIXED_TURN_STATE,
    metrics: { ...metrics, provenanceConflict: true },
  };
}

/**
 * Runs one turn, then settles its stored state: none unless the turn completed (errors, aborts,
 * delegation), and meeting-note refs only where the answer records the note (C3).
 */
export async function* runRagTurn(
  deps: TurnDeps,
  input: TurnInput
): AsyncGenerator<StreamEvent, TurnOutcome> {
  const ran = yield* runTurn(deps, input);
  // §13 rule 3, M2: the planner's provenance joins the stored refs once, here, after every path
  // has set the refs it used, and before the state is checked against them (C3).
  const outcome = reconcileProvenance(ran);
  const loaded = input.conversation?.metrics;
  const settled = stateForRefs(
    outcome.status === 'complete' ? outcome.turnState : null,
    outcome.bsbRefs
  );
  const referentsDropped: TurnOutcome['metrics']['referentsDropped'] = {};
  addDrops(referentsDropped, loaded?.dropped ?? {});
  addDrops(referentsDropped, outcome.metrics.referentsDropped);
  if (settled.filtered > 0) referentsDropped.state_filtered = settled.filtered;
  return {
    ...outcome,
    turnState: settled.state,
    metrics: {
      ...outcome.metrics,
      referentsDropped,
      stateMissing: loaded?.stateMissing ?? 0,
      stateReadFailed: loaded?.stateReadFailed ?? false,
    },
  };
}

async function* runTurn(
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

  // C2: a bare pick is decided on the message alone, before the intent call (which it skips).
  const pick = matchOptionPick(input.question, input.conversation?.list ?? null);
  if (pick) {
    const outcome = emptyOutcome({
      intent: 'lookup',
      standaloneQuery: input.question,
      subqueries: [],
      source: 'rules',
    });
    try {
      throwIfAborted(input.signal);
      return yield* pickTurn(deps, input, pick, outcome);
    } catch (error) {
      return yield* turnFailed(input, outcome, error);
    }
  }

  // PR4 r2 X3: a confident rules greeting or thanks ("thanks", "hi there") is a fixed reply
  // decided on the message alone, before the planner: no earlier answer is replayed or re-gated,
  // nothing is stamped, and no model is called. Bare picks are decided above, unchanged.
  const greeting = classifyByRules({ question: input.question, history: [] });
  if (greeting.intent === 'chitchat' && greeting.confident) {
    const outcome = emptyOutcome({
      intent: 'chitchat',
      standaloneQuery: input.question,
      subqueries: [],
      source: 'rules',
    });
    if (input.history.length > 0) outcome.metrics.planSource = 'shortcut';
    return yield* fixed(outcome, CHITCHAT_REPLY);
  }

  // R2, §13 rule 4: explicit documents-only or notes-only words bind the turn's scope before the
  // planner or the rules path.
  const turnDeps = restrictedDeps(deps, requestedKinds(input.question));
  let intent: IntentResult;
  let planning: Planning | null;
  const planMetrics: PlanMetrics = {
    planSource: input.history.length > 0 ? 'rules' : 'none',
    planAction: null,
    planConfidence: null,
    planRefs: 0,
    planFallback: null,
    referentsOffered: 0,
    replayedAnswers: 0,
    replayedNoteAnswers: 0,
    referentsDropped: {},
  };
  try {
    ({ intent, planning } = yield* decideIntent(turnDeps, input, planMetrics));
  } catch {
    // B3: cancelled during classification or planning. Stop; never fall back and carry on.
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
  const { referentsDropped, ...planFields } = planMetrics;
  Object.assign(outcome.metrics, planFields);
  addDrops(outcome.metrics.referentsDropped, referentsDropped);

  try {
    throwIfAborted(input.signal);
    if (planning?.type === 'plan') {
      outcome.replayedNotes = [...planning.context.replayNotes];
      return yield* executePlan(turnDeps, input, planning.context, outcome);
    }
    switch (intent.intent) {
      case 'chitchat':
        return yield* fixed(outcome, CHITCHAT_REPLY);
      case 'out_of_scope':
        // The scope verdict depends on what is indexed, which the classifier can't see: search
        // first, and reply out of scope only when nothing meets the evidence line (D5).
        break;
      case 'performance':
        ran(outcome, 'delegated');
        return { ...outcome, status: 'delegated' };
      case 'catalog':
        return yield* catalogTurn(turnDeps, input, outcome, intent.subqueries[0]);
      case 'summarize': {
        const summarized = yield* summarizeTurn(turnDeps, input, intent, outcome);
        if (summarized) return summarized;
        break; // No target named or found: answer it as a lookup.
      }
      default:
        break;
    }

    return yield* lookupTurn(turnDeps, input, intent, outcome);
  } catch (error) {
    return yield* turnFailed(input, outcome, error);
  }
}

/**
 * Retrieval, catalog or gate failures: a fixed error frame, never the upstream text. The log
 * keeps the class and database code only, so production says which step failed.
 */
function turnFailed(
  input: TurnInput,
  outcome: TurnOutcome,
  error: unknown
): Generator<StreamEvent, TurnOutcome> {
  return (function* () {
    const aborted = input.signal?.aborted === true;
    if (!aborted) logSafeError('unified_rag', `turn ${outcome.intent}`, error);
    yield streamErrorEvent(aborted ? 'aborted' : 'unavailable');
    // No final answer text or state on error (S1): nothing partial is persisted or cited.
    return {
      ...outcome,
      status: aborted ? ('aborted' as const) : ('error' as const),
      text: '',
      valid: [],
      citations: [],
      bsbRefs: [],
      turnState: null,
    };
  })();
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
    'rag.plan_source': outcome.metrics.planSource,
    'rag.plan_refs': outcome.metrics.planRefs,
    'rag.referents_offered': outcome.metrics.referentsOffered,
    'rag.replayed_answers': outcome.metrics.replayedAnswers,
    'rag.replayed_note_answers': outcome.metrics.replayedNoteAnswers,
    'rag.planner_text_used': outcome.metrics.plannerTextUsed,
    'rag.provenance_notes': outcome.metrics.provenanceNotes,
    'rag.provenance_conflict': outcome.metrics.provenanceConflict ?? false,
    'rag.document_input': outcome.documentInput ?? false,
    'rag.clarified': outcome.metrics.clarified,
    'rag.scoped_no_broaden': outcome.metrics.scopedNoBroaden,
    'rag.rewrite_ungrounded': outcome.metrics.rewriteUngrounded,
    'rag.catalog_coerced': outcome.metrics.catalogCoerced,
    'rag.executed_action': outcome.metrics.executedAction ?? 'none',
    'rag.admitted_kinds': outcome.metrics.admittedKinds ?? 'none',
    'rag.state_missing': outcome.metrics.stateMissing,
    'rag.state_read_failed': outcome.metrics.stateReadFailed,
    'rag.turn_state': outcome.turnState?.shape ?? 'none',
    'gen_ai.usage.input_tokens': outcome.usage.inputTokens,
    'gen_ai.usage.output_tokens': outcome.usage.outputTokens,
  };
  if (outcome.model) attributes['gen_ai.request.model'] = outcome.model;
  for (const [reason, count] of Object.entries(outcome.metrics.bsbDropped)) {
    if (typeof count === 'number') attributes[`rag.bsb_dropped.${reason}`] = count;
  }
  if (outcome.metrics.pickMiss) attributes['rag.pick_miss'] = outcome.metrics.pickMiss;
  if (outcome.metrics.planAction) attributes['rag.plan_action'] = outcome.metrics.planAction;
  if (outcome.metrics.planConfidence) {
    attributes['rag.plan_confidence'] = outcome.metrics.planConfidence;
  }
  if (outcome.metrics.planFallback) attributes['rag.plan_fallback'] = outcome.metrics.planFallback;
  for (const [reason, count] of Object.entries(outcome.metrics.referentsDropped)) {
    if (typeof count === 'number') attributes[`rag.referents_dropped.${reason}`] = count;
  }
  return attributes;
}
