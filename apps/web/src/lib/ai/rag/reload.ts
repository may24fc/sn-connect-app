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

type NoteRef = { sourceId: string; version: string; revision: number };

/** Runs `work` over `items`, at most `limit` at a time. */
async function inBatches<T>(
  items: ReadonlyArray<T>,
  limit: number,
  work: (item: T) => Promise<void>
): Promise<void> {
  for (let index = 0; index < items.length; index += limit) {
    await Promise.all(items.slice(index, index + limit).map(work));
  }
}

/** One live check per distinct note snapshot, a few at a time; null when it fails. */
async function checkNotes(
  deps: ReloadDeps,
  answers: ReadonlyArray<StoredAnswer>
): Promise<Map<string, LiveNote | null>> {
  const refs = new Map<string, NoteRef>();
  for (const answer of answers) for (const ref of answer.bsbRefs) refs.set(refKey(ref), ref);
  const checked = new Map<string, LiveNote | null>();
  await inBatches([...refs.entries()], RELOAD_CHECK_CONCURRENCY, async ([key, ref]) => {
    try {
      const { live } = await gateBsbNotes(
        { ...deps.gate, admin: deps.admin, signal: deps.signal },
        [ref]
      );
      checked.set(key, live.get(ref.sourceId) ?? null);
    } catch {
      checked.set(key, null);
    }
  });
  return checked;
}

/** One statement over an exact snapshot set; any error or refusal is false. */
async function snapshotSetEligible(
  deps: ReloadDeps,
  refs: ReadonlyArray<NoteRef>
): Promise<boolean> {
  if (refs.length === 0) return true;
  if (refs.length > SNAPSHOT_SET_MAX) return false;
  const call = deps.admin.rpc('bsb_sources_snapshot_eligible', {
    p_snapshots: refs.map((ref) => ({
      id: ref.sourceId,
      revision: ref.revision,
      version: ref.version,
    })),
  });
  const { data, error } = await (deps.signal ? call.abortSignal(deps.signal) : call);
  if (error) {
    logDbError('reload_snapshot_recheck', error);
    return false;
  }
  return data === true;
}

/**
 * B2: the last step before answers are returned. One statement for every snapshot shown in this
 * response; when it says no (or the set is too large), each answer's own set is checked so one
 * revoked note redacts only the answers that used it. Returns the turn ids to redact.
 */
async function recheckSnapshots(
  deps: ReloadDeps,
  answers: ReadonlyArray<StoredAnswer>
): Promise<Set<string>> {
  const withNotes = answers.filter((answer) => answer.bsbRefs.length > 0);
  const failed = new Set<string>();
  if (withNotes.length === 0) return failed;
  const union = new Map<string, NoteRef>();
  for (const answer of withNotes) for (const ref of answer.bsbRefs) union.set(refKey(ref), ref);
  if (await snapshotSetEligible(deps, [...union.values()])) return failed;
  await inBatches(withNotes, RELOAD_CHECK_CONCURRENCY, async (answer) => {
    if (!(await snapshotSetEligible(deps, answer.bsbRefs))) failed.add(answer.turnId);
  });
  return failed;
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
  let query = deps.supabase
    .from('knowledge_sources')
    .select('id, title')
    .in('id', [...ids])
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
  return titles;
}

async function performanceAnswers(
  deps: ReloadDeps,
  ids: ReadonlyArray<string>
): Promise<Map<string, { content: string; status: string }>> {
  const answers = new Map<string, { content: string; status: string }>();
  if (ids.length === 0 || !deps.canSeePerformance) return answers;
  let query = deps.supabase
    .from('performance_insight_messages')
    .select('id, content, status')
    .in('id', [...ids])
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
  return answers;
}

export async function loadV2Answers(
  deps: ReloadDeps,
  turns: ReadonlyArray<V2TurnRow>
): Promise<Map<string, V2Answer>> {
  const result = new Map<string, V2Answer>();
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
  // B2: last, with nothing awaited after it. Answers whose notes already failed are redacted
  // anyway; the rest are re-checked together.
  const revoked = await recheckSnapshots(
    deps,
    usable.filter((answer) => answer.bsbRefs.every((ref) => notes.get(refKey(ref)) != null))
  );
  if (deps.signal?.aborted) throw new ReloadError();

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
    if (answer.redacted || revoked.has(answer.turnId) || liveNotes.some((note) => note === null)) {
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
  }
  return result;
}
