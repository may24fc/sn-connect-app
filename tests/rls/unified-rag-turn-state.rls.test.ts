import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { anonClient, serviceClient, signInAs } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * Multi-turn PR1 (docs/features/unified-rag-multiturn/plan.md §5 + §12 C3/C4) against the LOCAL
 * stack: the text-free `turn_state` column, its validator, the clear-on-purge trigger,
 * `persist_unified_turn_v2` and `read_unified_turn_state`.
 *
 * - Privileges: anon and authenticated can't execute either RPC (nor the validator or trigger
 *   function); the answer table stays unreadable by every role, the service role included.
 * - Shape: the validator admits only whitelisted keys, enums and UUIDs, within the caps.
 * - Write: every meeting note in the state is in p_bsb_refs; origin is a turn in the same thread
 *   of the same user; the state is part of the replay hash; the old function still works.
 * - Read: answer text only for a complete, knowledge-only v2 answer of an answer-like shape, and
 *   only for the user's own turns in live threads; state masked when redacted.
 * - Purge: revoke, content change, delete, the expiry sweep and the deleted-thread purge each
 *   clear the stored state (checked on the raw row through a postgres session).
 *
 * Fixtures are fictional ("Alex Rivera", "12 Example St"), inserted here and deleted in afterAll.
 */

const service = serviceClient();
const runId = randomUUID();
const prefix = `rls-turn-state-${runId}`;

let superAdmin: Awaited<ReturnType<typeof signInAs>>;
let employee: Awaited<ReturnType<typeof signInAs>>;
let session: SqlSession;
const threads: Array<string> = [];
const notes: Array<string> = [];

type Ref = { kind: 'knowledge' | 'bsb'; sourceId: string };
type TurnState = {
  v: 1;
  shape: string;
  pending: string | null;
  options: Array<Ref>;
  subject: Array<Ref>;
  origin?: string;
};

interface Note {
  id: string;
  version: string;
  revision: number;
}

const knowledgeRef = (): Ref => ({ kind: 'knowledge', sourceId: randomUUID() });
const bsbRef = (note: Note): Ref => ({ kind: 'bsb', sourceId: note.id });
const noteRefs = (...list: Array<Note>) =>
  list.map((note) => ({ sourceId: note.id, version: note.version, revision: note.revision }));

const answerState = (subject: Array<Ref> = []): TurnState => ({
  v: 1,
  shape: 'answer',
  pending: null,
  options: [],
  subject,
});
const optionsState = (options: Array<Ref>, origin?: string): TurnState => ({
  v: 1,
  shape: 'options',
  pending: 'summarize',
  options,
  subject: [],
  ...(origin ? { origin } : {}),
});

const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

async function insertNote(key: string, overrides: Record<string, unknown> = {}): Promise<Note> {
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
      ...overrides,
    })
    .select('id, source_modified_at, content_revision')
    .single();
  if (error || !data) throw error ?? new Error(`no ${key} note`);
  const row = data as { id: string; source_modified_at: string; content_revision: number };
  notes.push(row.id);
  return {
    id: row.id,
    version: new Date(row.source_modified_at).toISOString(),
    revision: Number(row.content_revision),
  };
}

async function threadFor(as: { client: SupabaseClient; userId: string }): Promise<string> {
  const { data, error } = await as.client
    .from('unified_ai_threads')
    .insert({ user_id: as.userId, title: 'Turn-state fixture' })
    .select('id')
    .single();
  if (error) throw error;
  threads.push(data.id as string);
  return data.id as string;
}

/** persist_unified_turn_v2 arguments for a plain knowledge answer in `threadId`. */
function args(threadId: string, overrides: Record<string, unknown> = {}) {
  return {
    p_user_id: superAdmin.userId,
    p_turn_id: randomUUID(),
    p_thread_id: threadId,
    p_question: 'Summarize a document that involves Alex Rivera. What are the main points?',
    p_context_used: 'knowledge',
    p_performance_message_id: null,
    p_intent: 'lookup',
    p_status: 'complete',
    p_answer: 'Fictional knowledge answer.',
    p_citations: [],
    p_model: 'fixture-model',
    p_prompt_tokens: 1,
    p_completion_tokens: 1,
    p_bsb_refs: [],
    p_knowledge_access: 'all',
    p_turn_state: answerState(),
    ...overrides,
  };
}

