import { randomUUID } from 'node:crypto';
import { FIXED_TURN_STATE, type TurnState } from '@/lib/ai/rag/conversation';
import { WITHHELD_REPLY } from '@/lib/ai/rag/generate';
import { persistTurn } from '@/lib/ai/rag/persist';
import { resolveRetrievalScope } from '@/lib/ai/rag/scope';
import type { StreamEvent } from '@/lib/ai/rag/stream-events';
import {
  type TurnOutcome,
  contextUsed,
  mergeProvenance,
  reconcileProvenance,
  runRagTurn,
} from '@/lib/ai/rag/turn';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { anonClient, serviceClient, signInAs } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * Multi-turn PR4 round 1 against the LOCAL stack (plan §13; migrations 20261213000001-2):
 *
 * - B1: `bsb_caller_snapshots_eligible`, the final pre-planner check. Service role only; per
 *   exact snapshot, true only for an eligible caller (admin role, active, confirmed email: the
 *   persist predicate) AND a note eligible at exactly that revision and version.
 * - B2: a document summary chosen after a replayed meeting-note answer is stored with the note's
 *   refs, so withdrawing the note redacts it, a demotion hides it, and neither state reader
 *   returns it as a knowledge-only answer.
 * - B3: the same note at two snapshots (planner provenance vs the answer's own use), in both
 *   orderings, goes through the REAL persist (`persistTurn` → `persist_unified_turn_v2`): the
 *   reconciled turn keeps the OLDER snapshot without the incompatible citation or state, so
 *   persist reaches its redaction branch instead of raising.
 *
 * Fixtures are fictional ("Alex Rivera", "12 Example St"), inserted here and deleted in afterAll.
 */

const service = serviceClient();
const runId = randomUUID();
const prefix = `rls-turn-provenance-${runId}`;

let superAdmin: Awaited<ReturnType<typeof signInAs>>;
let employee: Awaited<ReturnType<typeof signInAs>>;
let session: SqlSession;
const threads: Array<string> = [];
const notes: Array<string> = [];
const createdUserIds: Array<string> = [];

type Account = { client: SupabaseClient; userId: string };
interface Snapshot {
  sourceId: string;
  version: string;
  revision: number;
}

const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
const asSet = (snapshot: Snapshot) => ({
  id: snapshot.sourceId,
  revision: snapshot.revision,
  version: snapshot.version,
});

async function fictionalAdmin(tag: string): Promise<Account> {
  const email = `rls-turn-provenance-${tag}-${runId}@example.test`;
  const password = randomUUID();
  const created = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) throw created.error ?? new Error('no user');
  const userId = created.data.user.id;
  createdUserIds.push(userId);
  expect(
    (await service.from('users').update({ role: 'admin', status: 'active' }).eq('id', userId)).error
  ).toBeNull();
  const client = anonClient();
  expect((await client.auth.signInWithPassword({ email, password })).error).toBeNull();
  return { client, userId };
}

async function current(id: string): Promise<Snapshot> {
  const { data, error } = await service
    .from('bsb_okf_sources')
    .select('id, source_modified_at, content_revision')
    .eq('id', id)
    .single();
  if (error || !data) throw error ?? new Error('no note');
  const row = data as { id: string; source_modified_at: string; content_revision: number };
  return {
    sourceId: row.id,
    version: new Date(row.source_modified_at).toISOString(),
    revision: Number(row.content_revision),
  };
}

async function insertNote(key: string): Promise<Snapshot> {
  const now = new Date().toISOString();
  const { data, error } = await service
    .from('bsb_okf_sources')
    .insert({
      drive_file_id: `${prefix}-${key}`,
      title: `Alex Rivera - 12 Example St ${key} ${runId}`,
      source_modified_at: at(-3_600_000),
      source_owner_email: 'owner@example.test',
      classification: 'Imported Google Doc',
      retention_rule: 'never',
      processor: 'openai',
      acl_checked_at: now,
      decided_at: now,
      decision: 'approved',
      approval_origin: 'auto',
      import_source: 'auto',
      imported_by: null,
      reviewer_id: null,
      okf: parseOkfV02(`Alex Rivera walked through the fictional 12 Example St ${key} plan.`),
    })
    .select('id')
    .single();
  if (error || !data) throw error ?? new Error(`no ${key} note`);
  notes.push((data as { id: string }).id);
  return current((data as { id: string }).id);
}

