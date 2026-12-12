import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { type BsbLiveDeps, type LiveNote, SNAPSHOT_SET_MAX, gateBsbNotes } from './bsb-live';
import { type KnowledgeAccess, type StoredAnswer, logDbError, readTurnAnswers } from './persist';
import { locatorFor } from './retrieve';
import type { RetrievalScope } from './scope';
import type { StreamSource } from './stream-events';

/**
 * D16: reloading v2 answers. Answers are read only through `read_unified_turn_answers`, and only
 * for turns the caller already loaded through RLS. A turn that used meeting notes is read only
 * behind the full caller gate (`scope.includeBsb`: role, confirmed email, active account, kill
 * switch off); then every distinct note it used passes the live Drive check, and if any fails the
 * whole answer is replaced by the redaction notice, because prose can't be split by source.
 * Knowledge citations the caller can no longer read through RLS are dropped. Snippets are not
 * rebuilt: since PR3's S4 no source text reaches the client outside an answer.
 *
 * Round 1 of the PR4 review added:
 * - B2: after every async step, immediately before the answers are returned, one statement
 *   re-checks the exact note snapshots together (`bsb_sources_snapshot_eligible`), so a note
 *   revoked while another note's Drive read was still pending can't be shown.
 * - B4: an answer built from admin-only knowledge is withheld from a reader who is no longer an
 *   admin (the prose can't be split by source either).
 * - S1: live checks run at most RELOAD_CHECK_CONCURRENCY at a time, and the request's signal
 *   cancels database and Drive work.
 * - S4: a reflection answer erased by the 30-day purge reloads as the retention notice.
 *
 * Round 2 (R2-3) replaced the B2 union re-check and its per-answer fallback (which awaited more
 * batches after earlier verdicts were final) with ONE statement, `bsb_snapshot_set_verdicts`,
 * that returns a verdict per answer. It runs after every other async step of the response, for
 * every answer on the page (v2 and legacy, see the reload route), and if it fails every answer
 * with meeting-note refs is redacted.
 */

export const V2_REDACTED_NOTICE =
  'This answer used an approved meeting note that is no longer available to you.';
export const V2_ACCESS_NOTICE = 'This answer used sources that are no longer available to you.';
export const V2_PERFORMANCE_GONE =
  'This reflection answer is no longer available. Reflection answers are erased 30 days after their conversation is deleted.';

export interface V2TurnRow {
  id: string;
  intent: string | null;
  status: string;
  uses_bsb: boolean;
  performance_message_id: string | null;
  /** Set by the database when the reflection answer the turn pointed at was erased (S4). */
  performance_purged_at?: string | null;
}

/** S1: at most this many live note checks (each a Drive read) run at once per reload. */
export const RELOAD_CHECK_CONCURRENCY = 6;

export interface V2Answer {
  content: string;
  citations: Array<StreamSource>;
  status: string;
  redacted: boolean;
}

export interface ReloadDeps {
  supabase: SupabaseClient;
  admin: SupabaseClient;
  scope: RetrievalScope;
  /** Performance answers are read through RLS only for performance admins. */
  canSeePerformance: boolean;
  gate?: Omit<BsbLiveDeps, 'admin' | 'signal'>;
  /** The request's signal: cancels database and Drive work when the client leaves (S1). */
  signal?: AbortSignal;
  /**
   * Shared concurrency cap for live checks. The reload route passes one limiter to the v2 checks
   * and the legacy note checks, so together they stay within RELOAD_CHECK_CONCURRENCY.
   */
  limit?: Limiter;
}

export class ReloadError extends Error {
  constructor() {
    super('Unable to load conversation');
    this.name = 'ReloadError';
  }
}

function refKey(ref: { sourceId: string; version: string; revision: number }): string {
  return `${ref.sourceId}:${ref.version}:${ref.revision}`;
}

export type NoteRef = { sourceId: string; version: string; revision: number };