const persistV2 = (a: Record<string, unknown>) => service.rpc('persist_unified_turn_v2', a);

async function persistOk(a: Record<string, unknown>) {
  const { data, error } = await persistV2(a);
  expect(error).toBeNull();
  return (data as Array<{ stored: boolean; purge_reason: string | null; replayed: boolean }>)[0];
}

type StateRow = {
  turn_id: string;
  redacted: boolean;
  citations: unknown;
  bsb_refs: unknown;
  knowledge_access: string | null;
  turn_state: TurnState | null;
  answer: string | null;
};

async function readState(userId: string, ids: Array<string>): Promise<Array<StateRow>> {
  const { data, error } = await service.rpc('read_unified_turn_state', {
    p_user_id: userId,
    p_turn_ids: ids,
  });
  expect(error).toBeNull();
  return data as Array<StateRow>;
}

async function readOne(turnId: string, userId = superAdmin.userId): Promise<StateRow | undefined> {
  return (await readState(userId, [turnId]))[0];
}

/** The stored row as postgres sees it: `<turn_state or NULL>|<purge_reason or ->`. */
async function raw(turnId: string): Promise<{ state: string; reason: string }> {
  const { out } = await session.run(
    `SELECT coalesce(turn_state::text, 'NULL') || '|' || coalesce(purge_reason, '-') FROM public.unified_ai_turn_answers WHERE turn_id = ${sqlString(turnId)};`
  );
  const [state = '', reason = ''] = out.split('\n').pop()?.split('|') ?? [];
  return { state, reason };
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
});

describe('privileges', () => {
  it('anon and authenticated cannot execute the new functions; service_role can run the two RPCs', async () => {
    const threadId = await threadFor(superAdmin);
    const persistArgs = args(threadId);
    const readArgs = { p_user_id: superAdmin.userId, p_turn_ids: [randomUUID()] };

    const asUser = await superAdmin.client.rpc('persist_unified_turn_v2', persistArgs);
    expect(asUser.error?.code).toBe('42501');
    expect((await anonClient().rpc('persist_unified_turn_v2', persistArgs)).error).not.toBeNull();
    const readAsUser = await superAdmin.client.rpc('read_unified_turn_state', readArgs);
    expect(readAsUser.error?.code).toBe('42501');
    expect((await anonClient().rpc('read_unified_turn_state', readArgs)).error).not.toBeNull();
    // Nothing was written by the refused call.
    expect(await readState(superAdmin.userId, [persistArgs.p_turn_id])).toEqual([]);

    const fns = [
      'persist_unified_turn_v2(uuid, uuid, uuid, text, text, uuid, text, text, text, jsonb, text, integer, integer, jsonb, text, jsonb)',
      'read_unified_turn_state(uuid, uuid[])',
    ];
    const internal = [
      'unified_rag_turn_state_is_valid(jsonb)',
      'unified_ai_turn_answers_clear_state_on_purge()',
    ];
    const rows: Array<string> = [];
    for (const fn of [...fns, ...internal]) {
      const sig = sqlString(`public.${fn}`);
      const { out } = await session.run(
        `SELECT has_function_privilege('anon', ${sig}, 'EXECUTE') || '|' || has_function_privilege('authenticated', ${sig}, 'EXECUTE') || '|' || has_function_privilege('service_role', ${sig}, 'EXECUTE');`
      );
      rows.push(`${fn} ${out.split('\n').pop()?.trim()}`);
    }
    expect(rows.slice(0, 2)).toEqual(fns.map((fn) => `${fn} false|false|true`));
    for (const row of rows.slice(2)) expect(row).toMatch(/ false\|false\|/);
  });

  it('the answer table stays unreadable by every role, the service role included', async () => {
    const threadId = await threadFor(superAdmin);
    await persistOk(args(threadId));
    const asUser = await superAdmin.client.from('unified_ai_turn_answers').select('turn_state');
    expect(asUser.data ?? []).toEqual([]);
    const asAnon = await anonClient().from('unified_ai_turn_answers').select('turn_state');
    expect(asAnon.data ?? []).toEqual([]);
    const asService = await service.from('unified_ai_turn_answers').select('turn_state');
    expect(asService.error?.code).toBe('42501');
    const { out } = await session.run(
      "SELECT relrowsecurity::text || '|' || relforcerowsecurity::text FROM pg_class WHERE oid = 'public.unified_ai_turn_answers'::regclass;"
    );
    expect(out.split('\n').pop()).toBe('true|true');
  });
});