/** Edits the note (a new approved version): its revision moves on; returns the new snapshot. */
async function edit(note: Snapshot): Promise<Snapshot> {
  const { error } = await service
    .from('bsb_okf_sources')
    .update({ source_modified_at: at(-60_000) })
    .eq('id', note.sourceId);
  expect(error).toBeNull();
  const next = await current(note.sourceId);
  expect(next.revision).toBeGreaterThan(note.revision);
  return next;
}

async function threadFor(as: Account): Promise<string> {
  const { data, error } = await as.client
    .from('unified_ai_threads')
    .insert({ user_id: as.userId, title: 'Turn provenance fixture' })
    .select('id')
    .single();
  if (error) throw error;
  threads.push(data.id as string);
  return data.id as string;
}

async function check(userId: string | null, snapshots: Array<Snapshot>) {
  return service.rpc('bsb_caller_snapshots_eligible', {
    p_user_id: userId,
    p_snapshots: snapshots.map(asSet),
  });
}

async function verdicts(userId: string, snapshots: Array<Snapshot>): Promise<Array<boolean>> {
  const { data, error } = await check(userId, snapshots);
  expect(error).toBeNull();
  const rows = data as Array<{ source_id: string; source_revision: number; eligible: boolean }>;
  return snapshots.map(
    (snapshot) =>
      rows.find(
        (row) =>
          row.source_id === snapshot.sourceId && Number(row.source_revision) === snapshot.revision
      )?.eligible ?? false
  );
}

/** A finished turn as `runTurn` returns it (before `runRagTurn` reconciles its provenance). */
function ran(overrides: Partial<TurnOutcome>): TurnOutcome {
  return {
    intent: 'lookup',
    intentSource: 'model',
    status: 'complete',
    text: 'Fictional answer about 12 Example St [1].',
    sources: [],
    citations: [],
    valid: [1],
    removed: [],
    removedCount: 0,
    markerCount: 1,
    abstained: false,
    refused: null,
    bsbRefs: [],
    provenanceRefs: [],
    knowledgeAccess: 'all',
    turnState: FIXED_TURN_STATE,
    metrics: {
      candidates: 1,
      selected: 1,
      bsbDropped: {},
      bsbLimitDenied: false,
      broadened: false,
      scopeOverridden: false,
      mapMissed: 0,
      deadlineHit: false,
      planSource: 'model',
      planAction: 'answer',
      planConfidence: 'high',
      planRefs: 0,
      planFallback: null,
      referentsOffered: 0,
      replayedAnswers: 1,
      replayedNoteAnswers: 1,
      plannerTextUsed: true,
      provenanceNotes: 0,
      clarified: false,
      scopedNoBroaden: false,
      rewriteUngrounded: false,
      catalogCoerced: false,
      executedAction: 'answer',
      admittedKinds: 'any',
      pickMiss: null,
      referentsDropped: {},
      stateMissing: 0,
      stateReadFailed: false,
    },
    usage: { inputTokens: 1, outputTokens: 1 },
    model: 'fixture-model',
    ...overrides,
  };
}

/** The route's persist call for a reconciled outcome (the route's own `contextUsed`). */
async function persistOutcome(as: Account, threadId: string, outcome: TurnOutcome) {
  return persistTurn(service, as.userId, {
    turnId: randomUUID(),
    threadId,
    question: 'And the second point?',
    contextUsed: contextUsed(outcome),
    performanceMessageId: null,
    intent: outcome.intent,
    status: outcome.status === 'delegated' ? 'complete' : outcome.status,
    answer: outcome.text,
    citations: outcome.citations,
    model: outcome.model,
    promptTokens: 1,
    completionTokens: 1,
    bsbRefs: outcome.bsbRefs,
    knowledgeAccess: outcome.knowledgeAccess,
    turnState: outcome.turnState,
  });
}

