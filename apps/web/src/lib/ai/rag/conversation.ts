import 'server-only';
import { isSameInstant } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { BSB_LIVE_MAX_NOTES, type BsbLiveDeps, type GateFailure, gateBsbNotes } from './bsb-live';
import type { LiveNote } from './bsb-live';
import { logDbError } from './persist';
import type { RetrievalScope } from './scope';
import type { RagSourceKind } from './types';

/**
 * Multi-turn conversation state (plan `docs/features/unified-rag-multiturn/plan.md` §4.1–§4.3, as
 * amended by §12 C2–C4).
 *
 * Each v2 answer stores a small text-free `TurnState` (enums and UUIDs only; the database
 * validator `unified_rag_turn_state_is_valid` admits nothing else): the options a turn listed in
 * display order, the subject it summarized or compared, what picking an option does, and the turn
 * whose question is the pending request. A later turn reads it back through
 * `read_unified_turn_state` (service role, for the verified user, masked when redacted) and turns
 * it into a `ConversationState`. Titles and answer text are never stored in the state; a title
 * reaches a model only through `regateReferents` (PR3's planner), after the full gate.
 */

// ---------------------------------------------------------------------------
// The stored state
// ---------------------------------------------------------------------------

/** The database's UUID form (lowercase, any version), so a state the TS accepts the SQL accepts. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const TURN_STATE_MAX_OPTIONS = 8;
export const TURN_STATE_MAX_SUBJECT = 4;

const stateRefSchema = z
  .object({
    kind: z.enum(['knowledge', 'bsb']),
    sourceId: z.string().regex(UUID_PATTERN),
  })
  .strict();

export type StateRef = z.infer<typeof stateRefSchema>;

export type TurnShape = 'options' | 'topic' | 'answer' | 'summary' | 'compare' | 'fixed';
export type PendingAction = 'summarize' | 'lookup';

/**
 * Mirrors `unified_rag_turn_state_is_valid` (migration 20261212000006): whitelisted keys, enums,
 * lowercase UUIDs, options ≤ 8 and subject ≤ 4, and options or a pending action only on a list
 * turn (`options`, `topic`).
 */
export const turnStateSchema = z
  .object({
    v: z.literal(1),
    shape: z.enum(['options', 'topic', 'answer', 'summary', 'compare', 'fixed']),
    pending: z.enum(['summarize', 'lookup']).nullable(),
    options: z.array(stateRefSchema).max(TURN_STATE_MAX_OPTIONS),
    subject: z.array(stateRefSchema).max(TURN_STATE_MAX_SUBJECT),
    origin: z.string().regex(UUID_PATTERN).optional(),
  })
  .strict()
  .refine(
    (state) =>
      state.shape === 'options' ||
      state.shape === 'topic' ||
      (state.pending === null && state.options.length === 0),
    { message: 'options belong to a list turn' }
  );

export type TurnState = z.infer<typeof turnStateSchema>;

/** The state of a server-written reply that leaves nothing to refer back to. */
export const FIXED_TURN_STATE: TurnState = Object.freeze({
  v: 1,
  shape: 'fixed',
  pending: null,
  options: [],
  subject: [],
}) as TurnState;

/** A ref in the stored form: lowercase id, `kind` and `sourceId` only. */
export function stateRef(kind: RagSourceKind, sourceId: string): StateRef {
  return { kind, sourceId: sourceId.toLowerCase() };
}

function uniqueRefs(refs: ReadonlyArray<StateRef>): Array<StateRef> {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    if (seen.has(ref.sourceId)) return false;
    seen.add(ref.sourceId);
    return true;
  });
}

/** A list turn: the options in displayed order (`n.` ↔ index n − 1). */
export function listState(
  shape: 'options' | 'topic',
  pending: PendingAction,
  options: ReadonlyArray<StateRef>,
  origin?: string
): TurnState {
  return {
    v: 1,
    shape,
    pending,
    options: options.slice(0, TURN_STATE_MAX_OPTIONS),
    subject: [],
    ...(origin ? { origin: origin.toLowerCase() } : {}),
  };
}

/** An answer-like turn (`answer`, `summary`, `compare`) and what it was about. */
export function subjectState(
  shape: 'answer' | 'summary' | 'compare',
  subject: ReadonlyArray<StateRef>,
  origin?: string
): TurnState {
  return {
    v: 1,
    shape,
    pending: null,
    options: [],
    subject: uniqueRefs(subject).slice(0, TURN_STATE_MAX_SUBJECT),
    ...(origin ? { origin: origin.toLowerCase() } : {}),
  };
}

/**
 * C3: the state names a meeting note only if the answer records that note's snapshot
 * (`bsbRefs`), so the note purges (which join on the refs table) also clear the state. The
 * database refuses a mismatch; filtering here means a bug costs the state, never a completed
 * answer. An options list that would lose an entry is dropped whole: renumbering would make
 * "2" point at a different item than the one shown.
 */
export function stateForRefs(
  state: TurnState | null,
  bsbRefs: ReadonlyArray<{ sourceId: string }>
): { state: TurnState | null; filtered: number } {
  if (!state) return { state: null, filtered: 0 };
  const recorded = new Set(bsbRefs.map((ref) => ref.sourceId.toLowerCase()));
  const keep = (ref: StateRef) => ref.kind !== 'bsb' || recorded.has(ref.sourceId);
  const subject = state.subject.filter(keep);
  let filtered = state.subject.length - subject.length;
  if (!state.options.every(keep)) {
    filtered += state.options.length;
    return {
      state: { ...FIXED_TURN_STATE, ...(state.origin ? { origin: state.origin } : {}) },
      filtered,
    };
  }
  const next = { ...state, subject };
  const parsed = turnStateSchema.safeParse(next);
  return parsed.success
    ? { state: parsed.data, filtered }
    : { state: null, filtered: filtered + 1 };
}