describe('state shape', () => {
  const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const ref = { kind: 'knowledge', sourceId: uuid };
  const base = { v: 1, shape: 'answer', pending: null, options: [], subject: [] };
  const list = { v: 1, shape: 'options', pending: 'summarize', options: [ref], subject: [] };
  const cases: Array<[string, unknown, boolean]> = [
    ['a plain answer', base, true],
    ['an options list with an origin', { ...list, origin: uuid }, true],
    ['a topic list', { ...list, shape: 'topic', pending: 'lookup' }, true],
    [
      'a summary subject',
      { ...base, shape: 'summary', subject: [{ kind: 'bsb', sourceId: uuid }] },
      true,
    ],
    ['eight options', { ...list, options: Array(8).fill(ref) }, true],
    ['an extra top-level key', { ...base, title: 'Alex Rivera' }, false],
    ['an extra ref key', { ...list, options: [{ ...ref, title: 'Alex Rivera' }] }, false],
    [
      'a BSB version in the ref',
      { ...list, options: [{ ...ref, kind: 'bsb', version: '1' }] },
      false,
    ],
    ['free text as the shape', { ...base, shape: 'Alex Rivera listing' }, false],
    ['free text as the pending action', { ...list, pending: 'summarize Alex Rivera' }, false],
    [
      'a name as the source id',
      { ...list, options: [{ kind: 'bsb', sourceId: 'Alex Rivera' }] },
      false,
    ],
    ['an uppercase UUID', { ...list, options: [{ ...ref, sourceId: uuid.toUpperCase() }] }, false],
    ['an unknown ref kind', { ...list, options: [{ ...ref, kind: 'note' }] }, false],
    ['a ref that is a string', { ...list, options: [uuid] }, false],
    ['nine options', { ...list, options: Array(9).fill(ref) }, false],
    ['five subjects', { ...base, subject: Array(5).fill(ref) }, false],
    ['a free-text origin', { ...list, origin: 'turn one' }, false],
    ['version 2', { ...base, v: 2 }, false],
    ['version as a string', { ...base, v: '1' }, false],
    ['a missing subject', { v: 1, shape: 'answer', pending: null, options: [] }, false],
    ['options on an answer', { ...base, options: [ref] }, false],
    ['a pending action on a summary', { ...base, shape: 'summary', pending: 'summarize' }, false],
    ['an array', [base], false],
  ];

  it.each(cases)('validator: %s -> %s', async (_name, state, expected) => {
    const { out } = await session.run(
      `SELECT public.unified_rag_turn_state_is_valid($state$${JSON.stringify(state)}$state$::jsonb)::text;`
    );
    expect(out.split('\n').pop()).toBe(String(expected));
  });

  it('persist refuses an invalid state with a fixed message and writes nothing', async () => {
    const threadId = await threadFor(superAdmin);
    const a = args(threadId, { p_turn_state: { ...answerState(), note: 'Alex Rivera said yes' } });
    const { error } = await persistV2(a);
    expect(error?.code).toBe('22023');
    expect(error?.message).toBe('persist_unified_turn_v2: invalid turn state');
    expect(JSON.stringify(error)).not.toContain('Alex Rivera');
    expect(await readState(superAdmin.userId, [a.p_turn_id])).toEqual([]);
  });

  it('the column refuses text even for a direct write by the table owner', async () => {
    const threadId = await threadFor(superAdmin);
    const a = args(threadId);
    await persistOk(a);
    await expect(
      session.run(
        `UPDATE public.unified_ai_turn_answers SET turn_state = '{"note": "x"}'::jsonb WHERE turn_id = ${sqlString(a.p_turn_id)};`
      )
    ).rejects.toThrow(/unified_ai_turn_answers_turn_state_check/);
  });
});

