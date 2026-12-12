import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { type BsbLiveDeps, type LiveNote, gateBsbNotes } from './bsb-live';
import { type StoredAnswer, logDbError, readTurnAnswers } from './persist';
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
 */

export const V2_REDACTED_NOTICE =
  'This answer used an approved meeting note that is no longer available to you.';
export const V2_PERFORMANCE_GONE =
  'This reflection answer is no longer available. Reflection answers are erased 30 days after their conversation is deleted.';

export interface V2TurnRow {
  id: string;
  intent: string | null;
  status: string;
  uses_bsb: boolean;
  performance_message_id: string | null;
}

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
  gate?: Omit<BsbLiveDeps, 'admin'>;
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

/** One live check per distinct note snapshot, in parallel; null when it fails. */
async function checkNotes(
  deps: ReloadDeps,
  answers: ReadonlyArray<StoredAnswer>
): Promise<Map<string, LiveNote | null>> {
  const refs = new Map<string, { sourceId: string; version: string; revision: number }>();
  for (const answer of answers) for (const ref of answer.bsbRefs) refs.set(refKey(ref), ref);
  const checked = new Map<string, LiveNote | null>();
  await Promise.all(
    [...refs.entries()].map(async ([key, ref]) => {
      try {
        const { live } = await gateBsbNotes({ ...deps.gate, admin: deps.admin }, [ref]);
        checked.set(key, live.get(ref.sourceId) ?? null);
      } catch {
        checked.set(key, null);
      }
    })
  );
  return checked;
}

/** Titles of the knowledge sources the caller can still read (RLS plus the retrieval filters). */
async function readableKnowledge(
  deps: ReloadDeps,
  ids: ReadonlyArray<string>
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (ids.length === 0) return titles;
  const { data, error } = await deps.supabase
    .from('knowledge_sources')
    .select('id, title')
    .in('id', [...ids])
    .in('access_level', [...deps.scope.allowedAccessLevels])
    .eq('is_active', true)
    .is('deleted_at', null);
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
  const { data, error } = await deps.supabase
    .from('performance_insight_messages')
    .select('id, content, status')
    .in('id', [...ids])
    .eq('role', 'assistant');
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
        readable.map((turn) => turn.id)
      )
    : new Map<string, StoredAnswer>();
  if (!stored) throw new ReloadError();

  const usable = [...stored.values()].filter((answer) => !answer.redacted);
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
  }
  return result;
}