// ---------------------------------------------------------------------------
// Reading earlier turns
// ---------------------------------------------------------------------------

/** Earlier turns read per request (questions for the intent model, state for follow-ups). */
export const HISTORY_TURNS = 6;
/** A list stays referable for this many turns (PR3's planner); the shortcut needs the last one. */
export const LIST_WINDOW = 4;

/** Why an earlier turn, or one of its refs, contributes less than everything (span counters). */
export type ReferentDropReason =
  | 'turn_redacted'
  | 'turn_incomplete'
  | 'access_level'
  | 'bsb_out_of_scope'
  | 'knowledge_unavailable'
  | 'cap'
  /** The thread's latest turn is not the newest one this reader sees (hidden, or unverified). */
  | 'latest_hidden'
  /** A meeting-note option without the snapshot its list recorded. */
  | 'snapshot_missing'
  | GateFailure;

/** The meeting-note snapshot a list turn recorded (`bsb_refs`): the version that was shown. */
export interface NoteSnapshot {
  version: string;
  revision: number;
}

/** An option as shown: a meeting note carries the exact snapshot its list recorded. */
export type OptionRef = StateRef & { snapshot?: NoteSnapshot };

export interface OptionList {
  /** The turn that showed the list. */
  turnId: string;
  /**
   * 0 only when the list turn IS the thread's latest turn, counted before any exclusion (turns
   * hidden by RLS after a demotion, turns skipped by the kill switch). The only case a bare pick
   * may use.
   */
  turnsAgo: number;
  /**
   * `turnsAgo` is the list's true distance from the thread's latest turn, counted over every turn
   * including ones RLS hides from this reader (PR3 prerequisite): the list turn is among the ids
   * of the thread's last `LIST_WINDOW` turns. When that read failed, `turnsAgo` is only a lower
   * bound and the planner must not offer the list.
   */
  distanceVerified: boolean;
  shape: 'options' | 'topic';
  pending: PendingAction;
  /**
   * In displayed order; null where an entry is out of this reader's scope or its snapshot is
   * missing (numbering kept). A meeting note carries the snapshot that was shown.
   */
  options: Array<OptionRef | null>;
  /** The question picking an option answers: the origin turn's own words. */
  request: string;
  /** The turn `request` came from (the list turn itself unless its state names an origin). */
  originTurnId: string;
}

export interface ConversationMetrics {
  /** v2 turns without a stored state (written before this feature) and v1 turns. */
  stateMissing: number;
  /** The state read failed: questions only, as `loadThreadContext` did. */
  stateReadFailed: boolean;
  dropped: Partial<Record<ReferentDropReason, number>>;
}

/** A meeting note at the exact snapshot an answer recorded (`bsb_refs`). */
export interface NoteSnapshotRef extends NoteSnapshot {
  sourceId: string;
}

/**
 * An earlier answer that may be replayed to the planner (C5: planner only, never the answer
 * prompt). Plan §13 (2026-12-13): documents and meeting notes get equal treatment, so a
 * meeting-note (or mixed) answer is a candidate too. `read_unified_turn_state_v2` returns answer
 * text only for complete, v2, unredacted turns of shape `answer`/`summary`/`compare` built from
 * documents, meeting notes (current admins only) or both, never staff reflections; the loader
 * also skips turns excluded for this reader. Before the planner sees one, the turn re-checks it
 * (`admitReplay`): every cited document readable through the caller's RLS, and every note it used
 * live for this caller at exactly `notes`' snapshot.
 */
export interface ReplayCandidate {
  /** Position from the end of `history` (1 = the previous question). */
  turn: number;
  /** The stored answer, raw: neutralized and capped only where it is framed (planner prompt). */
  text: string;
  /** The documents the answer cited (ids). */
  cited: Array<string>;
  /**
   * Every meeting note the answer used, at the snapshot it recorded (empty for a documents-only
   * answer). Each must pass the live gate at exactly this snapshot before a replay.
   */
  notes: Array<NoteSnapshotRef>;
  /** The answer drew on documents (context `knowledge` or `combined`, or unknown). */
  usesDocuments: boolean;
  /** The level the answer was stamped with. */
  knowledgeAccess: 'all' | 'admin';
}

/** At most this many earlier answers are replayed to the planner (criterion 10). */
export const REPLAY_MAX_ANSWERS = 2;

/**
 * PR4 r1 S4: the loader keeps this many replay candidates, newest first, so the two-answer cap
 * applies to answers that passed scope and the gates (ineligible ones can't starve a readable
 * one), while the gate work stays bounded.
 */
export const REPLAY_MAX_CANDIDATES = 4;

export interface ConversationState {
  /** Earlier questions, oldest first (never answers). */
  history: Array<string>;
  /** The previous turn's cited source ids (carry, #7), within the reader's scope. */
  cited: Array<string>;
  /** The same sources with their kind, in citation order (the `R` labels). */
  citedRefs: Array<StateRef>;
  /** The most recent list within `LIST_WINDOW` turns, or null. */
  list: OptionList | null;
  /** What the most recent summary or comparison was about. */
  subject: Array<StateRef>;
  /**
   * Earlier answers the planner may see, newest first (≤ `REPLAY_MAX_CANDIDATES`; at most
   * `REPLAY_MAX_ANSWERS` are replayed, after scope and the gates).
   */
  replay: Array<ReplayCandidate>;
  metrics: ConversationMetrics;
}

