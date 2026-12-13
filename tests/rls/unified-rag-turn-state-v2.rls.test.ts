import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { anonClient, serviceClient, signInAs } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * Multi-turn PR4 (docs/features/unified-rag-multiturn/plan.md §13, migration 20261213000001)
 * against the LOCAL stack: `read_unified_turn_state_v2`, which also returns the answer of a
 * meeting-note or mixed turn, so a follow-up can resolve "the second point" of it. The server then
 * re-gates every note at the returned snapshot before any replay (unit-tested in TypeScript).
 *
 * - Privileges: anon and authenticated can't execute it; the service role can.
 * - The same rows as v1 (the turn select policy, predicate for predicate, plus no closing thread),
 *   the same columns, and v1 unchanged (still knowledge-only).
 * - A meeting-note answer only under the full meeting-note caller gate (admin role now, active
 *   account, confirmed email), and only with its snapshots; never for an employee.
 * - None for a redacted (revoked, changed) turn, another user's turn, a deleted or closing thread,
 *   or any turn touching staff reflections (context, pointer or stored reflection answer).
 *
 * Fixtures are fictional ("Alex Rivera", "12 Example St"), inserted here and deleted in afterAll.
 */

const service = serviceClient();
const runId = randomUUID();
const prefix = `rls-turn-state-v2-${runId}`;

let superAdmin: Awaited<ReturnType<typeof signInAs>>;
let employee: Awaited<ReturnType<typeof signInAs>>;
let session: SqlSession;
const threads: Array<string> = [];
const notes: Array<string> = [];
const insightConversations: Array<string> = [];
const createdUserIds: Array<string> = [];

type Account = { client: SupabaseClient; userId: string };

interface Note {
  id: string;
  version: string;
  revision: number;
}

type Ref = { kind: 'knowledge' | 'bsb'; sourceId: string };

const answerState = (subject: Array<Ref> = [], shape = 'answer') => ({
  v: 1,
  shape,
  pending: null,
  options: [],
  subject,
});
const bsbRef = (note: Note): Ref => ({ kind: 'bsb', sourceId: note.id });
const noteRefs = (...list: Array<Note>) =>
  list.map((note) => ({ sourceId: note.id, version: note.version, revision: note.revision }));
const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

const V1_COLUMNS = [
  'answer',
  'bsb_refs',
  'citations',
  'knowledge_access',
  'redacted',
  'turn_id',
  'turn_state',
];

