import 'server-only';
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
  | GateFailure;

export interface OptionList {
  /** The turn that showed the list. */
  turnId: string;
  /** 0 when the list is the immediately previous turn (the only case a bare pick may use). */
  turnsAgo: number;
  shape: 'options' | 'topic';
  pending: PendingAction;
  /** In displayed order; null where an entry is out of this reader's scope (numbering kept). */
  options: Array<StateRef | null>;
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
  metrics: ConversationMetrics;
}

export function emptyConversation(overrides: Partial<ConversationState> = {}): ConversationState {
  return {
    history: [],
    cited: [],
    citedRefs: [],
    list: null,
    subject: [],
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
});
type TurnRow = z.infer<typeof turnRowSchema>;

const citationRefSchema = z.object({ kind: z.enum(['knowledge', 'bsb']), sourceId: z.string() });

const stateRowSchema = z.object({
  turn_id: z.string().uuid(),
  redacted: z.boolean(),
  citations: z.array(z.unknown()).catch([]),
  knowledge_access: z.enum(['all', 'admin']).nullable().catch(null),
  turn_state: z.unknown().nullable(),
  answer: z.string().nullable().catch(null),
});

export interface StoredTurnState {
  turnId: string;
  redacted: boolean;
  /** Cited sources, in citation order (ids only). */
  cited: Array<StateRef>;
  /** Unknown (older rows) counts as `admin`. */
  knowledgeAccess: 'all' | 'admin';
  /** Null when redacted, missing, or not a valid state. */
  state: TurnState | null;
  /** Only for complete, knowledge-only answers (SQL enforces it, M3/C4). Unused until PR3. */
  answer: string | null;
}

/** At most this many turn ids per call (the function's own cap). */
const STATE_READ_MAX = 200;

/**
 * `read_unified_turn_state` for the verified user. Returns null on a database error (logged by
 * code only), so the caller can degrade to questions only.
 */