export function emptyConversation(overrides: Partial<ConversationState> = {}): ConversationState {
  return {
    history: [],
    cited: [],
    citedRefs: [],
    list: null,
    subject: [],
    replay: [],
    metrics: { stateMissing: 0, stateReadFailed: false, dropped: {} },
    ...overrides,
  };
}

function count(dropped: ConversationMetrics['dropped'], reason: ReferentDropReason, by = 1): void {
  if (by > 0) dropped[reason] = (dropped[reason] ?? 0) + by;
}

const turnRowSchema = z.object({
  id: z.string().uuid(),
  question: z.string(),
  status: z.string().nullable().optional(),
  answer_version: z.number().int(),
  uses_bsb: z.boolean(),
  /** What the answer drew on (§13 restrictions); an unknown value reads as unknown. */
  context_used: z
    .enum(['knowledge', 'bsb', 'performance', 'combined'])
    .nullable()
    .optional()
    .catch(null),
});

/** The columns every turn read selects (RLS: meeting-note turns only for admins, D15). */
const TURN_COLUMNS = 'id, question, status, answer_version, uses_bsb, context_used';
type TurnRow = z.infer<typeof turnRowSchema>;

const citationRefSchema = z.object({ kind: z.enum(['knowledge', 'bsb']), sourceId: z.string() });

const snapshotRefSchema = z.object({
  sourceId: z.string().uuid(),
  version: z.string().min(1),
  revision: z.number().int().min(1),
});

const stateRowSchema = z.object({
  turn_id: z.string().uuid(),
  redacted: z.boolean(),
  citations: z.array(z.unknown()).catch([]),
  bsb_refs: z.array(z.unknown()).catch([]),
  knowledge_access: z.enum(['all', 'admin']).nullable().catch(null),
  turn_state: z.unknown().nullable(),
  answer: z.string().nullable().catch(null),
});

export interface StoredTurnState {
  turnId: string;
  redacted: boolean;
  /** Cited sources, in citation order (ids only). */
  cited: Array<StateRef>;
  /** The meeting-note snapshots the answer recorded, by lowercase source id. */
  bsbRefs: Map<string, NoteSnapshot>;
  /** Unknown (older rows) counts as `admin`. */
  knowledgeAccess: 'all' | 'admin';
  /** Null when redacted, missing, or not a valid state. */
  state: TurnState | null;
  /**
   * Only for complete answers of an answer-like shape built from documents, meeting notes or
   * both (SQL enforces it: v2 §13; the v1 fallback returns knowledge-only answers, M3/C4).
   */
  answer: string | null;
}

/** At most this many turn ids per call (the function's own cap). */
const STATE_READ_MAX = 200;
/** B4: a level that wasn't recorded fails closed to the most restricted one. */
const UNKNOWN_LEVEL: StoredTurnState['knowledgeAccess'] = 'admin';

/** One RPC row, validated; null when it doesn't parse. A redacted row carries no state. */
function toStoredState(raw: unknown): StoredTurnState | null {
  const row = stateRowSchema.safeParse(raw);
  if (!row.success) return null;
  const { redacted } = row.data;
  const state = redacted ? null : turnStateSchema.safeParse(row.data.turn_state);
  const cited = row.data.citations.flatMap((citation) => {
    const parsed = citationRefSchema.safeParse(citation);
    return parsed.success && UUID_PATTERN.test(parsed.data.sourceId.toLowerCase())
      ? [stateRef(parsed.data.kind, parsed.data.sourceId)]
      : [];
  });
  const bsbRefs = new Map<string, NoteSnapshot>();
  for (const raw of row.data.bsb_refs) {
    const ref = snapshotRefSchema.safeParse(raw);
    if (ref.success) {
      bsbRefs.set(ref.data.sourceId.toLowerCase(), {
        version: ref.data.version,
        revision: ref.data.revision,
      });
    }
  }
  return {
    turnId: row.data.turn_id.toLowerCase(),
    redacted,
    cited,
    bsbRefs,
    knowledgeAccess: row.data.knowledge_access ?? UNKNOWN_LEVEL,
    state: state?.success ? state.data : null,
    answer: redacted ? null : row.data.answer,
  };
}

/** PostgREST: no function with this name and these arguments (the migration isn't deployed). */
const FUNCTION_NOT_FOUND = 'PGRST202';

type StateReadFunction = 'read_unified_turn_state_v2' | 'read_unified_turn_state';

async function callStateRead(
  admin: SupabaseClient,
  name: StateReadFunction,
  userId: string,
  turnIds: ReadonlyArray<string>,
  signal?: AbortSignal
): Promise<{ data: unknown; error: unknown }> {
  let query = admin.rpc(name, {
    p_user_id: userId,
    p_turn_ids: turnIds.slice(0, STATE_READ_MAX),
  });
  if (signal) query = query.abortSignal(signal);
  try {
    const { data, error } = await query;
    return { data, error };
  } catch (thrown) {
    return { data: null, error: thrown };
  }
}

function isFunctionMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === FUNCTION_NOT_FOUND
  );
}

/**
 * `read_unified_turn_state_v2` for the verified user (plan §13: meeting-note answers too, for
 * current admins). If that function definitively doesn't exist yet (PGRST202: this code deployed
 * before its migration), the v1 read, which returns knowledge-only answers as before. Returns null
 * on any other database error (logged by code only), so the caller can degrade to questions only.
 */
export async function readTurnState(
  admin: SupabaseClient,
  userId: string,
  turnIds: ReadonlyArray<string>,
  signal?: AbortSignal
): Promise<Map<string, StoredTurnState> | null> {
  const states = new Map<string, StoredTurnState>();
  if (turnIds.length === 0) return states;
  let name: StateReadFunction = 'read_unified_turn_state_v2';
  let { data, error } = await callStateRead(admin, name, userId, turnIds, signal);
  if (error && isFunctionMissing(error)) {
    name = 'read_unified_turn_state';
    ({ data, error } = await callStateRead(admin, name, userId, turnIds, signal));
  }
  if (error) {
    logDbError(name, error);
    return null;
  }
  for (const raw of Array.isArray(data) ? data : []) {
    const stored = toStoredState(raw);
    if (stored) states.set(stored.turnId, stored);
  }
  return states;
}