function noteCitation(snapshot: Snapshot) {
  return {
    n: 1,
    kind: 'bsb' as const,
    sourceId: snapshot.sourceId,
    chunkIndex: 0,
    revision: snapshot.revision,
    version: snapshot.version,
    start: 0,
    end: 10,
    sha256: 'a'.repeat(64),
  };
}

function noteSource(snapshot: Snapshot) {
  return {
    n: 1,
    kind: 'bsb' as const,
    sourceId: snapshot.sourceId,
    title: 'Alex Rivera - 12 Example St',
    date: null,
    version: snapshot.version,
    revision: snapshot.revision,
    chunkIndex: 0,
    text: 'Fictional note text.',
    startOffset: 0,
    endOffset: 10,
    sha256: 'a'.repeat(64),
  };
}

async function readState(name: string, userId: string, ids: Array<string>) {
  const { data, error } = await service.rpc(name, { p_user_id: userId, p_turn_ids: ids });
  expect(error).toBeNull();
  return data as Array<{ turn_id: string; answer: string | null; redacted: boolean }>;
}

beforeAll(async () => {
  superAdmin = await signInAs('super_admin');
  employee = await signInAs('employee');
  session = SqlSession.open();
});

afterAll(async () => {
  await session?.close();
  if (threads.length) await service.from('unified_ai_threads').delete().in('id', threads);
  if (notes.length) await service.from('bsb_okf_sources').delete().in('id', notes);
  for (const id of createdUserIds) await service.auth.admin.deleteUser(id);
});