describe('persist_unified_turn_v2', () => {
  it('requires every meeting note in the state to be in the meeting-note refs', async () => {
    const [listed, unlisted] = [await insertNote('listed'), await insertNote('unlisted')];
    const threadId = await threadFor(superAdmin);
    const base = {
      p_context_used: 'bsb',
      p_intent: 'summarize',
      p_answer: 'Which one do you mean? 1. ... 2. ...',
      p_bsb_refs: noteRefs(listed),
    };
    const refused = await persistV2(
      args(threadId, { ...base, p_turn_state: optionsState([bsbRef(listed), bsbRef(unlisted)]) })
    );
    expect(refused.error?.code).toBe('22023');
    expect(refused.error?.message).toMatch(/must be in the meeting-note refs/);

    const a = args(threadId, {
      ...base,
      p_turn_state: optionsState([bsbRef(listed), knowledgeRef()]),
    });
    expect(await persistOk(a)).toEqual({ stored: true, purge_reason: null, replayed: false });
    expect((await readOne(a.p_turn_id))?.turn_state).toEqual(a.p_turn_state);
  });

  it('origin must be a turn in the same thread owned by the same user', async () => {
    const threadId = await threadFor(superAdmin);
    const first = args(threadId, { p_turn_state: optionsState([knowledgeRef()]) });
    await persistOk(first);

    const otherThread = await threadFor(superAdmin);
    const otherTurn = args(otherThread);
    await persistOk(otherTurn);
    const employeeThread = await threadFor(employee);
    const employeeTurn = args(employeeThread, { p_user_id: employee.userId });
    await persistOk(employeeTurn);

    for (const origin of [otherTurn.p_turn_id, employeeTurn.p_turn_id, randomUUID()]) {
      const { error } = await persistV2(
        args(threadId, { p_turn_state: optionsState([knowledgeRef()], origin) })
      );
      expect(error?.message).toBe('persist_unified_turn_v2: invalid origin turn');
    }
    const ok = args(threadId, { p_turn_state: optionsState([knowledgeRef()], first.p_turn_id) });
    await persistOk(ok);
    expect((await readOne(ok.p_turn_id))?.turn_state?.origin).toBe(first.p_turn_id);
  });

  it('binds the state to the replay hash', async () => {
    const threadId = await threadFor(superAdmin);
    const a = args(threadId, { p_turn_state: answerState([knowledgeRef()]) });
    await persistOk(a);
    expect(await persistOk(a)).toEqual({ stored: true, purge_reason: null, replayed: true });
    const differs = await persistV2({ ...a, p_turn_state: answerState([knowledgeRef()]) });
    expect(differs.error?.code).toBe('UTR01');
    const dropped = await persistV2({ ...a, p_turn_state: null });
    expect(dropped.error?.code).toBe('UTR01');
    expect((await readOne(a.p_turn_id))?.turn_state).toEqual(a.p_turn_state);
  });

  it('without a state, hashes like persist_unified_turn (a retry through either is a replay)', async () => {
    const threadId = await threadFor(superAdmin);
    const a = args(threadId, { p_turn_state: null });
    await persistOk(a);
    const { p_turn_state: _omit, ...oldArgs } = a;
    const viaOld = await service.rpc('persist_unified_turn', oldArgs);
    expect(viaOld.error).toBeNull();
    expect(viaOld.data).toEqual([{ stored: true, purge_reason: null, replayed: true }]);
  });

  it('stores no state when the answer is stored purged', async () => {
    const note = await insertNote('withdrawn-at-write');
    expect(
      (
        await service
          .from('bsb_okf_sources')
          .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
          .eq('id', note.id)
      ).error
    ).toBeNull();
    const threadId = await threadFor(superAdmin);
    const a = args(threadId, {
      p_context_used: 'bsb',
      p_intent: 'summarize',
      p_bsb_refs: noteRefs(note),
      p_turn_state: { ...answerState([bsbRef(note)]), shape: 'summary' },
    });
    expect(await persistOk(a)).toEqual({
      stored: false,
      purge_reason: 'bsb_source_withdrawn',
      replayed: false,
    });
    expect(await raw(a.p_turn_id)).toEqual({ state: 'NULL', reason: 'bsb_source_withdrawn' });
  });

  it('the old persist_unified_turn still works and stores no state', async () => {
    const threadId = await threadFor(superAdmin);
    const { p_turn_state: _omit, ...oldArgs } = args(threadId);
    const { data, error } = await service.rpc('persist_unified_turn', oldArgs);
    expect(error).toBeNull();
    expect(data).toEqual([{ stored: true, purge_reason: null, replayed: false }]);
    const row = await readOne(oldArgs.p_turn_id);
    expect(row).toMatchObject({ redacted: false, turn_state: null, answer: null });
  });
});