export interface ConversationDeps {
  /** The caller's RLS client: the turn rows (D15 hides meeting-note turns from non-admins). */
  supabase: SupabaseClient;
  /** Service role, for `read_unified_turn_state` only. */
  admin: SupabaseClient;
  /** The server-verified caller. */
  userId: string;
  scope: RetrievalScope;
  threadId: string;
  signal?: AbortSignal;
}

function readerHasAdminLevel(scope: RetrievalScope): boolean {
  return scope.allowedAccessLevels.includes('admin');
}

/** Out-of-scope refs become null (options keep their numbering) and are counted. */
function scopedRef(
  ref: StateRef,
  scope: RetrievalScope,
  dropped: ConversationMetrics['dropped']
): StateRef | null {
  if (ref.kind === 'bsb' && !scope.includeBsb) {
    count(dropped, 'bsb_out_of_scope');
    return null;
  }
  return ref;
}

/**
 * A meeting-note option carries the snapshot its list turn recorded (C3 makes every note in the
 * state a recorded ref); without one it is unavailable, so a pick can never run against a newer
 * revision than the one shown.
 */
function optionRef(
  ref: StateRef,
  stored: StoredTurnState,
  scope: RetrievalScope,
  dropped: ConversationMetrics['dropped']
): OptionRef | null {
  const scoped = scopedRef(ref, scope, dropped);
  if (!scoped || scoped.kind !== 'bsb') return scoped;
  const snapshot = stored.bsbRefs.get(scoped.sourceId);
  if (!snapshot) {
    count(dropped, 'snapshot_missing');
    return null;
  }
  return { ...scoped, snapshot };
}

/**
 * A turn row with its distance from the thread's latest turn (0 = the latest). `distanceVerified`
 * when the distance counts every turn of the thread (the id read), not only the visible ones.
 */
type PositionedRow = { row: TurnRow; turnsAgo: number; distanceVerified: boolean };
type KeptTurn = PositionedRow & { stored: StoredTurnState | null };

/** The turns this request read: every RLS-visible row, and the ones that passed the exclusions. */
interface TurnWindow {
  visible: ReadonlyArray<TurnRow>;
  kept: ReadonlyArray<KeptTurn>;
}

/**
 * The origin turn's question, under the same exclusions as every other turn. Inside the window:
 * only from a turn that was kept (an excluded origin gives no request). Outside it: one RLS read
 * in this thread, the kill-switch rule, then the state read and `classifyTurns` (redaction aside,
 * the knowledge-access stamp applies); any failure gives no request.
 */
async function originQuestion(
  deps: ConversationDeps,
  window: TurnWindow,
  originId: string,
  dropped: ConversationMetrics['dropped']
): Promise<string | null> {
  if (window.visible.some((row) => row.id.toLowerCase() === originId)) {
    return window.kept.find(({ row }) => row.id.toLowerCase() === originId)?.row.question ?? null;
  }
  let query = deps.supabase
    .from('unified_ai_turns')
    .select(TURN_COLUMNS)
    .eq('id', originId)
    .eq('thread_id', deps.threadId);
  if (deps.signal) query = query.abortSignal(deps.signal);
  const { data, error } = await query.maybeSingle();
  if (error) {
    logDbError('load_origin_turn', error);
    return null;
  }
  const parsed = turnRowSchema.safeParse(data);
  if (!parsed.success) return null;
  const row = parsed.data;
  if (row.uses_bsb && !deps.scope.includeBsb) {
    count(dropped, 'bsb_out_of_scope');
    return null;
  }
  const states = isStateCandidate(row)
    ? await readTurnState(deps.admin, deps.userId, [row.id], deps.signal)
    : new Map<string, StoredTurnState>();
  if (!states) return null;
  const { kept } = classifyTurns(
    [{ row, turnsAgo: LIST_WINDOW, distanceVerified: false }],
    states,
    deps.scope,
    dropped
  );
  return kept[0]?.row.question ?? null;
}

/**
 * PR3 prerequisite: a visible turn's distance. Among the thread's last `LIST_WINDOW` ids, its index
 * is exact. Not among them (and the read returned a full window): it is at least `LIST_WINDOW`
 * turns back, also verified. A failed read: only the lower bound from the visible rows.
 */
function distanceOf(
  row: TurnRow,
  lowerBound: number,
  recent: ReadonlyArray<string> | undefined
): { turnsAgo: number; distanceVerified: boolean } {
  if (!recent) return { turnsAgo: lowerBound, distanceVerified: false };
  const index = recent.indexOf(row.id.toLowerCase());
  if (index >= 0) return { turnsAgo: index, distanceVerified: true };
  return {
    turnsAgo: Math.max(lowerBound, LIST_WINDOW),
    distanceVerified: recent.length >= LIST_WINDOW,
  };
}

function isStateCandidate(row: TurnRow): boolean {
  return row.answer_version === 2 && row.status === 'complete';
}

/**
 * Applies the per-turn exclusions after the state read: which turns contribute their state, which
 * only their question, and which nothing (counted in `dropped`). A complete v2 turn the state
 * read didn't return has an unknown knowledge level, which counts as `admin` (fail closed).
 */