/** One answer's exact note snapshots, judged together by the final verdict. */
export interface NoteCheck {
  key: string;
  refs: ReadonlyArray<NoteRef>;
}

/** v2 answers with every check done except the final per-answer note verdict. */
export interface PreparedV2Answers {
  answers: Map<string, V2Answer>;
  checks: Array<NoteCheck>;
}

/**
 * Limits of `bsb_snapshot_set_verdicts` (20261212000004), sized for a 500-turn reload: up to 500
 * v2 answers of at most 50 notes plus up to 500 legacy excerpts. A larger request fails closed.
 */
const VERDICT_SETS_MAX = 1000;
const VERDICT_SNAPSHOTS_MAX = 25_500;

/** Rows per `.in()` filter, so a 500-turn reload never builds an oversized request URL. */
const IN_FILTER_BATCH = 100;

export const v2CheckKey = (turnId: string) => `v2:${turnId}`;

/** Runs tasks with at most a fixed number in flight; shared by every live check of a reload. */
export type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

export function createLimiter(limit: number): Limiter {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    if (active >= limit) return;
    const start = queue.shift();
    if (!start) return;
    active += 1;
    start();
  };
  return <T>(task: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      queue.push(() => {
        task()
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            next();
          });
      });
      next();
    });
}

function chunks<T>(items: ReadonlyArray<T>, size: number): Array<Array<T>> {
  const out: Array<Array<T>> = [];
  for (let index = 0; index < items.length; index += size)
    out.push(items.slice(index, index + size));
  return out;
}

/** One live check per distinct note snapshot, a few at a time; null when it fails. */
async function checkNotes(
  deps: ReloadDeps,
  answers: ReadonlyArray<StoredAnswer>
): Promise<Map<string, LiveNote | null>> {
  const refs = new Map<string, NoteRef>();
  for (const answer of answers) for (const ref of answer.bsbRefs) refs.set(refKey(ref), ref);
  const checked = new Map<string, LiveNote | null>();
  const limit = deps.limit ?? createLimiter(RELOAD_CHECK_CONCURRENCY);
  await Promise.all(
    [...refs.entries()].map(([key, ref]) =>
      limit(async () => {
        try {
          const { live } = await gateBsbNotes(
            { ...deps.gate, admin: deps.admin, signal: deps.signal },
            [ref]
          );
          checked.set(key, live.get(ref.sourceId) ?? null);
        } catch {
          checked.set(key, null);
        }
      })
    )
  );
  return checked;
}

/**
 * R2-3: the last database statement of a reload. One call returns a verdict per check (an
 * answer's exact snapshot set: still the same revision, still eligible now). Returns the keys to
 * redact: those refused, and every key when the call fails, is refused or is cancelled.
 */
export async function finalNoteVerdicts(
  admin: SupabaseClient,
  checks: ReadonlyArray<NoteCheck>,
  signal?: AbortSignal
): Promise<Set<string>> {
  const all = new Set(checks.map((check) => check.key));
  if (checks.length === 0) return all;
  const snapshots = checks.reduce((sum, check) => sum + check.refs.length, 0);
  if (
    checks.length > VERDICT_SETS_MAX ||
    snapshots > VERDICT_SNAPSHOTS_MAX ||
    checks.some((check) => check.refs.length === 0 || check.refs.length > SNAPSHOT_SET_MAX)
  ) {
    return all;
  }
  try {
    const call = admin.rpc('bsb_snapshot_set_verdicts', {
      p_sets: checks.map((check) => ({
        key: check.key,
        snapshots: check.refs.map((ref) => ({
          id: ref.sourceId,
          revision: ref.revision,
          version: ref.version,
        })),
      })),
    });
    const { data, error } = await (signal ? call.abortSignal(signal) : call);
    if (error || !Array.isArray(data)) {
      if (error) logDbError('reload_final_verdict', error);
      return all;
    }
    const redact = new Set(all);
    for (const row of data as Array<{ set_key?: unknown; eligible?: unknown }>) {
      if (typeof row.set_key === 'string' && row.eligible === true) redact.delete(row.set_key);
    }
    return redact;
  } catch {
    return all;
  }
}