/** A fictional, active, email-confirmed admin whose account the test may change. */
async function fictionalAdmin(tag: string): Promise<Account> {
  const email = `rls-turn-state-v2-${tag}-${runId}@example.test`;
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

async function insertNote(key: string): Promise<Note> {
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

async function threadFor(as: Account): Promise<string> {
  const { data, error } = await as.client
    .from('unified_ai_threads')
    .insert({ user_id: as.userId, title: 'Turn-state v2 fixture' })
    .select('id')
    .single();
  if (error) throw error;
  threads.push(data.id as string);
  return data.id as string;
}

/** The caller's own reflection answer (the pointer fixture). */
async function insightMessage(userId: string): Promise<string> {
  const conversation = await service
    .from('performance_insight_conversations')
    .insert({
      user_id: userId,
      evaluation_kind: 'five_percent',
      period_key: '2026-11',
      title: 'Fixture',
    })
    .select('id')
    .single();
  if (conversation.error) throw conversation.error;
  insightConversations.push(conversation.data.id as string);
  const message = await service
    .from('performance_insight_messages')
    .insert({
      conversation_id: conversation.data.id,
      user_id: userId,
      role: 'assistant',
      content: 'Fictional reflection answer.',
    })
    .select('id')
    .single();
  if (message.error) throw message.error;
  return message.data.id as string;
}

/** persist_unified_turn_v2 arguments for a plain knowledge answer. */
function args(threadId: string, userId: string, overrides: Record<string, unknown> = {}) {
  return {
    p_user_id: userId,
    p_turn_id: randomUUID(),
    p_thread_id: threadId,
    p_question: 'What did Alex Rivera agree for 12 Example St?',
    p_context_used: 'knowledge',
    p_performance_message_id: null,
    p_intent: 'lookup',
    p_status: 'complete',
    p_answer: 'Fictional document answer.',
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

/** A complete meeting-note answer (context `bsb`) that recorded `note`. */
function noteAnswer(threadId: string, userId: string, note: Note, text: string) {
  return args(threadId, userId, {
    p_context_used: 'bsb',
    p_answer: text,
    p_bsb_refs: noteRefs(note),
    p_turn_state: answerState([bsbRef(note)]),
  });
}

async function persistOk(a: Record<string, unknown>) {
  const { data, error } = await service.rpc('persist_unified_turn_v2', a);
  expect(error).toBeNull();
  return (data as Array<{ stored: boolean; purge_reason: string | null }>)[0];
}

type StateRow = Record<string, unknown> & { turn_id: string; answer: string | null };

async function read(
  name: 'read_unified_turn_state_v2' | 'read_unified_turn_state',
  userId: string,
  ids: Array<string>
): Promise<Map<string, StateRow>> {
  const { data, error } = await service.rpc(name, { p_user_id: userId, p_turn_ids: ids });
  expect(error).toBeNull();
  return new Map((data as Array<StateRow>).map((row) => [row.turn_id, row]));
}

const readV2 = (userId: string, ids: Array<string>) =>
  read('read_unified_turn_state_v2', userId, ids);

beforeAll(async () => {
  superAdmin = await signInAs('super_admin');
  employee = await signInAs('employee');
  session = SqlSession.open();
});

afterAll(async () => {
  await session?.close();
  if (threads.length) await service.from('unified_ai_threads').delete().in('id', threads);
  if (insightConversations.length) {
    await service.from('performance_insight_conversations').delete().in('id', insightConversations);
  }
  if (notes.length) await service.from('bsb_okf_sources').delete().in('id', notes);
  for (const id of createdUserIds) await service.auth.admin.deleteUser(id);
});

describe('read_unified_turn_state_v2: privileges', () => {
  it('anon and authenticated cannot execute it; the service role can', async () => {
    const call = (client: SupabaseClient) =>
      client.rpc('read_unified_turn_state_v2', {
        p_user_id: superAdmin.userId,
        p_turn_ids: [randomUUID()],
      });
    expect((await call(anonClient())).error).not.toBeNull();
    expect((await call(employee.client)).error?.code).toBe('42501');
    expect((await call(superAdmin.client)).error?.code).toBe('42501');
    expect((await call(service)).error).toBeNull();
    const sig = sqlString('public.read_unified_turn_state_v2(uuid, uuid[])');
    const { out } = await session.run(
      `SELECT has_function_privilege('anon', ${sig}, 'EXECUTE') || '|' || has_function_privilege('authenticated', ${sig}, 'EXECUTE') || '|' || has_function_privilege('service_role', ${sig}, 'EXECUTE');`
    );
    expect(out.split('\n').pop()?.trim()).toBe('false|false|true');
  });

  it('refuses more than 200 ids and a missing user', async () => {
    const big = await service.rpc('read_unified_turn_state_v2', {
      p_user_id: superAdmin.userId,
      p_turn_ids: Array.from({ length: 201 }, () => randomUUID()),
    });
    expect(big.error?.code).toBe('22023');
    const noUser = await service.rpc('read_unified_turn_state_v2', {
      p_user_id: null,
      p_turn_ids: [randomUUID()],
    });
    expect(noUser.error?.code).toBe('22023');
  });
});

describe('read_unified_turn_state_v2: answers', () => {
  it('returns meeting-note, mixed and document answers to an eligible admin; v1 stays knowledge-only', async () => {
    const note = await insertNote('equal');
    const threadId = await threadFor(superAdmin);
    const notes1 = noteAnswer(threadId, superAdmin.userId, note, '1. Four week campaign.');
    const combined = args(threadId, superAdmin.userId, {
      p_context_used: 'combined',
      p_answer: 'Fictional mixed answer.',
      p_bsb_refs: noteRefs(note),
      p_turn_state: answerState([bsbRef(note)], 'compare'),
    });
    const documents = args(threadId, superAdmin.userId);
    const options = args(threadId, superAdmin.userId, {
      p_intent: 'summarize',
      p_context_used: 'bsb',
      p_bsb_refs: noteRefs(note),
      p_turn_state: {
        ...answerState(),
        shape: 'options',
        pending: 'summarize',
        options: [bsbRef(note)],
      },
    });
    const aborted = noteAnswer(threadId, superAdmin.userId, note, 'Partial.');
    aborted.p_status = 'aborted';
    const all = [notes1, combined, documents, options, aborted];
    for (const a of all) await persistOk(a);
    const ids = all.map((a) => a.p_turn_id);

    const v2 = await readV2(superAdmin.userId, ids);
    expect(v2.size).toBe(all.length);
    expect(v2.get(notes1.p_turn_id)).toMatchObject({
      redacted: false,
      answer: '1. Four week campaign.',
      bsb_refs: [{ sourceId: note.id, version: expect.any(String), revision: note.revision }],
    });
    expect(v2.get(combined.p_turn_id)?.answer).toBe('Fictional mixed answer.');
    expect(v2.get(documents.p_turn_id)?.answer).toBe('Fictional document answer.');
    expect(v2.get(options.p_turn_id)?.answer).toBeNull();
    expect(v2.get(aborted.p_turn_id)?.answer).toBeNull();
    for (const row of v2.values()) expect(Object.keys(row).sort()).toEqual(V1_COLUMNS);

    // v1 is unchanged: the same rows and columns, meeting-note answers withheld.
    const v1 = await read('read_unified_turn_state', superAdmin.userId, ids);
    expect([...v1.keys()].sort()).toEqual([...v2.keys()].sort());
    expect(v1.get(notes1.p_turn_id)?.answer).toBeNull();
    expect(v1.get(combined.p_turn_id)?.answer).toBeNull();
    expect(v1.get(documents.p_turn_id)?.answer).toBe('Fictional document answer.');
    for (const row of v1.values()) expect(Object.keys(row).sort()).toEqual(V1_COLUMNS);
  });

  it('a non-admin never gets a meeting-note answer (demoted: no row at all)', async () => {
    const owner = await fictionalAdmin('demoted');
    const note = await insertNote('demoted');
    const threadId = await threadFor(owner);
    const a = noteAnswer(threadId, owner.userId, note, 'Fictional note answer.');
    const documents = args(threadId, owner.userId);
    await persistOk(a);
    await persistOk(documents);
    expect((await readV2(owner.userId, [a.p_turn_id])).get(a.p_turn_id)?.answer).toBe(
      'Fictional note answer.'
    );
    await service.from('users').update({ role: 'employee' }).eq('id', owner.userId);
    const demoted = await readV2(owner.userId, [a.p_turn_id, documents.p_turn_id]);
    expect([...demoted.keys()]).toEqual([documents.p_turn_id]);
    expect(demoted.get(documents.p_turn_id)?.answer).toBe('Fictional document answer.');
  });

  it('the full caller gate: an inactive admin or one without a confirmed email gets no note answer', async () => {
    const owner = await fictionalAdmin('gate');
    const note = await insertNote('gate');
    const threadId = await threadFor(owner);
    const a = noteAnswer(threadId, owner.userId, note, 'Fictional gated note answer.');
    const documents = args(threadId, owner.userId);
    await persistOk(a);
    await persistOk(documents);
    const answers = async () => {
      const rows = await readV2(owner.userId, [a.p_turn_id, documents.p_turn_id]);
      return [rows.get(a.p_turn_id)?.answer ?? null, rows.get(documents.p_turn_id)?.answer];
    };
    expect(await answers()).toEqual(['Fictional gated note answer.', 'Fictional document answer.']);

    await service.from('users').update({ status: 'inactive' }).eq('id', owner.userId);
    // The row is still visible (the role predicate), but the note answer is withheld.
    expect(await answers()).toEqual([null, 'Fictional document answer.']);
    await service.from('users').update({ status: 'active' }).eq('id', owner.userId);
    expect(await answers()).toEqual(['Fictional gated note answer.', 'Fictional document answer.']);

    await session.run(
      `UPDATE auth.users SET email_confirmed_at = NULL WHERE id = ${sqlString(owner.userId)};`
    );
    try {
      expect(await answers()).toEqual([null, 'Fictional document answer.']);
    } finally {
      await session.run(
        `UPDATE auth.users SET email_confirmed_at = now() WHERE id = ${sqlString(owner.userId)};`
      );
    }
  });

  it('a revoked or changed note redacts the turn: no answer and no refs', async () => {
    const revoked = await insertNote('revoked');
    const changed = await insertNote('changed');
    const threadId = await threadFor(superAdmin);
    const a = noteAnswer(threadId, superAdmin.userId, revoked, 'Revoked answer.');
    const b = noteAnswer(threadId, superAdmin.userId, changed, 'Changed answer.');
    await persistOk(a);
    await persistOk(b);
    await service
      .from('bsb_okf_sources')
      .update({ revoked_at: at(0) })
      .eq('id', revoked.id);
    await service
      .from('bsb_okf_sources')
      .update({ source_modified_at: at(-60_000) })
      .eq('id', changed.id);
    const rows = await readV2(superAdmin.userId, [a.p_turn_id, b.p_turn_id]);
    for (const id of [a.p_turn_id, b.p_turn_id]) {
      expect(rows.get(id)).toMatchObject({
        redacted: true,
        answer: null,
        turn_state: null,
        bsb_refs: [],
      });
    }
  });

  it("returns nothing for another user's turn or a deleted or closing thread", async () => {
    const note = await insertNote('owner');
    const other = await fictionalAdmin('other');
    const otherThread = await threadFor(other);
    const otherTurn = noteAnswer(otherThread, other.userId, note, 'Someone else’s answer.');
    await persistOk(otherTurn);
    expect((await readV2(superAdmin.userId, [otherTurn.p_turn_id])).size).toBe(0);

    const deleted = await threadFor(superAdmin);
    const closing = await threadFor(superAdmin);
    const inDeleted = noteAnswer(deleted, superAdmin.userId, note, 'Deleted thread.');
    const inClosing = noteAnswer(closing, superAdmin.userId, note, 'Closing thread.');
    await persistOk(inDeleted);
    await persistOk(inClosing);
    await service
      .from('unified_ai_threads')
      .update({ deleted_at: at(0) })
      .eq('id', deleted);
    await service
      .from('unified_ai_threads')
      .update({ closing_at: at(0) })
      .eq('id', closing);
    expect((await readV2(superAdmin.userId, [inDeleted.p_turn_id, inClosing.p_turn_id])).size).toBe(
      0
    );
  });

  it('never returns the answer of a turn that touches staff reflections', async () => {
    const owner = await fictionalAdmin('reflections');
    const threadId = await threadFor(owner);
    const pointer = await insightMessage(owner.userId);
    // Each of these is an answer-like, complete v2 turn; only its reflection field differs.
    const performanceContext = args(threadId, owner.userId, { p_context_used: 'performance' });
    const withPointer = args(threadId, owner.userId, { p_performance_message_id: pointer });
    const withStoredReflection = args(threadId, owner.userId);
    const control = args(threadId, owner.userId);
    const all = [performanceContext, withPointer, withStoredReflection, control];
    for (const a of all) await persistOk(a);
    await session.run(
      `UPDATE public.unified_ai_turns SET performance_answer = 'Fictional reflection text.' WHERE id = ${sqlString(withStoredReflection.p_turn_id)};`
    );
    const rows = await readV2(
      owner.userId,
      all.map((a) => a.p_turn_id)
    );
    expect(rows.size).toBe(all.length);
    expect(rows.get(control.p_turn_id)?.answer).toBe('Fictional document answer.');
    for (const a of [performanceContext, withPointer, withStoredReflection]) {
      expect(rows.get(a.p_turn_id)?.answer).toBeNull();
    }
  });
});