function classifyTurns(
  rows: ReadonlyArray<PositionedRow>,
  states: ReadonlyMap<string, StoredTurnState>,
  scope: RetrievalScope,
  dropped: ConversationMetrics['dropped']
): { kept: Array<KeptTurn>; stateMissing: number } {
  let stateMissing = 0;
  const kept: Array<KeptTurn> = [];
  for (const positioned of rows) {
    const { row } = positioned;
    if (row.answer_version !== 2) {
      stateMissing += 1;
      kept.push({ ...positioned, stored: null });
      continue;
    }
    if (row.status !== 'complete') {
      count(dropped, 'turn_incomplete');
      kept.push({ ...positioned, stored: null });
      continue;
    }
    const stored = states.get(row.id.toLowerCase()) ?? null;
    const level = stored?.knowledgeAccess ?? UNKNOWN_LEVEL;
    if (level === 'admin' && !readerHasAdminLevel(scope)) {
      count(dropped, 'access_level');
      continue;
    }
    if (stored?.redacted) {
      count(dropped, 'turn_redacted');
      kept.push({ ...positioned, stored: null });
      continue;
    }
    if (!stored?.state) stateMissing += 1;
    kept.push({ ...positioned, stored });
  }
  return { kept, stateMissing };
}

/** A list turn's state as an `OptionList` (with its request), or null when it can't be picked. */
async function optionList(
  deps: ConversationDeps,
  window: TurnWindow,
  turn: KeptTurn & { stored: StoredTurnState },
  state: TurnState & { shape: 'options' | 'topic' },
  dropped: ConversationMetrics['dropped']
): Promise<OptionList | null> {
  if (!state.pending || state.options.length === 0) return null;
  const turnId = turn.row.id.toLowerCase();
  const originTurnId = state.origin ?? turnId;
  const request =
    originTurnId === turnId
      ? turn.row.question
      : await originQuestion(deps, window, originTurnId, dropped);
  if (!request) return null;
  return {
    turnId,
    turnsAgo: turn.turnsAgo,
    distanceVerified: turn.distanceVerified,
    shape: state.shape,
    pending: state.pending,
    options: state.options.map((ref) => optionRef(ref, turn.stored, deps.scope, dropped)),
    request,
    originTurnId,
  };
}

/** The most recent list within `LIST_WINDOW` turns, with its request, or null. */
async function findList(
  deps: ConversationDeps,
  window: TurnWindow,
  dropped: ConversationMetrics['dropped']
): Promise<OptionList | null> {
  for (const turn of window.kept) {
    if (turn.turnsAgo >= LIST_WINDOW) return null;
    const stored = turn.stored;
    const state = stored?.state;
    if (stored && state && (state.shape === 'options' || state.shape === 'topic')) {
      return optionList(
        deps,
        window,
        { ...turn, stored },
        { ...state, shape: state.shape },
        dropped
      );
    }
  }
  return null;
}

/**
 * The ids of the thread's last `LIST_WINDOW` turns, newest first, whatever this reader may see of
 * them (service role, ids only, no content; the route has already checked the thread is the
 * caller's). A turn's index here is its true distance from the latest turn, RLS-hidden turns
 * counted (PR3 prerequisite). Undefined when the read failed.
 */