/** B4: the reader's current knowledge level, from the scope derived on the server. */
function readerAccess(scope: Pick<RetrievalScope, 'allowedAccessLevels'>): KnowledgeAccess {
  return scope.allowedAccessLevels.includes('admin') ? 'admin' : 'all';
}

/** Titles of the knowledge sources the caller can still read (RLS plus the retrieval filters). */
async function readableKnowledge(
  deps: ReloadDeps,
  ids: ReadonlyArray<string>
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (ids.length === 0) return titles;
  for (const batch of chunks(ids, IN_FILTER_BATCH)) {
    let query = deps.supabase
      .from('knowledge_sources')
      .select('id, title')
      .in('id', batch)
      .in('access_level', [...deps.scope.allowedAccessLevels])
      .eq('is_active', true)
      .is('deleted_at', null);
    if (deps.signal) query = query.abortSignal(deps.signal);
    const { data, error } = await query;
    if (error) {
      logDbError('reload_knowledge_titles', error);
      throw new ReloadError();
    }
    for (const row of (data ?? []) as Array<{ id: string; title: string | null }>) {
      titles.set(row.id, row.title ?? 'Untitled');
    }
  }
  return titles;
}

async function performanceAnswers(
  deps: ReloadDeps,
  ids: ReadonlyArray<string>
): Promise<Map<string, { content: string; status: string }>> {
  const answers = new Map<string, { content: string; status: string }>();
  if (ids.length === 0 || !deps.canSeePerformance) return answers;
  for (const batch of chunks(ids, IN_FILTER_BATCH)) {
    let query = deps.supabase
      .from('performance_insight_messages')
      .select('id, content, status')
      .in('id', batch)
      .eq('role', 'assistant');
    if (deps.signal) query = query.abortSignal(deps.signal);
    const { data, error } = await query;
    if (error) {
      logDbError('reload_performance_answers', error);
      throw new ReloadError();
    }
    for (const row of (data ?? []) as Array<{ id: string; content: string; status: string }>) {
      answers.set(row.id, { content: row.content, status: row.status });
    }
  }
  return answers;
}

/**
 * Every v2 check except the final note verdict. The caller runs `finalNoteVerdicts` over
 * `checks` (with any other answers on the page) as its last async step, then `applyNoteVerdicts`.
 */