describe('read_unified_turn_state', () => {
  it('returns the answer only for a complete, knowledge-only v2 answer of an answer-like shape', async () => {
    const note = await insertNote('read-bsb');
    const threadId = await threadFor(superAdmin);
    const replayable = args(threadId, { p_answer: 'Expense claims are due in 4 weeks.' });
    const summary = args(threadId, {
      p_intent: 'summarize',
      p_turn_state: { ...answerState([knowledgeRef()]), shape: 'summary' },
    });
    const usedNotes = args(threadId, {
      p_answer: 'Fictional answer that read a meeting note.',
      p_bsb_refs: noteRefs(note),
      p_turn_state: answerState([bsbRef(note)]),
    });
    const aborted = args(threadId, { p_status: 'aborted' });
    const failed = args(threadId, { p_status: 'error' });
    const options = args(threadId, {
      p_intent: 'summarize',
      p_turn_state: optionsState([knowledgeRef()]),
    });
    const fixed = args(threadId, {
      p_intent: 'chitchat',
      p_turn_state: { ...answerState(), shape: 'fixed' },
    });
    const combined = args(threadId, { p_context_used: 'combined' });
    const all = [replayable, summary, usedNotes, aborted, failed, options, fixed, combined];
    for (const a of all) await persistOk(a);

    const rows = new Map(
      (
        await readState(
          superAdmin.userId,
          all.map((a) => a.p_turn_id)
        )
      ).map((r) => [r.turn_id, r])
    );
    expect(rows.size).toBe(all.length);
    expect(rows.get(replayable.p_turn_id)).toMatchObject({
      redacted: false,
      answer: 'Expense claims are due in 4 weeks.',
      turn_state: answerState(),
      knowledge_access: 'all',
    });
    expect(rows.get(summary.p_turn_id)?.answer).toBe('Fictional knowledge answer.');
    for (const a of [usedNotes, aborted, failed, options, fixed, combined]) {
      const row = rows.get(a.p_turn_id);
      expect(row?.redacted).toBe(false);
      expect(row?.answer).toBeNull();
      expect(row?.turn_state).toEqual(a.p_turn_state);
    }
    expect(rows.get(usedNotes.p_turn_id)?.bsb_refs).toEqual([
      { sourceId: note.id, version: expect.any(String), revision: note.revision },
    ]);
  });

  it("returns nothing for another user's turn or a deleted or closing thread", async () => {
    const employeeThread = await threadFor(employee);
    const employeeTurn = args(employeeThread, { p_user_id: employee.userId });
    await persistOk(employeeTurn);
    expect(await readState(superAdmin.userId, [employeeTurn.p_turn_id])).toEqual([]);
    expect(await readState(employee.userId, [employeeTurn.p_turn_id])).toHaveLength(1);

    const deletedThread = await threadFor(superAdmin);
    const deletedTurn = args(deletedThread);
    await persistOk(deletedTurn);
    const closingThread = await threadFor(superAdmin);
    const closingTurn = args(closingThread);
    await persistOk(closingTurn);
    await service
      .from('unified_ai_threads')
      .update({ deleted_at: at(0) })
      .eq('id', deletedThread);
    await service
      .from('unified_ai_threads')
      .update({ closing_at: at(0) })
      .eq('id', closingThread);
    expect(
      await readState(superAdmin.userId, [deletedTurn.p_turn_id, closingTurn.p_turn_id])
    ).toEqual([]);
  });

  it('refuses more than 200 ids and a missing user', async () => {
    const tooMany = Array.from({ length: 201 }, () => randomUUID());
    const big = await service.rpc('read_unified_turn_state', {
      p_user_id: superAdmin.userId,
      p_turn_ids: tooMany,
    });
    expect(big.error?.code).toBe('22023');
    const noUser = await service.rpc('read_unified_turn_state', {
      p_user_id: null,
      p_turn_ids: [randomUUID()],
    });
    expect(noUser.error?.code).toBe('22023');
  });
});