export async function readTurnState(
  admin: SupabaseClient,
  userId: string,
  turnIds: ReadonlyArray<string>,
  signal?: AbortSignal
): Promise<Map<string, StoredTurnState> | null> {
  const states = new Map<string, StoredTurnState>();
  if (turnIds.length === 0) return states;
  let query = admin.rpc('read_unified_turn_state', {
    p_user_id: userId,
    p_turn_ids: turnIds.slice(0, STATE_READ_MAX),
  });
  if (signal) query = query.abortSignal(signal);
  let data: unknown = null;
  let error: unknown = null;
  try {
    ({ data, error } = await query);
  } catch (thrown) {
    error = thrown;
  }
  if (error) {
    logDbError('read_unified_turn_state', error);
    return null;
  }
  for (const raw of Array.isArray(data) ? data : []) {
    const row = stateRowSchema.safeParse(raw);
    if (!row.success) continue;
    const state = row.data.redacted ? null : turnStateSchema.safeParse(row.data.turn_state);
    states.set(row.data.turn_id.toLowerCase(), {
      turnId: row.data.turn_id.toLowerCase(),
      redacted: row.data.redacted,
      cited: row.data.citations.flatMap((citation) => {
        const parsed = citationRefSchema.safeParse(citation);
        return parsed.success && UUID_PATTERN.test(parsed.data.sourceId.toLowerCase())
          ? [stateRef(parsed.data.kind, parsed.data.sourceId)]
          : [];
      }),
      knowledgeAccess: row.data.knowledge_access ?? 'admin',
      state: state?.success ? state.data : null,
      answer: row.data.redacted ? null : row.data.answer,
    });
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

/** The origin turn's question: from the rows already read, else one RLS read in this thread. */
async function originQuestion(
  deps: ConversationDeps,
  rows: ReadonlyArray<TurnRow>,
  originId: string
): Promise<string | null> {
  const loaded = rows.find((row) => row.id.toLowerCase() === originId);
  if (loaded) return loaded.question;
  let query = deps.supabase
    .from('unified_ai_turns')
    .select('id, question, uses_bsb')
    .eq('id', originId)
    .eq('thread_id', deps.threadId);
  if (deps.signal) query = query.abortSignal(deps.signal);
  const { data, error } = await query.maybeSingle();
  if (error) {
    logDbError('load_origin_turn', error);
    return null;
  }
  const row = data as { question?: unknown; uses_bsb?: unknown } | null;
  if (row?.uses_bsb === true && !deps.scope.includeBsb) return null;
  return typeof row?.question === 'string' ? row.question : null;
}

/**
 * Loads what earlier turns left for this one (plan §4.1, replaces the route's
 * `loadThreadContext`): one RLS read of the last 6 turns and one `read_unified_turn_state` call.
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
    .select('id, question, status, answer_version, uses_bsb')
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
  const all = (Array.isArray(data) ? data : []).flatMap((raw) => {
    const row = turnRowSchema.safeParse(raw);
    return row.success ? [row.data] : [];
  });
  const rows: Array<TurnRow> = [];
  for (const row of all) {
    // D16: a meeting-note turn is read only behind the full caller gate (scope).
    if (row.uses_bsb && !deps.scope.includeBsb) {
      count(dropped, 'bsb_out_of_scope');
      continue;
    }
    rows.push(row);
  }

  const candidates = rows.filter((row) => row.answer_version === 2 && row.status === 'complete');
  const states = await readTurnState(
    deps.admin,
    deps.userId,
    candidates.map((row) => row.id),
    deps.signal
  );
  if (!states) {
    return emptyConversation({
      history: rows.map((row) => row.question).reverse(),
      metrics: { stateMissing: 0, stateReadFailed: true, dropped },
    });
  }

  let stateMissing = 0;
  const kept: Array<{ row: TurnRow; stored: StoredTurnState | null; turnsAgo: number }> = [];
  rows.forEach((row, turnsAgo) => {
    if (row.answer_version !== 2) {
      stateMissing += 1;
      kept.push({ row, stored: null, turnsAgo });
      return;
    }
    if (row.status !== 'complete') {
      count(dropped, 'turn_incomplete');
      kept.push({ row, stored: null, turnsAgo });
      return;
    }
    const stored = states.get(row.id.toLowerCase()) ?? null;
    if (stored?.knowledgeAccess === 'admin' && !readerHasAdminLevel(deps.scope)) {
      count(dropped, 'access_level');
      return;
    }
    if (stored?.redacted) {
      count(dropped, 'turn_redacted');
      kept.push({ row, stored: null, turnsAgo });
      return;
    }
    if (!stored?.state) stateMissing += 1;
    kept.push({ row, stored, turnsAgo });
  });

  const history = kept.map(({ row }) => row.question).reverse();

  // Carry (#7): only the immediately previous turn's citations, as before.
  const previous = kept[0];
  const citedRefs = uniqueRefs(
    previous && previous.turnsAgo === 0 && previous.stored
      ? previous.stored.cited.filter((ref) => ref.kind !== 'bsb' || deps.scope.includeBsb)
      : []
  );

  let list: OptionList | null = null;
  const listTurn = kept.find(
    ({ stored, turnsAgo }) =>
      turnsAgo < LIST_WINDOW &&
      (stored?.state?.shape === 'options' || stored?.state?.shape === 'topic')
  );
  const listState = listTurn?.stored?.state;
  if (
    listTurn &&
    listState &&
    (listState.shape === 'options' || listState.shape === 'topic') &&
    listState.pending &&
    listState.options.length > 0
  ) {
    const originTurnId = listState.origin ?? listTurn.row.id.toLowerCase();
    const request =
      originTurnId === listTurn.row.id.toLowerCase()
        ? listTurn.row.question
        : await originQuestion(deps, rows, originTurnId);
    if (request) {
      list = {
        turnId: listTurn.row.id.toLowerCase(),
        turnsAgo: listTurn.turnsAgo,
        shape: listState.shape,
        pending: listState.pending,
        options: listState.options.map((ref) => scopedRef(ref, deps.scope, dropped)),
        request,
        originTurnId,
      };
    }
  }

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
    metrics: { stateMissing, stateReadFailed: false, dropped },
  };
}

// ---------------------------------------------------------------------------
// Referents (PR3's planner input; built and tested here)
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
export function labelReferents(conversation: ConversationState): Array<LabelledRef> {
  const labelled: Array<LabelledRef> = [];
  (conversation.list?.options ?? []).slice(0, MAX_OPTION_LABELS).forEach((ref, index) => {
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
  labelled: ReadonlyArray<LabelledRef>
): Promise<{ referents: Array<Referent>; dropped: Partial<Record<ReferentDropReason, number>> }> {
  const dropped: Partial<Record<ReferentDropReason, number>> = {};
  const knowledgeIds = [
    ...new Set(
      labelled.filter((item) => item.ref.kind === 'knowledge').map((item) => item.ref.sourceId)
    ),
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

  const [docs, notes] = await Promise.all([
    knowledgeIds.length > 0
      ? (() => {
          let query = deps.supabase
            .from('knowledge_sources')
            .select('id, title, access_level')
            .in('id', knowledgeIds)
            .in('access_level', [...deps.scope.allowedAccessLevels])
            .eq('is_active', true)
            .is('deleted_at', null);
          if (deps.gate.signal) query = query.abortSignal(deps.gate.signal);
          return query;
        })()
      : Promise.resolve({ data: [], error: null }),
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
  if (docs.error) logDbError('regate_knowledge_referents', docs.error);
  const docRows = new Map<string, { title: string; accessLevel: string | null }>();
  for (const raw of docs.error ? [] : Array.isArray(docs.data) ? docs.data : []) {
    const row = knowledgeRowSchema.safeParse(raw);
    if (row.success) {
      docRows.set(row.data.id.toLowerCase(), {
        title: row.data.title,
        accessLevel: row.data.access_level ?? null,
      });
    }
  }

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
    if (item.ref.kind === 'knowledge') count(dropped, 'knowledge_unavailable');
    else if (!deps.scope.includeBsb) count(dropped, 'bsb_out_of_scope');
    else if (!notesToCheck.includes(sourceId)) count(dropped, 'cap');
    else count(dropped, notes.dropped.get(sourceId) ?? 'missing');
  }
  return { referents, dropped };
}