async function latestTurnIds(deps: ConversationDeps): Promise<Array<string> | undefined> {
  let query = deps.admin
    .from('unified_ai_turns')
    .select('id')
    .eq('thread_id', deps.threadId)
    .eq('user_id', deps.userId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(LIST_WINDOW);
  if (deps.signal) query = query.abortSignal(deps.signal);
  const { data, error } = await query;
  if (error) {
    logDbError('load_latest_turn', error);
    return undefined;
  }
  return (Array.isArray(data) ? data : []).flatMap((raw) => {
    const id: unknown = (raw as { id?: unknown } | null)?.id;
    return typeof id === 'string' ? [id.toLowerCase()] : [];
  });
}

/**
 * Earlier answers the planner may see (C5; plan §13: documents and meeting notes alike), newest
 * first: a kept turn (so not redacted, complete, v2, and not stamped `admin` for a reader without
 * admin-level access) whose read returned answer text, with at least one citation (so the turn
 * can check its sources are still available). A meeting-note answer additionally needs:
 * - the reader's meeting-note scope now (role, active account, confirmed email, kill switch);
 * - the snapshot of every note it used (`bsb_refs`), and every cited note among them, so each can
 *   be re-gated at exactly that snapshot (`admitReplay`). Otherwise it is not a candidate.
 */
function replayCandidates(
  kept: ReadonlyArray<KeptTurn>,
  scope: RetrievalScope
): Array<ReplayCandidate> {
  const replay: Array<ReplayCandidate> = [];
  kept.forEach((turn, index) => {
    const stored = turn.stored;
    if (replay.length >= REPLAY_MAX_CANDIDATES || !stored) return;
    if (!(stored.answer && stored.state)) return;
    if (!['answer', 'summary', 'compare'].includes(stored.state.shape)) return;
    if (stored.cited.length === 0) return;
    const notes = [...stored.bsbRefs].map(([sourceId, snapshot]) => ({ sourceId, ...snapshot }));
    const citedNotes = stored.cited.filter((ref) => ref.kind === 'bsb');
    const usesNotes =
      turn.row.uses_bsb ||
      notes.length > 0 ||
      citedNotes.length > 0 ||
      turn.row.context_used === 'bsb' ||
      turn.row.context_used === 'combined';
    if (usesNotes) {
      // §13 rule 2: never without the caller's meeting-note scope, and never a note that can't
      // be re-gated at its recorded snapshot.
      if (!scope.includeBsb) return;
      if (notes.length === 0) return;
      if (citedNotes.some((ref) => !stored.bsbRefs.has(ref.sourceId))) return;
    }
    replay.push({
      turn: index + 1,
      text: stored.answer,
      cited: uniqueRefs(stored.cited.filter((ref) => ref.kind === 'knowledge')).map(
        (ref) => ref.sourceId
      ),
      notes,
      // Unknown counts as documents (the restrictive filters fail closed).
      usesDocuments: turn.row.context_used !== 'bsb',
      knowledgeAccess: stored.knowledgeAccess,
    });
  });
  return replay;
}

/** The kinds an explicitly restrictive request allows (§13 rule 4); null when not restricted. */
export type KindRestriction = 'documents' | 'meeting_notes' | null;

/** Why a replay candidate was not shown to the planner (span counters). */
export type ReplayDropReason =
  /** A cited document is no longer readable through the caller's RLS. */
  | 'replay_unreadable'
  /** A note it used failed the live gate at its recorded snapshot (or wasn't checked). */
  | 'replay_note_gate'
  /** It uses a kind this turn excludes: no meeting-note scope, or an explicit restriction. */
  | 'replay_out_of_scope'
  /** Its notes would take the turn's stored refs past what persist accepts (fail closed). */
  | 'replay_ref_budget'
  /**
   * PR4 r1 B1: a title or replay left out by the final pre-planner check (the caller's
   * eligibility and every exact snapshot, one statement after every other read).
   */
  | 'planner_gate'
  /** PR4 r1 B3: a title or replay whose note was seen at two snapshots within the turn. */
  | 'snapshot_conflict';

/** `persist_unified_turn_answer` refuses more meeting-note refs than this (20261211000003). */
export const PERSIST_MAX_BSB_REFS = 50;

function countReplay(
  dropped: Partial<Record<ReplayDropReason, number>>,
  reason: ReplayDropReason
): void {
  dropped[reason] = (dropped[reason] ?? 0) + 1;
}

/**
 * §13 rules 2 and 4, first step (no I/O): the candidates this turn may consider at all. A
 * meeting-note answer needs the turn's meeting-note scope (a non-admin, the kill switch, or an
 * explicit documents-only request turn it off); an explicit restriction excludes any answer that
 * drew on the other kind. The survivors' notes are then gated (`replayNotesToGate`).
 */
export function replayInScope(
  candidates: ReadonlyArray<ReplayCandidate>,
  scope: Pick<RetrievalScope, 'includeBsb'>,
  restriction: KindRestriction
): { candidates: Array<ReplayCandidate>; dropped: Partial<Record<ReplayDropReason, number>> } {
  const dropped: Partial<Record<ReplayDropReason, number>> = {};
  const kept = candidates.filter((candidate) => {
    const usesNotes = candidate.notes.length > 0;
    const outOfScope =
      (usesNotes && !scope.includeBsb) ||
      (restriction === 'documents' && usesNotes) ||
      (restriction === 'meeting_notes' && (candidate.usesDocuments || candidate.cited.length > 0));
    if (outOfScope) countReplay(dropped, 'replay_out_of_scope');
    return !outOfScope;
  });
  return { candidates: kept, dropped };
}

/** The notes to gate for these candidates, each at its recorded snapshot. */
export function replayNotesToGate(
  candidates: ReadonlyArray<ReplayCandidate>
): Array<NoteSnapshotRef> {
  return candidates.flatMap((candidate) => candidate.notes);
}

function atRecordedSnapshot(live: LiveNote | undefined, note: NoteSnapshotRef): boolean {
  return (
    live !== undefined &&
    live.revision === note.revision &&
    isSameInstant(live.version, note.version)
  );
}

/**
 * §13 rule 3 (review M2): replayed answers' notes become the turn's provenance refs, which persist
 * caps at `PERSIST_MAX_BSB_REFS`. With `alreadyRead` (offered note titles) and room for the notes
 * the answer itself may use (`reserved`), candidates are kept in order while every distinct note
 * fits; one that wouldn't fit is not replayed, so the persist never fails on provenance.
 */
export function withinRefBudget(
  candidates: ReadonlyArray<ReplayCandidate>,
  alreadyRead: ReadonlyArray<string>,
  reserved: number,
  max: number = PERSIST_MAX_BSB_REFS
): { replay: Array<ReplayCandidate>; dropped: Partial<Record<ReplayDropReason, number>> } {
  const dropped: Partial<Record<ReplayDropReason, number>> = {};
  const notes = new Set(alreadyRead.map((id) => id.toLowerCase()));
  const replay = candidates.filter((candidate) => {
    const next = new Set(notes);
    for (const note of candidate.notes) next.add(note.sourceId.toLowerCase());
    if (next.size + reserved > max) {
      countReplay(dropped, 'replay_ref_budget');
      return false;
    }
    for (const id of next) notes.add(id);
    return true;
  });
  return { replay, dropped };
}

/**
 * §13 rule 2, last step: a candidate is replayed only if every document it cited is readable now
 * through the caller's RLS (`readable`, from `regateReferents`) and every note it used passed the
 * live gate for this caller (`live`, from `gateBsbNotes` with the recorded snapshots) at exactly
 * the snapshot it recorded. Any failure: not replayed (the turn sees the question only).
 */
export function admitReplay(
  candidates: ReadonlyArray<ReplayCandidate>,
  readable: ReadonlyMap<string, unknown>,
  live: ReadonlyMap<string, LiveNote>
): { replay: Array<ReplayCandidate>; dropped: Partial<Record<ReplayDropReason, number>> } {
  const dropped: Partial<Record<ReplayDropReason, number>> = {};
  const replay = candidates.filter((candidate) => {
    if (!candidate.cited.every((id) => readable.has(id.toLowerCase()))) {
      countReplay(dropped, 'replay_unreadable');
      return false;
    }
    if (!candidate.notes.every((note) => atRecordedSnapshot(live.get(note.sourceId), note))) {
      countReplay(dropped, 'replay_note_gate');
      return false;
    }
    return true;
  });
  return { replay, dropped };
}

/**
 * Loads what earlier turns left for this one (plan §4.1, replaces the route's
 * `loadThreadContext`): one RLS read of the last 6 turns, one service-role read of the latest
 * turn's id, and one `read_unified_turn_state` call.
 *
 * Positions are counted before any exclusion: a turn counts as the previous one (`turnsAgo` 0, the
 * only one a bare pick or carry may use) only if it is the thread's actual latest turn. When the
 * latest turn is hidden from this reader (RLS after a demotion) or its id can't be read, nothing
 * this reader sees is the previous turn (`latest_hidden`).
 *
 * Exclusions, each counted in `metrics`:
 * - a v1 turn, or a v2 turn without a state: its question only (`stateMissing`);
 * - a turn not `complete`, or redacted: its question only;
 * - a meeting-note turn when the reader is out of BSB scope (kill switch, demotion): skipped
 *   entirely (RLS already hides those turns from non-admins);
 * - a turn stamped `admin` for a reader without admin-level access: skipped entirely.
 *
 * A failed turn read gives an empty conversation; a failed state read gives questions only.
 * Nothing here reads a title or answer text into the state.
 */
export async function loadConversationState(deps: ConversationDeps): Promise<ConversationState> {
  const dropped: ConversationMetrics['dropped'] = {};
  let turnsQuery = deps.supabase
    .from('unified_ai_turns')
    .select(TURN_COLUMNS)
    .eq('thread_id', deps.threadId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(HISTORY_TURNS);
  if (deps.signal) turnsQuery = turnsQuery.abortSignal(deps.signal);
  const { data, error } = await turnsQuery;
  if (error) {
    logDbError('load_thread_history', error);
    return emptyConversation();
  }
  // Newest first.
  const visible = (Array.isArray(data) ? data : []).flatMap((raw) => {
    const row = turnRowSchema.safeParse(raw);
    return row.success ? [row.data] : [];
  });
  // Rule 1: positions before any exclusion, anchored on the thread's actual latest turns.
  const recent = visible.length > 0 ? await latestTurnIds(deps) : [];
  const offset = visible.length > 0 && recent?.[0] !== visible[0]?.id.toLowerCase() ? 1 : 0;
  if (offset > 0) count(dropped, 'latest_hidden');
  const rows: Array<PositionedRow> = [];
  visible.forEach((row, index) => {
    // D16: a meeting-note turn is read only behind the full caller gate (scope).
    if (row.uses_bsb && !deps.scope.includeBsb) {
      count(dropped, 'bsb_out_of_scope');
      return;
    }
    rows.push({ row, ...distanceOf(row, index + offset, recent) });
  });

  const candidates = rows.filter(({ row }) => isStateCandidate(row));
  const states = await readTurnState(
    deps.admin,
    deps.userId,
    candidates.map(({ row }) => row.id),
    deps.signal
  );
  if (!states) {
    return emptyConversation({
      history: rows.map(({ row }) => row.question).reverse(),
      metrics: { stateMissing: 0, stateReadFailed: true, dropped },
    });
  }

  const { kept, stateMissing } = classifyTurns(rows, states, deps.scope, dropped);
  const history = kept.map(({ row }) => row.question).reverse();

  // Carry (#7): only the previous turn's citations, and only if it is the thread's latest turn.
  const previous = kept[0];
  const citedRefs = uniqueRefs(
    previous && previous.turnsAgo === 0 && previous.stored
      ? previous.stored.cited.filter((ref) => ref.kind !== 'bsb' || deps.scope.includeBsb)
      : []
  );

  const list = await findList(deps, { visible, kept }, dropped);

  const subjectTurn = kept.find(
    ({ stored }) => stored?.state?.shape === 'summary' || stored?.state?.shape === 'compare'
  );
  const subject = (subjectTurn?.stored?.state?.subject ?? []).flatMap((ref) => {
    const scoped = scopedRef(ref, deps.scope, dropped);
    return scoped ? [scoped] : [];
  });

  return {
    history,
    cited: citedRefs.map((ref) => ref.sourceId),
    citedRefs,
    list,
    subject,
    replay: replayCandidates(kept, deps.scope),
    metrics: { stateMissing, stateReadFailed: false, dropped },
  };
}

// ---------------------------------------------------------------------------
// Referents (the planner's input)
// ---------------------------------------------------------------------------

export const MAX_OPTION_LABELS = TURN_STATE_MAX_OPTIONS;
export const MAX_SUBJECT_LABELS = 2;
export const MAX_CITED_LABELS = 4;

export interface LabelledRef {
  /** `On` = displayed option n; `Sn` = subject; `Rn` = cited by the last answer (M5). */
  label: string;
  role: 'option' | 'subject' | 'cited';
  ref: StateRef;
}

/**
 * M5: opaque per-turn labels. The label → source map never leaves the server; ids never enter a
 * prompt. Options keep their displayed number even when an earlier entry is unavailable.
 */
export function labelReferents(
  conversation: Pick<ConversationState, 'list' | 'subject' | 'citedRefs'>
): Array<LabelledRef> {
  const labelled: Array<LabelledRef> = [];
  // PR3 prerequisite: a list is offered only when its distance counts every turn of the thread.
  const list = conversation.list?.distanceVerified ? conversation.list : null;
  (list?.options ?? []).slice(0, MAX_OPTION_LABELS).forEach((ref, index) => {
    if (ref) labelled.push({ label: `O${index + 1}`, role: 'option', ref });
  });
  conversation.subject.slice(0, MAX_SUBJECT_LABELS).forEach((ref, index) => {
    labelled.push({ label: `S${index + 1}`, role: 'subject', ref });
  });
  conversation.citedRefs.slice(0, MAX_CITED_LABELS).forEach((ref, index) => {
    labelled.push({ label: `R${index + 1}`, role: 'cited', ref });
  });
  return labelled;
}

export interface Referent {
  label: string;
  role: LabelledRef['role'];
  kind: RagSourceKind;
  sourceId: string;
  /** From the current row (documents) or the note that passed the live gate (S5 round 2). */
  title: string;
  /** Documents: the level the title was read at (R2-5). */
  accessLevel?: string | null;
  /** Notes: the snapshot that passed the gate. */
  live?: LiveNote;
}

export interface RegateDeps {
  /** The caller's RLS client. */
  supabase: SupabaseClient;
  scope: RetrievalScope;
  /** The BSB gate (service role, Drive reader, the turn's signal). */
  gate: BsbLiveDeps;
}

const knowledgeRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  access_level: z.string().nullable().optional(),
});