describe('B1: bsb_caller_snapshots_eligible (the final pre-planner check)', () => {
  it('anon and authenticated cannot execute it; the service role can', async () => {
    const note = await insertNote('privileges');
    const call = (client: SupabaseClient) =>
      client.rpc('bsb_caller_snapshots_eligible', {
        p_user_id: superAdmin.userId,
        p_snapshots: [asSet(note)],
      });
    expect((await call(anonClient())).error).not.toBeNull();
    expect((await call(employee.client)).error?.code).toBe('42501');
    expect((await call(superAdmin.client)).error?.code).toBe('42501');
    expect((await call(service)).error).toBeNull();
    const sig = sqlString('public.bsb_caller_snapshots_eligible(uuid, jsonb)');
    const { out } = await session.run(
      `SELECT has_function_privilege('anon', ${sig}, 'EXECUTE') || '|' || has_function_privilege('authenticated', ${sig}, 'EXECUTE') || '|' || has_function_privilege('service_role', ${sig}, 'EXECUTE');`
    );
    expect(out.split('\n').pop()?.trim()).toBe('false|false|true');
  });

  it('refuses a missing user, an empty set and more than 50 snapshots', async () => {
    const note = await insertNote('limits');
    expect((await check(null, [note])).error?.code).toBe('22023');
    expect((await check(superAdmin.userId, [])).error?.code).toBe('22023');
    const many = Array.from({ length: 51 }, () => note);
    expect((await check(superAdmin.userId, many)).error?.code).toBe('22023');
  });

  it('per snapshot: only the exact current snapshot of an eligible note passes', async () => {
    const owner = await fictionalAdmin('snapshots');
    const kept = await insertNote('kept');
    const moved = await insertNote('moved');
    const old = { ...moved };
    const now = await edit(moved);
    const revoked = await insertNote('revoked');
    await service
      .from('bsb_okf_sources')
      .update({ revoked_at: at(0) })
      .eq('id', revoked.sourceId);
    const stale = { ...revoked };
    expect(await verdicts(owner.userId, [kept, old, now])).toEqual([true, false, true]);
    // Both fields must match: the current revision at the old version, and the reverse, fail.
    expect(await verdicts(owner.userId, [{ ...now, version: old.version }])).toEqual([false]);
    expect(await verdicts(owner.userId, [{ ...now, revision: old.revision }])).toEqual([false]);
    expect((await verdicts(owner.userId, [stale]))[0]).toBe(false);
  });

  it('per snapshot: a note that expired at its current snapshot (no new revision) fails', async () => {
    const owner = await fictionalAdmin('expiry');
    const expiring = await insertNote('expiring');
    const { error } = await service
      .from('bsb_okf_sources')
      .update({ expires_at: at(1_500) })
      .eq('id', expiring.sourceId);
    expect(error).toBeNull();
    const snapshot = await current(expiring.sourceId);
    expect(await verdicts(owner.userId, [snapshot])).toEqual([true]);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    // Same revision and version: only the eligibility check (at clock time) can refuse it.
    expect(await current(expiring.sourceId)).toEqual(snapshot);
    expect(await verdicts(owner.userId, [snapshot])).toEqual([false]);
  });

  it('X1: one statement, one snapshot: a demotion committed while the call waits is seen', async () => {
    const owner = await fictionalAdmin('one-statement');
    const note = await insertNote('one-statement');
    expect(await verdicts(owner.userId, [note])).toEqual([true]);
    const blocker = SqlSession.open();
    try {
      // Hold the note table so the call waits before it reads any note. A body that read the
      // caller in an earlier statement would already hold "admin" when the demotion commits.
      await blocker.run('BEGIN; LOCK TABLE public.bsb_okf_sources IN ACCESS EXCLUSIVE MODE;');
      const pending = Promise.resolve(check(owner.userId, [note]));
      await blocker.waitForLockWaiter('bsb_caller_snapshots_eligible', pending);
      await blocker.run(
        `UPDATE public.users SET role = 'employee' WHERE id = ${sqlString(owner.userId)}; COMMIT;`
      );
      const { data, error } = await pending;
      expect(error).toBeNull();
      expect((data as Array<{ eligible: boolean }>).map((row) => row.eligible)).toEqual([false]);
    } finally {
      await blocker.run('ROLLBACK;').catch(() => undefined);
      await blocker.close();
      await service.from('users').update({ role: 'admin' }).eq('id', owner.userId);
    }
    expect(await verdicts(owner.userId, [note])).toEqual([true]);
  });

  it('the caller gate: an employee, a demoted, inactive or unconfirmed admin gets false for every note', async () => {
    const owner = await fictionalAdmin('caller');
    const note = await insertNote('caller');
    expect(await verdicts(owner.userId, [note])).toEqual([true]);
    expect(await verdicts(employee.userId, [note])).toEqual([false]);

    await service.from('users').update({ role: 'employee' }).eq('id', owner.userId);
    expect(await verdicts(owner.userId, [note])).toEqual([false]);
    await service.from('users').update({ role: 'admin' }).eq('id', owner.userId);
    expect(await verdicts(owner.userId, [note])).toEqual([true]);

    await service.from('users').update({ status: 'inactive' }).eq('id', owner.userId);
    expect(await verdicts(owner.userId, [note])).toEqual([false]);
    await service.from('users').update({ status: 'active' }).eq('id', owner.userId);

    await service
      .from('users')
      .update({ deleted_at: at(0) })
      .eq('id', owner.userId);
    expect(await verdicts(owner.userId, [note])).toEqual([false]);
    await service.from('users').update({ deleted_at: null }).eq('id', owner.userId);

    await session.run(
      `UPDATE auth.users SET email_confirmed_at = NULL WHERE id = ${sqlString(owner.userId)};`
    );
    try {
      expect(await verdicts(owner.userId, [note])).toEqual([false]);
    } finally {
      await session.run(
        `UPDATE auth.users SET email_confirmed_at = now() WHERE id = ${sqlString(owner.userId)};`
      );
    }
    expect(await verdicts(owner.userId, [note])).toEqual([true]);
  });
});