describe('every purge path clears the stored state', () => {
  /** A complete options turn listing `note`, persisted for the super admin. */
  async function optionsTurnFor(note: Note) {
    const threadId = await threadFor(superAdmin);
    const a = args(threadId, {
      p_context_used: 'bsb',
      p_intent: 'summarize',
      p_answer: 'Which one do you mean?',
      p_bsb_refs: noteRefs(note),
      p_turn_state: optionsState([bsbRef(note), knowledgeRef()]),
    });
    await persistOk(a);
    expect((await raw(a.p_turn_id)).state).not.toBe('NULL');
    expect((await readOne(a.p_turn_id))?.turn_state).toEqual(a.p_turn_state);
    return a;
  }

  async function expectCleared(turnId: string, reason: string) {
    expect(await raw(turnId)).toEqual({ state: 'NULL', reason });
    expect(await readOne(turnId)).toMatchObject({
      redacted: true,
      turn_state: null,
      answer: null,
      citations: [],
      bsb_refs: [],
    });
  }

  it('revoke', async () => {
    const note = await insertNote('revoke');
    const a = await optionsTurnFor(note);
    await service
      .from('bsb_okf_sources')
      .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
      .eq('id', note.id);
    await expectCleared(a.p_turn_id, 'bsb_source_withdrawn');
  });

  it('content change', async () => {
    const note = await insertNote('change');
    const a = await optionsTurnFor(note);
    await service
      .from('bsb_okf_sources')
      .update({ okf: parseOkfV02('Different fictional content for the 12 Example St note.') })
      .eq('id', note.id);
    await expectCleared(a.p_turn_id, 'bsb_source_changed');
  });

  it('delete', async () => {
    const note = await insertNote('delete');
    const a = await optionsTurnFor(note);
    await service.from('bsb_okf_sources').delete().eq('id', note.id);
    expect(await raw(a.p_turn_id)).toEqual({ state: 'NULL', reason: 'bsb_source_deleted' });
    expect(await readOne(a.p_turn_id)).toMatchObject({ redacted: true, turn_state: null });
  });

  it('expiry sweep (masked on read at once, erased by the sweep)', async () => {
    const expiresAt = Date.now() + 4_000;
    const note = await insertNote('expiry', { expires_at: new Date(expiresAt).toISOString() });
    const a = await optionsTurnFor(note);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt - Date.now()) + 500));

    // Expired with no row update: the state is still stored but never read.
    expect((await raw(a.p_turn_id)).state).not.toBe('NULL');
    expect(await readOne(a.p_turn_id)).toMatchObject({ redacted: true, turn_state: null });

    for (let i = 0; i < 5 && (await raw(a.p_turn_id)).state !== 'NULL'; i++) {
      const { error } = await service.rpc('sweep_ineligible_bsb_content_v3', {
        p_limit: 1000,
        p_after: null,
      });
      expect(error).toBeNull();
    }
    expect(await raw(a.p_turn_id)).toEqual({ state: 'NULL', reason: 'bsb_source_ineligible' });
  }, 60_000);

  it('deleted-thread retention purge', async () => {
    const threadId = await threadFor(superAdmin);
    const a = args(threadId, { p_turn_state: answerState([knowledgeRef()]) });
    await persistOk(a);
    expect((await raw(a.p_turn_id)).state).not.toBe('NULL');
    await service
      .from('unified_ai_threads')
      .update({ deleted_at: at(-8 * 24 * 3_600_000) })
      .eq('id', threadId);

    let drained = false;
    for (let i = 0; i < 20 && !drained; i++) {
      const { data, error } = await service.rpc('purge_deleted_thread_answers_v2', {
        p_limit: 500,
      });
      expect(error).toBeNull();
      drained = (data as Array<{ drained: boolean }>)[0]?.drained === true;
    }
    expect(drained).toBe(true);
    expect(await raw(a.p_turn_id)).toEqual({ state: 'NULL', reason: 'thread_retention' });
  }, 60_000);
});