/** Current document titles through RLS, with the scope's levels and the lifecycle filters. */
async function documentTitles(
  deps: RegateDeps,
  ids: ReadonlyArray<string>
): Promise<Map<string, { title: string; accessLevel: string | null }>> {
  const titles = new Map<string, { title: string; accessLevel: string | null }>();
  if (ids.length === 0) return titles;
  let query = deps.supabase
    .from('knowledge_sources')
    .select('id, title, access_level')
    .in('id', [...ids])
    .in('access_level', [...deps.scope.allowedAccessLevels])
    .eq('is_active', true)
    .is('deleted_at', null);
  if (deps.gate.signal) query = query.abortSignal(deps.gate.signal);
  const { data, error } = await query;
  if (error) {
    logDbError('regate_knowledge_referents', error);
    return titles;
  }
  for (const raw of Array.isArray(data) ? data : []) {
    const row = knowledgeRowSchema.safeParse(raw);
    if (row.success) {
      titles.set(row.data.id.toLowerCase(), {
        title: row.data.title,
        accessLevel: row.data.access_level ?? null,
      });
    }
  }
  return titles;
}

function dropReason(
  ref: StateRef,
  scope: RetrievalScope,
  checked: ReadonlyArray<string>,
  failed: ReadonlyMap<string, GateFailure>
): ReferentDropReason {
  if (ref.kind === 'knowledge') return 'knowledge_unavailable';
  if (!scope.includeBsb) return 'bsb_out_of_scope';
  if (!checked.includes(ref.sourceId)) return 'cap';
  return failed.get(ref.sourceId) ?? 'missing';
}