describe('B2: a document summary chosen after a replayed note answer carries the note', () => {
  it('is stored with the note refs; withdrawal redacts it, demotion hides it, no reader treats it as knowledge-only', async () => {
    const owner = await fictionalAdmin('structure');
    const note = await insertNote('structure');
    const threadId = await threadFor(owner);
    const documentId = randomUUID();
    // The plan's structure (summarize the subject document) came after the replayed note answer:
    // the turn ran no planner text, but executing the plan stamped the replayed note (B2).
    const outcome = reconcileProvenance(
      ran({
        intent: 'summarize',
        text: 'Fictional document summary [1].',
        sources: [
          {
            n: 1,
            kind: 'knowledge',
            sourceId: documentId,
            title: 'Staff Leave Policy',
            date: null,
            version: at(-86_400_000),
            revision: null,
            chunkIndex: 0,
            text: 'Fictional policy text.',
            startOffset: null,
            endOffset: null,
            sha256: 'b'.repeat(64),
          },
        ],
        citations: [{ n: 1, kind: 'knowledge', sourceId: documentId, chunkIndex: 0 }],
        provenanceRefs: [note],
        turnState: {
          v: 1,
          shape: 'summary',
          pending: null,
          options: [],
          subject: [{ kind: 'knowledge', sourceId: documentId }],
        } as TurnState,
        metrics: { ...ran({}).metrics, plannerTextUsed: false, planAction: 'summarize' },
      })
    );
    expect(outcome.bsbRefs).toEqual([note]);
    const stored = await persistOutcome(owner, threadId, outcome);
    expect(stored).toMatchObject({ ok: true, stored: true });
    const { data: turns } = await service
      .from('unified_ai_turns')
      .select('id, uses_bsb, context_used')
      .eq('thread_id', threadId);
    const turn = (turns as Array<{ id: string; uses_bsb: boolean; context_used: string }>)[0];
    expect(turn).toMatchObject({ uses_bsb: true, context_used: 'combined' });

    // v2 returns it to the eligible admin only as a note-backed answer (with its refs).
    const v2 = await readState('read_unified_turn_state_v2', owner.userId, [turn?.id ?? '']);
    expect(v2[0]).toMatchObject({ answer: 'Fictional document summary [1].', redacted: false });
    expect((v2[0] as unknown as { bsb_refs: Array<unknown> }).bsb_refs).toHaveLength(1);
    // v1 never returns its answer (it isn't knowledge-only).
    const v1 = await readState('read_unified_turn_state', owner.userId, [turn?.id ?? '']);
    expect(v1[0]?.answer).toBeNull();

    // Demotion hides the turn from the state read.
    await service.from('users').update({ role: 'employee' }).eq('id', owner.userId);
    expect(await readState('read_unified_turn_state_v2', owner.userId, [turn?.id ?? ''])).toEqual(
      []
    );
    await service.from('users').update({ role: 'admin' }).eq('id', owner.userId);

    // Withdrawing the note redacts it.
    await service
      .from('bsb_okf_sources')
      .update({ revoked_at: at(0) })
      .eq('id', note.sourceId);
    const after = await readState('read_unified_turn_state_v2', owner.userId, [turn?.id ?? '']);
    expect(after[0]).toMatchObject({ answer: null, redacted: true });
  });
});

describe('B3: one note at two snapshots, through the real persist', () => {
  it.each([
    ['the planner read the older snapshot, the answer used the newer', 'older-provenance'],
    ['the planner read the newer snapshot, the answer used the older', 'newer-provenance'],
  ])('%s: the turn keeps the older dependency and persist redacts it', async (_label, order) => {
    const owner = await fictionalAdmin(`conflict-${order}`);
    const first = await insertNote(`conflict-${order}`);
    const second = await edit(first);
    const [provenance, used] = order === 'older-provenance' ? [first, second] : [second, first];
    const threadId = await threadFor(owner);
    const raw = ran({
      sources: [noteSource(used)],
      citations: [noteCitation(used)],
      bsbRefs: [used],
      provenanceRefs: [provenance],
      turnState: {
        v: 1,
        shape: 'answer',
        pending: null,
        options: [],
        subject: [{ kind: 'bsb', sourceId: used.sourceId }],
      } as TurnState,
    });

    // Without reconciling, one ref per note can't match the citation: persist raises.
    const unreconciled = { ...raw, bsbRefs: mergeProvenance(raw.bsbRefs, raw.provenanceRefs) };
    const refused = await persistOutcome(owner, threadId, unreconciled);
    if (order === 'older-provenance') expect(refused).toMatchObject({ ok: false });

    const outcome = reconcileProvenance(raw);
    expect(outcome.metrics.provenanceConflict).toBe(true);
    expect(outcome.text).toBe(WITHHELD_REPLY);
    expect(outcome.citations).toEqual([]);
    expect(outcome.turnState).toEqual(FIXED_TURN_STATE);
    expect(outcome.bsbRefs).toEqual([first]);
    const stored = await persistOutcome(owner, threadId, outcome);
    expect(stored).toMatchObject({ ok: true, stored: false, purgeReason: 'bsb_source_changed' });
  });
});