export async function prepareV2Answers(
  deps: ReloadDeps,
  turns: ReadonlyArray<V2TurnRow>
): Promise<PreparedV2Answers> {
  const result = new Map<string, V2Answer>();
  const checks: Array<NoteCheck> = [];
  // Step 0: a turn that used notes is read only behind the full caller gate.
  const readable = turns.filter((turn) => !turn.uses_bsb || deps.scope.includeBsb);
  for (const turn of turns) {
    if (turn.uses_bsb && !deps.scope.includeBsb) {
      result.set(turn.id, {
        content: V2_REDACTED_NOTICE,
        citations: [],
        status: turn.status,
        redacted: true,
      });
    }
  }

  const stored = readable.length
    ? await readTurnAnswers(
        deps.admin,
        readable.map((turn) => turn.id),
        deps.signal
      )
    : new Map<string, StoredAnswer>();
  if (!stored) throw new ReloadError();

  // B4: an answer drawn from admin-only knowledge is not read further for a non-admin reader.
  const level = readerAccess(deps.scope);
  const aboveReader = (answer: StoredAnswer) =>
    answer.knowledgeAccess === 'admin' && level !== 'admin';
  const usable = [...stored.values()].filter((answer) => !answer.redacted && !aboveReader(answer));
  const [notes, titles, insight] = await Promise.all([
    checkNotes(deps, usable),
    readableKnowledge(deps, [
      ...new Set(
        usable.flatMap((answer) =>
          answer.citations.filter((c) => c.kind === 'knowledge').map((c) => c.sourceId)
        )
      ),
    ]),
    performanceAnswers(
      deps,
      readable.flatMap((turn) => (turn.performance_message_id ? [turn.performance_message_id] : []))
    ),
  ]);

  for (const turn of readable) {
    if (!turn.performance_message_id && turn.performance_purged_at) {
      // S4: the reflection answer was erased by the purge; the pointer was cleared with it.
      result.set(turn.id, {
        content: V2_PERFORMANCE_GONE,
        citations: [],
        status: turn.status,
        redacted: true,
      });
      continue;
    }
    if (turn.performance_message_id) {
      const answer = insight.get(turn.performance_message_id);
      result.set(turn.id, {
        content: answer?.content || V2_PERFORMANCE_GONE,
        citations: [],
        status: answer?.status ?? turn.status,
        redacted: !answer,
      });
      continue;
    }
    const answer = stored.get(turn.id);
    if (!answer) {
      // No stored answer (the write failed after the insert, or never ran): nothing to show.
      result.set(turn.id, { content: '', citations: [], status: turn.status, redacted: false });
      continue;
    }
    if (aboveReader(answer)) {
      result.set(turn.id, {
        content: V2_ACCESS_NOTICE,
        citations: [],
        status: turn.status,
        redacted: true,
      });
      continue;
    }
    const liveNotes = answer.bsbRefs.map((ref) => notes.get(refKey(ref)) ?? null);
    if (answer.redacted || liveNotes.some((note) => note === null)) {
      result.set(turn.id, {
        content: V2_REDACTED_NOTICE,
        citations: [],
        status: turn.status,
        redacted: true,
      });
      continue;
    }
    const noteTitles = new Map(
      liveNotes.flatMap((note) => (note ? [[note.sourceId, note.title] as const] : []))
    );
    const citations: Array<StreamSource> = [];
    for (const citation of answer.citations) {
      const title =
        citation.kind === 'bsb' ? noteTitles.get(citation.sourceId) : titles.get(citation.sourceId);
      // A knowledge source the caller can no longer read is dropped (D16 step 3).
      if (title === undefined) continue;
      citations.push({
        n: citation.n,
        kind: citation.kind,
        sourceId: citation.sourceId,
        title: title.slice(0, 300) || 'Untitled',
        locator: locatorFor(citation),
      });
    }
    result.set(turn.id, {
      content: answer.answer ?? '',
      citations,
      status: turn.status,
      redacted: false,
    });
    if (answer.bsbRefs.length > 0) checks.push({ key: v2CheckKey(turn.id), refs: answer.bsbRefs });
  }
  return { answers: result, checks };
}

/** Redacts every prepared answer whose final note verdict was not a yes. */
export function applyNoteVerdicts(
  prepared: PreparedV2Answers,
  redact: ReadonlySet<string>
): Map<string, V2Answer> {
  const result = new Map(prepared.answers);
  for (const [turnId, answer] of prepared.answers) {
    if (!redact.has(v2CheckKey(turnId))) continue;
    result.set(turnId, {
      content: V2_REDACTED_NOTICE,
      citations: [],
      status: answer.status,
      redacted: true,
    });
  }
  return result;
}

/** A reload of v2 answers alone: prepare, one final verdict, apply. */
export async function loadV2Answers(
  deps: ReloadDeps,
  turns: ReadonlyArray<V2TurnRow>
): Promise<Map<string, V2Answer>> {
  const prepared = await prepareV2Answers(deps, turns);
  const redact = await finalNoteVerdicts(deps.admin, prepared.checks, deps.signal);
  if (deps.signal?.aborted) throw new ReloadError();
  return applyNoteVerdicts(prepared, redact);
}