/**
 * M4: re-gates labelled refs before any title is shown to a model. Documents: one RLS read with
 * the scope's access levels and the lifecycle filters (as `knowledgeTitleCandidates`). Notes:
 * only with BSB scope, at most `BSB_LIVE_MAX_NOTES` in priority order (options, subject, cited),
 * through `gateBsbNotes`; the title comes from the passing snapshot. Every drop is counted.
 * `GateAborted` propagates (the turn stops). Not used on the shortcut path, where the execution
 * path checks the one chosen ref itself.
 */
export async function regateReferents(
  deps: RegateDeps,
  labelled: ReadonlyArray<LabelledRef>,
  /** Documents cited by replay candidates: checked in the same query (criterion 10). */
  replayCited: ReadonlyArray<string> = []
): Promise<{
  referents: Array<Referent>;
  dropped: Partial<Record<ReferentDropReason, number>>;
  /** Every checked document the caller can read now, with its current level. */
  readable: Map<string, { accessLevel: string | null }>;
}> {
  const dropped: Partial<Record<ReferentDropReason, number>> = {};
  const knowledgeIds = [
    ...new Set([
      ...labelled.filter((item) => item.ref.kind === 'knowledge').map((item) => item.ref.sourceId),
      ...replayCited.map((id) => id.toLowerCase()),
    ]),
  ];
  // Priority options → subject → cited: `labelReferents` already emits them in that order.
  const noteIds = deps.scope.includeBsb
    ? [
        ...new Set(
          labelled.filter((item) => item.ref.kind === 'bsb').map((item) => item.ref.sourceId)
        ),
      ]
    : [];
  const notesToCheck = noteIds.slice(0, BSB_LIVE_MAX_NOTES);

  const [docRows, notes] = await Promise.all([
    documentTitles(deps, knowledgeIds),
    notesToCheck.length > 0
      ? gateBsbNotes(
          deps.gate,
          notesToCheck.map((sourceId) => ({ sourceId }))
        )
      : Promise.resolve({
          live: new Map<string, LiveNote>(),
          dropped: new Map<string, GateFailure>(),
        }),
  ]);

  const referents: Array<Referent> = [];
  for (const item of labelled) {
    const { sourceId } = item.ref;
    const doc = item.ref.kind === 'knowledge' ? docRows.get(sourceId) : undefined;
    const note = notes.live.get(sourceId);
    if (doc) {
      referents.push({
        label: item.label,
        role: item.role,
        kind: 'knowledge',
        sourceId,
        title: doc.title,
        accessLevel: doc.accessLevel,
      });
      continue;
    }
    if (note && item.ref.kind === 'bsb') {
      referents.push({
        label: item.label,
        role: item.role,
        kind: 'bsb',
        sourceId,
        title: note.title,
        live: note,
      });
      continue;
    }
    count(dropped, dropReason(item.ref, deps.scope, notesToCheck, notes.dropped));
  }
  const readable = new Map<string, { accessLevel: string | null }>();
  for (const [id, row] of docRows) readable.set(id, { accessLevel: row.accessLevel });
  return { referents, dropped, readable };
}