describe('X2: a server-rendered list after a replayed note answer, through the real turn and persist', () => {
  it('the note moves during planning and the catalog reads the new revision: nothing note-derived is streamed, and the turn is redacted', async () => {
    const owner = await fictionalAdmin('catalog-conflict');
    const first = await insertNote('catalog-conflict');
    const { data: row } = await service
      .from('bsb_okf_sources')
      .select('title')
      .eq('id', first.sourceId)
      .single();
    const title = String((row as { title: string }).title);
    const threadId = await threadFor(owner);
    const notUsed = () => {
      throw new Error('not used by a catalog turn');
    };
    const turn = runRagTurn(
      {
        callerId: owner.userId,
        supabase: owner.client,
        admin: service,
        scope: await resolveRetrievalScope({
          supabase: owner.client,
          user: { id: owner.userId, email: 'owner@example.test', email_confirmed_at: at(-1) },
          role: 'admin',
        }),
        embed: notUsed,
        search: notUsed,
        intentCall: null,
        // The planner call is where the note moves: a new approved version, a new revision.
        plannerCall: async () => {
          await edit(first);
          return {
            action: 'catalog',
            refs: [],
            standaloneQuery: 'What meeting notes are there?',
            subqueries: [],
            sourceKinds: 'any',
            confidence: 'high',
          };
        },
        mapCall: notUsed,
        stream: notUsed,
        // Drive reports whatever version the row now holds.
        gate: {
          readVersion: async (fileId) => {
            const { data } = await service
              .from('bsb_okf_sources')
              .select('source_modified_at')
              .eq('drive_file_id', fileId)
              .single();
            return String((data as { source_modified_at: string }).source_modified_at);
          },
        },
        consumeBsbLimit: async () => true,
      },
      {
        // Must be a bare collection request (`isBareCollectionRequest`, review r5): any other
        // wording coerces the planner's catalog to an answer, which never reaches `fixed`.
        question: 'what meeting notes do you have?',
        history: ['What was decided at the 12 Example St meeting?'],
        conversation: {
          cited: [],
          list: null,
          subject: [],
          metrics: { stateMissing: 0, stateReadFailed: false, dropped: {} },
          replay: [
            {
              turn: 1,
              text: 'Alex Rivera agreed the 12 Example St plan [1].',
              cited: [],
              notes: [first],
              usesDocuments: false,
              knowledgeAccess: 'all',
            },
          ],
        },
      }
    );
    const events: Array<StreamEvent> = [];
    let next = await turn.next();
    while (!next.done) {
      events.push(next.value);
      next = await turn.next();
    }
    const outcome = next.value;
    // Non-vacuous: the note was replayed, the plan ran, and the catalog saw the new revision.
    expect(outcome.metrics.replayedNoteAnswers).toBe(1);
    expect(outcome.metrics.planAction).toBe('catalog');
    expect(outcome.metrics.catalogCoerced).toBe(false);
    expect(outcome.status).toBe('complete');
    expect(outcome.metrics.provenanceConflict).toBe(true);
    expect(JSON.stringify(events)).not.toContain(title);
    expect(outcome.text).toBe(WITHHELD_REPLY);
    expect(outcome.turnState).toEqual(FIXED_TURN_STATE);
    expect(outcome.bsbRefs.filter((ref) => ref.sourceId === first.sourceId)).toEqual([first]);
    const stored = await persistOutcome(owner, threadId, outcome);
    expect(stored).toMatchObject({ ok: true, stored: false, purgeReason: 'bsb_source_changed' });
  });
});
