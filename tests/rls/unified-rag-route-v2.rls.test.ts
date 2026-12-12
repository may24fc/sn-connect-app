import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';

/**
 * PR4 real-stack checks against the LOCAL stack: the real v2 route handler and the real reload
 * handler, with the caller's real RLS session, the real service-role client, the real persist and
 * read RPCs, the real RLS policies, rate limits and audit writes.
 *
 * Mocked at the boundary only: `runRagTurn` (no model or embedding call; it returns a fabricated
 * outcome over real fixture ids) and the Drive version read used by the reload's live check.
 *
 * Round 1 of the PR4 review adds: the atomic, idempotent persist (B1), the final snapshot-set
 * re-check on reload (B2), the reflection link compare-and-set and thread delete (B3), the
 * access-level redaction after a demotion (B4) and the purge notice through reload (S4).
 *
 * Round 2 adds: the service-role-only persist for a verified user with a payload-bound replay
 * (R2-1), FOR UPDATE on the thread (R2-2), the one final per-answer verdict over v2 and legacy
 * answers (R2-3) and the closing flag that thread delete sets before collecting links (R2-4).
 *
 * Fixtures are fictional, inserted here and deleted in afterAll.
 */

const state = vi.hoisted(() => ({
  client: null as unknown,
  events: [] as Array<Record<string, unknown>>,
  outcome: null as unknown,
  scopes: [] as Array<{ allowedAccessLevels: ReadonlyArray<string>; includeBsb: boolean }>,
  drive: new Map<string, string>(),
  /** Drive reads that wait for the test to release them (B2). */
  hold: new Map<string, Promise<void>>(),
  driveCalls: [] as Array<string>,
}));

vi.mock('@/lib/supabase/server', async () => {
  const { serviceClient: makeService } = await import('./local-supabase');
  return {
    createSupabaseServerClient: async () => state.client,
    createSupabaseAdminClient: () => makeService(),
  };
});
vi.mock('@/lib/ai/rag/turn', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/ai/rag/turn')>()),
  runRagTurn: async function* (deps: { scope: (typeof state.scopes)[number] }) {
    state.scopes.push(deps.scope);
    for (const event of state.events) yield event;
    return state.outcome;
  },
}));
vi.mock('@/lib/bsb/drive', () => ({
  readDocVersion: async (fileId: string) => {
    state.driveCalls.push(fileId);
    const held = state.hold.get(fileId);
    if (held) await held;
    const version = state.drive.get(fileId);
    if (!version) throw new Error('fixture: no such Doc');
    return version;
  },
}));

import {
  DELETE as deleteThread,
  GET as reload,
} from '../../apps/web/src/app/api/ai/unified-chat/conversations/[context]/[id]/route';
import { POST } from '../../apps/web/src/app/api/ai/unified-chat/route';
import {
  V2_ACCESS_NOTICE,
  V2_PERFORMANCE_GONE,
  V2_REDACTED_NOTICE,
} from '../../apps/web/src/lib/ai/rag/reload';
import { streamSourceSchema } from '../../apps/web/src/lib/ai/rag/stream-events';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';

const service = serviceClient();
const runId = randomUUID();
const prefix = `rls-route-v2-${runId}`;

let superAdmin: Awaited<ReturnType<typeof signInAs>>;
let admin: Awaited<ReturnType<typeof signInAs>>;
let employee: Awaited<ReturnType<typeof signInAs>>;
const threads: Array<string> = [];
const notes: Array<string> = [];
const knowledge: Record<'all' | 'admin', string> = { all: '', admin: '' };
const insightConversations: Array<string> = [];
const savedEnv: Record<string, string | undefined> = {};
const createdUserIds: Array<string> = [];

interface Note {
  id: string;
  fileId: string;
  version: string;
  revision: number;
  title: string;
}

async function insertNote(key: string): Promise<Note> {
  const now = new Date().toISOString();
  const fileId = `${prefix}-${key}`;
  const { data, error } = await service
    .from('bsb_okf_sources')
    .insert({
      drive_file_id: fileId,
      title: `Route fixture ${key} ${runId}`,
      source_modified_at: new Date(Date.now() - 3_600_000).toISOString(),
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
      okf: parseOkfV02(`The ${key} fixture team agreed on a fictional plan.\n\nNothing else.`),
    })
    .select('id, title, source_modified_at, content_revision')
    .single();
  if (error || !data) throw error ?? new Error(`no ${key} note`);
  const row = data as {
    id: string;
    title: string;
    source_modified_at: string;
    content_revision: number;
  };
  notes.push(row.id);
  const version = new Date(row.source_modified_at).toISOString();
  state.drive.set(fileId, version);
  return { id: row.id, fileId, version, revision: row.content_revision, title: row.title };
}

async function insertKnowledge(level: 'all' | 'admin'): Promise<string> {
  const { data, error } = await service
    .from('knowledge_sources')
    .insert({
      title: `Route fixture ${level} doc ${runId}`,
      source_type: 'manual',
      content: 'Fictional fixture content.',
      processing_status: 'ready',
      is_active: true,
      access_level: level,
    })
    .select('id')
    .single();
  if (error || !data) throw error ?? new Error(`no ${level} doc`);
  return (data as { id: string }).id;
}

function outcome(overrides: Record<string, unknown>) {
  return {
    intent: 'lookup',
    intentSource: 'rules',
    status: 'complete',
    text: 'Fictional answer [1].',
    sources: [],
    citations: [],
    valid: [1],
    removed: [],
    removedCount: 0,
    markerCount: 1,
    abstained: false,
    refused: null,
    bsbRefs: [],
    metrics: {
      candidates: 1,
      selected: 1,
      bsbDropped: {},
      bsbLimitDenied: false,
      broadened: false,
      scopeOverridden: false,
      mapMissed: 0,
      deadlineHit: false,
      planSource: 'none',
      pickMiss: null,
      referentsDropped: {},
      stateMissing: 0,
      stateReadFailed: false,
    },
    usage: { inputTokens: 10, outputTokens: 5 },
    model: 'fixture-model',
    knowledgeAccess: 'all',
    turnState: { v: 1, shape: 'answer', pending: null, options: [], subject: [] },
    ...overrides,
  };
}

const knowledgeSource = (id: string) => ({
  n: 1,
  kind: 'knowledge',
  sourceId: id,
  title: 'x',
  date: null,
  version: '1',
  revision: null,
  chunkIndex: 0,
  text: 'x',
  startOffset: null,
  endOffset: null,
  sha256: null,
});

const bsbCitation = (n: number, note: Note) => ({
  n,
  kind: 'bsb',
  sourceId: note.id,
  chunkIndex: 0,
  revision: note.revision,
  version: note.version,
  start: 0,
  end: 20,
  sha256: 'b'.repeat(64),
});

async function ask(
  as: { client: SupabaseClient },
  body: Record<string, unknown>
): Promise<{ status: number; frames: Array<Record<string, unknown>> }> {
  state.client = as.client;
  const response = await POST(
    new NextRequest('http://localhost/api/ai/unified-chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
  const text = await response.text();
  const frames = response.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n\n')
        .filter((frame) => frame.startsWith('data: '))
        .map((frame) => JSON.parse(frame.slice(6)) as Record<string, unknown>)
    : [];
  for (const frame of frames) if (frame.type === 'meta') threads.push(frame.threadId as string);
  return { status: response.status, frames };
}

async function load(as: { client: SupabaseClient }, threadId: string) {
  state.client = as.client;
  const response = await reload(new Request(`http://localhost/x/${threadId}`), {
    params: Promise.resolve({ context: 'unified', id: threadId }),
  });
  const body = (await response.json()) as {
    data?: { messages: Array<Record<string, unknown>> };
  };
  const answers = (body.data?.messages ?? []).filter((message) => message.role === 'assistant');
  return { status: response.status, answers };
}

function turnIdOf(frames: Array<Record<string, unknown>>): string {
  const meta = frames.find((frame) => frame.type === 'meta');
  if (!meta) throw new Error('no meta frame');
  return meta.turnId as string;
}

beforeAll(async () => {
  for (const key of ['AI_CHAT_SUPER_ADMIN_ONLY', 'OPENAI_API_KEY']) {
    savedEnv[key] = process.env[key];
  }
  process.env.AI_CHAT_SUPER_ADMIN_ONLY = 'false';
  // Never used: the turn is mocked. Only the 503 gate reads it.
  process.env.OPENAI_API_KEY = 'fixture-key-not-used';
  superAdmin = await signInAs('super_admin');
  admin = await signInAs('admin');
  employee = await signInAs('employee');
  knowledge.all = await insertKnowledge('all');
  knowledge.admin = await insertKnowledge('admin');
});

afterAll(async () => {
  if (threads.length) await service.from('unified_ai_threads').delete().in('id', threads);
  if (insightConversations.length) {
    await service.from('performance_insight_conversations').delete().in('id', insightConversations);
  }
  if (notes.length) await service.from('bsb_okf_sources').delete().in('id', notes);
  await service
    .from('knowledge_sources')
    .delete()
    .in('id', Object.values(knowledge).filter(Boolean));
  for (const id of createdUserIds) await service.auth.admin.deleteUser(id);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The persist RPC's arguments for a plain knowledge answer in `threadId`, for its owner. */
function persistArgs(threadId: string, overrides: Record<string, unknown> = {}) {
  return {
    p_user_id: superAdmin.userId,
    p_turn_id: randomUUID(),
    p_thread_id: threadId,
    p_question: 'Fixture persist question?',
    p_context_used: 'knowledge',
    p_performance_message_id: null,
    p_intent: 'lookup',
    p_status: 'complete',
    p_answer: 'Fixture persisted answer.',
    p_citations: [],
    p_model: 'fixture-model',
    p_prompt_tokens: 1,
    p_completion_tokens: 1,
    p_bsb_refs: [],
    p_knowledge_access: 'all',
    ...overrides,
  };
}

async function threadFor(as: { client: SupabaseClient; userId: string }): Promise<string> {
  const { data, error } = await as.client
    .from('unified_ai_threads')
    .insert({ user_id: as.userId, title: 'Round-1 fixture' })
    .select('id')
    .single();
  if (error) throw error;
  threads.push(data.id as string);
  return data.id as string;
}

/** R2-1: the persist is a service-role call; the route makes it after its own gates. */
const persist = (args: Record<string, unknown>) => service.rpc('persist_unified_turn', args);

async function storedAnswer(turnId: string): Promise<Record<string, unknown> | undefined> {
  const { data, error } = await service.rpc('read_unified_turn_answers_v2', {
    p_turn_ids: [turnId],
  });
  if (error) throw error;
  return (data as Array<Record<string, unknown>>)[0];
}

describe('v2 route on the local stack', () => {
  it('persists through the RPC and reloads the answer with readable titles', async () => {
    state.events = [{ type: 'delta', text: 'Fictional answer [1].' }];
    state.outcome = outcome({
      sources: [knowledgeSource(knowledge.all)],
      citations: [{ n: 1, kind: 'knowledge', sourceId: knowledge.all, chunkIndex: 0 }],
    });
    const { status, frames } = await ask(superAdmin, { message: 'What does the fixture doc say?' });
    expect(status).toBe(200);
    expect(frames.at(-1)?.type).toBe('done');
    const turnId = turnIdOf(frames);

    const { data: turn } = await service
      .from('unified_ai_turns')
      .select('answer_version, intent, status, uses_bsb, knowledge_answer')
      .eq('id', turnId)
      .single();
    expect(turn).toEqual({
      answer_version: 2,
      intent: 'lookup',
      status: 'complete',
      uses_bsb: false,
      knowledge_answer: null,
    });
    // The owner can't read the answer table directly (function access only).
    const direct = await superAdmin.client.from('unified_ai_turn_answers').select('answer');
    expect(direct.data ?? []).toEqual([]);

    const threadId = frames[0]?.threadId as string;
    const reloaded = await load(superAdmin, threadId);
    expect(reloaded.status).toBe(200);
    expect(reloaded.answers).toHaveLength(1);
    expect(reloaded.answers[0]).toMatchObject({
      content: 'Fictional answer [1].',
      version: 2,
      citations: [
        expect.objectContaining({
          n: 1,
          kind: 'knowledge',
          sourceId: knowledge.all,
          title: `Route fixture all doc ${runId}`,
        }),
      ],
    });
    // The PR5 contract: the stream's own names and strict source shape.
    const answer = reloaded.answers[0] as Record<string, unknown>;
    expect(answer).toMatchObject({ answerVersion: 2, validCitations: [1], usesBsb: false });
    const sources = answer.sources as Array<unknown>;
    expect(sources).toHaveLength(1);
    for (const source of sources) expect(streamSourceSchema.parse(source)).toEqual(source);
    expect(sources[0]).toEqual({
      n: 1,
      kind: 'knowledge',
      sourceId: knowledge.all,
      title: `Route fixture all doc ${runId}`,
      locator: expect.any(String),
    });
  });

  it('returns 404 for another user thread on send and on reload', async () => {
    state.events = [];
    state.outcome = outcome({});
    const own = await ask(superAdmin, { message: 'Fixture ownership question?' });
    const threadId = own.frames[0]?.threadId as string;
    const turnsBefore = await service
      .from('unified_ai_turns')
      .select('id')
      .eq('thread_id', threadId);

    const foreign = await ask(employee, { message: 'Injected question?', threadId });
    expect(foreign.status).toBe(404);
    expect((await load(employee, threadId)).status).toBe(404);
    const turnsAfter = await service
      .from('unified_ai_turns')
      .select('id')
      .eq('thread_id', threadId);
    expect(turnsAfter.data).toHaveLength(turnsBefore.data?.length ?? -1);
  });

  it('redacts a reloaded answer after its note is revoked, and after its Doc changes', async () => {
    const revoked = await insertNote('revoked');
    const edited = await insertNote('edited');
    const threadIds: Array<string> = [];
    for (const note of [revoked, edited]) {
      state.events = [];
      state.outcome = outcome({
        text: 'Fictional note answer [1].',
        citations: [bsbCitation(1, note)],
        bsbRefs: [{ sourceId: note.id, version: note.version, revision: note.revision }],
      });
      const { frames } = await ask(superAdmin, { message: 'What did the fixture meeting agree?' });
      expect(frames.at(-1)?.type).toBe('done');
      threadIds.push(frames[0]?.threadId as string);
    }

    for (const [index, note] of [revoked, edited].entries()) {
      const before = await load(superAdmin, threadIds[index] as string);
      expect(before.answers[0]).toMatchObject({
        content: 'Fictional note answer [1].',
        citations: [expect.objectContaining({ kind: 'bsb', sourceId: note.id, title: note.title })],
      });
    }

    await service
      .from('bsb_okf_sources')
      .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
      .eq('id', revoked.id);
    state.drive.set(edited.fileId, new Date(Date.now()).toISOString());

    for (const threadId of threadIds) {
      const after = await load(superAdmin, threadId);
      expect(after.answers[0]).toMatchObject({
        content: V2_REDACTED_NOTICE,
        citations: [],
        redacted: true,
      });
    }
  });

  it('gives an employee no BSB scope and drops admin-only docs from a reloaded answer', async () => {
    state.events = [];
    state.outcome = outcome({
      text: 'Fictional answer [1] [2].',
      sources: [knowledgeSource(knowledge.all)],
      citations: [
        { n: 1, kind: 'knowledge', sourceId: knowledge.all, chunkIndex: 0 },
        { n: 2, kind: 'knowledge', sourceId: knowledge.admin, chunkIndex: 0 },
      ],
    });
    state.scopes.length = 0;
    const { frames } = await ask(employee, { message: 'What do the fixture docs say?' });
    expect(frames.at(-1)?.type).toBe('done');
    expect(state.scopes[0]).toMatchObject({ allowedAccessLevels: ['all'], includeBsb: false });

    const reloaded = await load(employee, frames[0]?.threadId as string);
    const citations = reloaded.answers[0]?.citations as Array<{ sourceId: string }>;
    expect(citations.map((citation) => citation.sourceId)).toEqual([knowledge.all]);
  });
});

describe('performance pointer policy (20261212000001)', () => {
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

  async function ownThread(as: { client: SupabaseClient; userId: string }): Promise<string> {
    const { data, error } = await as.client
      .from('unified_ai_threads')
      .insert({ user_id: as.userId, title: 'Pointer fixture' })
      .select('id')
      .single();
    if (error) throw error;
    threads.push(data.id as string);
    return data.id as string;
  }

  it('accepts a pointer to your own insight answer only', async () => {
    const threadId = await ownThread(superAdmin);
    const own = await insightMessage(superAdmin.userId);
    const others = await insightMessage(admin.userId);
    const turn = (pointer: string) => ({
      thread_id: threadId,
      user_id: superAdmin.userId,
      question: 'Pointer fixture?',
      context_used: 'performance',
      performance_message_id: pointer,
    });
    expect(
      (await superAdmin.client.from('unified_ai_turns').insert(turn(others))).error
    ).not.toBeNull();
    expect((await superAdmin.client.from('unified_ai_turns').insert(turn(own))).error).toBeNull();
  });

  it('hides a turn with a pointer from an owner who is not an admin', async () => {
    const threadId = await ownThread(employee);
    const pointer = await insightMessage(employee.userId);
    const inserted = await service
      .from('unified_ai_turns')
      .insert({
        thread_id: threadId,
        user_id: employee.userId,
        question: 'Pointer fixture?',
        context_used: 'performance',
        performance_message_id: pointer,
      })
      .select('id')
      .single();
    expect(inserted.error).toBeNull();
    const visible = await employee.client
      .from('unified_ai_turns')
      .select('id')
      .eq('thread_id', threadId);
    expect(visible.data ?? []).toEqual([]);
  });

  it('clears the pointer when the insight answer is erased', async () => {
    const threadId = await ownThread(superAdmin);
    const pointer = await insightMessage(superAdmin.userId);
    const { data } = await superAdmin.client
      .from('unified_ai_turns')
      .insert({
        thread_id: threadId,
        user_id: superAdmin.userId,
        question: 'Pointer fixture?',
        context_used: 'performance',
        performance_message_id: pointer,
      })
      .select('id')
      .single();
    await service.from('performance_insight_messages').delete().eq('id', pointer);
    const after = await service
      .from('unified_ai_turns')
      .select('performance_message_id')
      .eq('id', (data as { id: string }).id)
      .single();
    expect(after.data?.performance_message_id).toBeNull();
  });
});

describe('atomic, idempotent persist (round-1 B1, round-2 R2-1, R2-2)', () => {
  it('a retry with the same payload replays; a different payload is refused (R2-1)', async () => {
    const threadId = await threadFor(superAdmin);
    const args = persistArgs(threadId);
    const first = await persist(args);
    expect(first.error).toBeNull();
    expect(first.data).toEqual([{ stored: true, purge_reason: null, replayed: false }]);

    // The response was lost; the server repeats the same call.
    const retry = await persist(args);
    expect(retry.error).toBeNull();
    expect(retry.data).toEqual([{ stored: true, purge_reason: null, replayed: true }]);

    // The same turn id with a different payload is not a replay.
    for (const changed of [
      { p_answer: 'A different body that must not replace the first.' },
      { p_knowledge_access: 'admin' },
      { p_status: 'aborted' },
    ]) {
      const other = await persist({ ...args, ...changed });
      expect(other.error?.code).toBe('UTR01');
      expect(JSON.stringify(other.error)).not.toContain('different body');
    }

    const turns = await service.from('unified_ai_turns').select('id').eq('thread_id', threadId);
    expect(turns.data).toHaveLength(1);
    expect(await storedAnswer(args.p_turn_id)).toMatchObject({
      answer: 'Fixture persisted answer.',
      knowledge_access: 'all',
    });
  });

  it('two concurrent calls with one turn id write once', async () => {
    const threadId = await threadFor(superAdmin);
    const args = persistArgs(threadId);
    const results = await Promise.all([persist(args), persist(args)]);
    expect(results.map((result) => result.error)).toEqual([null, null]);
    const replayed = results.map(
      (result) => (result.data as Array<{ replayed: boolean }>)[0]?.replayed
    );
    expect(replayed.sort()).toEqual([false, true]);
    const turns = await service.from('unified_ai_turns').select('id').eq('thread_id', threadId);
    expect(turns.data).toHaveLength(1);
  });

  it('two concurrent turns with different ids in one thread both commit (R2-2)', async () => {
    const threadId = await threadFor(superAdmin);
    const written: Array<string> = [];
    for (let round = 0; round < 5; round += 1) {
      const pair = [persistArgs(threadId), persistArgs(threadId)];
      const results = await Promise.all(pair.map((args) => persist(args)));
      expect(results.map((result) => result.error)).toEqual([null, null]);
      written.push(...pair.map((args) => args.p_turn_id));
    }
    const turns = await service.from('unified_ai_turns').select('id').eq('thread_id', threadId);
    expect((turns.data ?? []).map((row) => row.id).sort()).toEqual(written.sort());
  });

  it('a failure after the turn insert rolls back both rows', async () => {
    const threadId = await threadFor(superAdmin);
    // The answer step rejects an unknown status after the turn row was inserted.
    const args = persistArgs(threadId, { p_status: 'not-a-status' });
    const failed = await persist(args);
    expect(failed.error?.code).toBeTruthy();
    expect(JSON.stringify(failed.error)).not.toContain('Fixture persisted answer.');
    const turn = await service.from('unified_ai_turns').select('id').eq('id', args.p_turn_id);
    expect(turn.data).toEqual([]);
    expect(await storedAnswer(args.p_turn_id)).toBeUndefined();
    // Nothing half-written blocks a corrected retry with the same id.
    const corrected = await persist({ ...args, p_status: 'complete' });
    expect(corrected.data).toEqual([{ stored: true, purge_reason: null, replayed: false }]);
  });

  it('is service-role only, for the user the server verified (R2-1)', async () => {
    const threadId = await threadFor(superAdmin);
    // A signed-in user can't call it directly, not even on their own thread.
    const direct = await superAdmin.client.rpc('persist_unified_turn', persistArgs(threadId));
    expect(direct.error?.code).toBe('42501');
    const anon = await anonClient().rpc('persist_unified_turn', persistArgs(threadId));
    expect(anon.error).not.toBeNull();
    // Another user's thread: nothing is written.
    const foreign = await persist(persistArgs(threadId, { p_user_id: employee.userId }));
    expect(foreign.error?.code).toBe('P0002');
    // A turn id used in another thread is not replayed into this one.
    const args = persistArgs(threadId);
    expect((await persist(args)).error).toBeNull();
    const otherThread = await threadFor(superAdmin);
    const reused = await persist({ ...args, p_thread_id: otherThread });
    expect(reused.error?.code).toBe('23505');
    const turns = await service.from('unified_ai_turns').select('id').eq('thread_id', threadId);
    expect(turns.data).toHaveLength(1);
  });

  it('stores meeting-note refs only for an admin who passes the full BSB gate now (R2-1)', async () => {
    const note = await insertNote('gate');
    const refs = [{ sourceId: note.id, version: note.version, revision: note.revision }];
    const noteArgs = (threadId: string, userId: string) =>
      persistArgs(threadId, {
        p_user_id: userId,
        p_context_used: 'bsb',
        p_answer: 'Fixture note answer [1].',
        p_citations: [bsbCitation(1, note)],
        p_bsb_refs: refs,
      });
    // An employee.
    const employeeThread = await threadFor(employee);
    const asEmployee = await persist(noteArgs(employeeThread, employee.userId));
    expect(asEmployee.error?.code).toBe('42501');
    // An admin whose account is no longer active.
    const email = `rls-route-inactive-${runId}@example.test`;
    const password = randomUUID();
    const created = await service.auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error || !created.data.user) throw created.error ?? new Error('no user');
    const userId = created.data.user.id;
    createdUserIds.push(userId);
    expect(
      (await service.from('users').update({ role: 'admin', status: 'active' }).eq('id', userId))
        .error
    ).toBeNull();
    const client = anonClient();
    expect((await client.auth.signInWithPassword({ email, password })).error).toBeNull();
    const inactiveThread = await threadFor({ client, userId });
    expect(
      (await service.from('users').update({ status: 'inactive' }).eq('id', userId)).error
    ).toBeNull();
    const asInactive = await persist(noteArgs(inactiveThread, userId));
    expect(asInactive.error?.code).toBe('42501');
    // An active, confirmed admin.
    const ownThread = await threadFor(superAdmin);
    const ok = await persist(noteArgs(ownThread, superAdmin.userId));
    expect(ok.error).toBeNull();
  });
});

describe('thread closing (R2-4)', () => {
  async function conversation(): Promise<string> {
    const { data, error } = await service
      .from('performance_insight_conversations')
      .insert({
        user_id: superAdmin.userId,
        evaluation_kind: 'five_percent',
        period_key: '2026-11',
        title: 'Fixture',
      })
      .select('id')
      .single();
    if (error) throw error;
    insightConversations.push(data.id as string);
    return data.id as string;
  }
  const link = (threadId: string, conversationId: string) =>
    superAdmin.client
      .from('unified_ai_threads')
      .update({ performance_conversation_id: conversationId })
      .eq('id', threadId)
      .eq('user_id', superAdmin.userId)
      .is('performance_conversation_id', null)
      .is('closing_at', null)
      .is('deleted_at', null)
      .select('id');
  const close = (threadId: string, as = superAdmin) =>
    as.client.rpc('close_unified_thread', { p_thread_id: threadId });

  it('a closed thread takes no new link and no new turn, and never reopens', async () => {
    const threadId = await threadFor(superAdmin);
    const closed = await close(threadId);
    expect(closed.error).toBeNull();
    expect(closed.data).toEqual([]);
    const linked = await link(threadId, await conversation());
    expect(linked.error).toBeNull();
    expect(linked.data).toEqual([]);
    expect((await persist(persistArgs(threadId))).error?.code).toBe('P0002');
    await superAdmin.client
      .from('unified_ai_threads')
      .update({ closing_at: null })
      .eq('id', threadId);
    const row = await service.from('unified_ai_threads').select('closing_at').eq('id', threadId);
    expect(row.data?.[0]?.closing_at).not.toBeNull();
  });

  it('a link made before the close is returned by it', async () => {
    const threadId = await threadFor(superAdmin);
    const conversationId = await conversation();
    expect((await link(threadId, conversationId)).data).toHaveLength(1);
    expect((await close(threadId)).data).toEqual([conversationId]);
  });

  it('a link racing the close is either refused or collected', async () => {
    for (let round = 0; round < 5; round += 1) {
      const threadId = await threadFor(superAdmin);
      const conversationId = await conversation();
      const [linked, closed] = await Promise.all([link(threadId, conversationId), close(threadId)]);
      expect(linked.error).toBeNull();
      expect(closed.error).toBeNull();
      const won = (linked.data ?? []).length === 1;
      expect(closed.data).toEqual(won ? [conversationId] : []);
    }
  });

  it("returns null for a thread that isn't the caller's", async () => {
    const threadId = await threadFor(superAdmin);
    const foreign = await close(threadId, employee);
    expect(foreign.error).toBeNull();
    expect(foreign.data).toBeNull();
    const row = await service.from('unified_ai_threads').select('closing_at').eq('id', threadId);
    expect(row.data?.[0]?.closing_at).toBeNull();
  });
});

describe('reload re-checks and redactions (round-1 B2, B4, S4)', () => {
  it('redacts when note A is revoked while note B is still being checked (B2)', async () => {
    const noteA = await insertNote('held-a');
    const noteB = await insertNote('held-b');
    state.events = [];
    state.outcome = outcome({
      text: 'Fictional two-note answer [1] [2].',
      citations: [bsbCitation(1, noteA), bsbCitation(2, noteB)],
      bsbRefs: [noteA, noteB].map((note) => ({
        sourceId: note.id,
        version: note.version,
        revision: note.revision,
      })),
    });
    const { frames } = await ask(superAdmin, { message: 'What did both fixture meetings agree?' });
    expect(frames.at(-1)).toMatchObject({ type: 'done', usesBsb: true });
    const threadId = frames[0]?.threadId as string;
    const before = (await load(superAdmin, threadId)).answers[0];
    expect(before?.redacted).toBeUndefined();
    expect(before).toMatchObject({ usesBsb: true, validCitations: [1, 2] });

    let release: () => void = () => undefined;
    state.hold.set(
      noteB.fileId,
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    state.driveCalls.length = 0;
    try {
      const pending = load(superAdmin, threadId);
      // Note A's whole live check (Drive and its own statement) finishes while B is held.
      await vi.waitFor(() => expect(state.driveCalls).toContain(noteA.fileId));
      await new Promise((resolve) => setTimeout(resolve, 750));
      await service
        .from('bsb_okf_sources')
        .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
        .eq('id', noteA.id);
      release();
      const after = await pending;
      expect(after.status).toBe(200);
      expect(after.answers[0]).toMatchObject({
        content: V2_REDACTED_NOTICE,
        citations: [],
        sources: [],
        validCitations: [],
        answerVersion: 2,
        usesBsb: true,
        redacted: true,
      });
    } finally {
      state.hold.delete(noteB.fileId);
      release();
    }
  });

  it('judges more than 50 snapshots in one final statement, revoked mid-batch (R2-3)', async () => {
    const threadId = await threadFor(superAdmin);
    const fixtures: Array<Note> = [];
    for (let index = 0; index < 60; index += 1) fixtures.push(await insertNote(`many-${index}`));
    // Three answers of 20 notes; reload checks answers in turn-id order and refs in id order.
    const turnIds = [randomUUID(), randomUUID(), randomUUID()].sort();
    const groups = [0, 1, 2].map((group) =>
      fixtures.slice(group * 20, group * 20 + 20).sort((a, b) => a.id.localeCompare(b.id))
    );
    for (const [group, members] of groups.entries()) {
      const args = persistArgs(threadId, {
        p_turn_id: turnIds[group],
        p_context_used: 'bsb',
        p_answer: `Fixture many-note answer ${group} [1].`,
        p_citations: [bsbCitation(1, members[0] as Note)],
        p_bsb_refs: members.map((note) => ({
          sourceId: note.id,
          version: note.version,
          revision: note.revision,
        })),
      });
      expect((await persist(args)).error).toBeNull();
    }
    const revokedNote = groups[0]?.[0] as Note;
    const heldNote = groups[2]?.[19] as Note;
    let release: () => void = () => undefined;
    state.hold.set(
      heldNote.fileId,
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    state.driveCalls.length = 0;
    try {
      const pending = load(superAdmin, threadId);
      // The first note passed its live check long ago; the last batch is held.
      await vi.waitFor(() => expect(state.driveCalls).toContain(heldNote.fileId), {
        timeout: 20_000,
      });
      expect(state.driveCalls).toContain(revokedNote.fileId);
      await service
        .from('bsb_okf_sources')
        .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
        .eq('id', revokedNote.id);
      release();
      const after = await pending;
      expect(after.status).toBe(200);
      expect(after.answers).toHaveLength(3);
      const byContent = (n: number) =>
        after.answers.find((answer) => String(answer.content).includes(`many-note answer ${n}`));
      expect(after.answers.filter((answer) => answer.redacted === true)).toHaveLength(1);
      expect(byContent(0)).toBeUndefined();
      expect(byContent(1)).toBeDefined();
      expect(byContent(2)).toBeDefined();
    } finally {
      state.hold.delete(heldNote.fileId);
      release();
    }
  }, 60_000);

  it('takes a 500-turn page in one verdict call: 1,000 sets, one check per snapshot (000004)', async () => {
    const live = await insertNote('verdict-live');
    const gone = await insertNote('verdict-gone');
    await service
      .from('bsb_okf_sources')
      .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
      .eq('id', gone.id);
    const snap = (note: Note) => ({ id: note.id, revision: note.revision, version: note.version });
    // 1,000 sets: 999 share one live note, one uses the revoked note too.
    const sets = Array.from({ length: 1000 }, (_, index) => ({
      key: `set-${index}`,
      snapshots: index === 500 ? [snap(live), snap(gone)] : [snap(live)],
    }));
    const { data, error } = await service.rpc('bsb_snapshot_set_verdicts', { p_sets: sets });
    expect(error).toBeNull();
    const verdicts = data as Array<{ set_key: string; eligible: boolean }>;
    expect(verdicts).toHaveLength(1000);
    expect(verdicts.filter((row) => !row.eligible).map((row) => row.set_key)).toEqual(['set-500']);

    // Over the caps: refused, so the caller redacts.
    const tooMany = await service.rpc('bsb_snapshot_set_verdicts', {
      p_sets: [...sets, { key: 'extra', snapshots: [snap(live)] }],
    });
    expect(tooMany.error?.code).toBe('22023');
    const tooWide = await service.rpc('bsb_snapshot_set_verdicts', {
      p_sets: [{ key: 'wide', snapshots: Array.from({ length: 51 }, () => snap(live)) }],
    });
    expect(tooWide.error?.code).toBe('22023');
    // Still service-role only.
    const browser = await superAdmin.client.rpc('bsb_snapshot_set_verdicts', { p_sets: [] });
    expect(browser.error).not.toBeNull();
  });

  it('judges v2 and legacy answers on one page together, revoked while a check is held (R2-3)', async () => {
    const threadId = await threadFor(superAdmin);
    const legacyNote = await insertNote('legacy');
    const v2Note = await insertNote('v2-held');
    const { data: okfRow, error: okfError } = await service
      .from('bsb_okf_sources')
      .select('okf')
      .eq('id', legacyNote.id)
      .single();
    if (okfError) throw okfError;
    const factId = (okfRow as { okf: { facts: Array<{ id: string }> } }).okf.facts[0]?.id;
    const legacy = await service.from('unified_ai_turns').insert({
      thread_id: threadId,
      user_id: superAdmin.userId,
      question: 'Fixture legacy question?',
      context_used: 'combined',
      knowledge_answer: 'Fixture legacy answer [1]',
      knowledge_sources: [],
      bsb_source_id: legacyNote.id,
      bsb_fact_id: factId,
      bsb_citation_number: 2,
      created_at: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(legacy.error).toBeNull();
    const args = persistArgs(threadId, {
      p_context_used: 'bsb',
      p_answer: 'Fixture v2 note answer [1].',
      p_citations: [bsbCitation(1, v2Note)],
      p_bsb_refs: [{ sourceId: v2Note.id, version: v2Note.version, revision: v2Note.revision }],
    });
    expect((await persist(args)).error).toBeNull();

    const before = await load(superAdmin, threadId);
    expect(before.answers.map((answer) => answer.redacted)).toEqual([undefined, undefined]);
    expect(String(before.answers[0]?.content)).toContain('[2]');

    let release: () => void = () => undefined;
    state.hold.set(
      v2Note.fileId,
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    state.driveCalls.length = 0;
    try {
      const pending = load(superAdmin, threadId);
      // The legacy note's check finishes while the v2 note's Drive read is held.
      await vi.waitFor(() => expect(state.driveCalls).toContain(v2Note.fileId));
      await vi.waitFor(() => expect(state.driveCalls).toContain(legacyNote.fileId));
      await new Promise((resolve) => setTimeout(resolve, 750));
      await service
        .from('bsb_okf_sources')
        .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
        .eq('id', legacyNote.id);
      release();
      const after = await pending;
      expect(after.status).toBe(200);
      expect(after.answers[0]).toMatchObject({
        content: 'Fixture legacy answer [1]',
        redacted: true,
      });
      expect(after.answers[1]).toMatchObject({ content: 'Fixture v2 note answer [1].' });
      expect(after.answers[1]?.redacted).toBeUndefined();
    } finally {
      state.hold.delete(v2Note.fileId);
      release();
    }
  });

  it('redacts an admin-only answer for its owner after a demotion (B4)', async () => {
    const email = `rls-route-demote-${runId}@example.test`;
    const password = randomUUID();
    const created = await service.auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error || !created.data.user) throw created.error ?? new Error('no user');
    const userId = created.data.user.id;
    createdUserIds.push(userId);
    const promote = await service
      .from('users')
      .update({ role: 'admin', status: 'active' })
      .eq('id', userId);
    expect(promote.error).toBeNull();
    const client = anonClient();
    expect((await client.auth.signInWithPassword({ email, password })).error).toBeNull();
    const demotable = { client, userId };

    state.events = [];
    state.outcome = outcome({
      text: 'Fictional admin-only answer [1].',
      sources: [knowledgeSource(knowledge.admin)],
      // R2-5: the turn stamps the level it retrieved.
      knowledgeAccess: 'admin',
      citations: [{ n: 1, kind: 'knowledge', sourceId: knowledge.admin, chunkIndex: 0 }],
    });
    const { frames } = await ask(demotable, { message: 'What does the admin fixture say?' });
    expect(frames.at(-1)?.type).toBe('done');
    const threadId = frames[0]?.threadId as string;
    expect(await storedAnswer(turnIdOf(frames))).toMatchObject({ knowledge_access: 'admin' });
    expect((await load(demotable, threadId)).answers[0]).toMatchObject({
      content: 'Fictional admin-only answer [1].',
    });

    const demote = await service.from('users').update({ role: 'employee' }).eq('id', userId);
    expect(demote.error).toBeNull();
    const after = await load(demotable, threadId);
    expect(after.status).toBe(200);
    expect(after.answers[0]).toMatchObject({
      content: V2_ACCESS_NOTICE,
      citations: [],
      redacted: true,
    });
    expect(JSON.stringify(after.answers)).not.toContain('Fictional admin-only answer');
  });

  it('reloads an erased reflection answer with the retention notice (S4)', async () => {
    const threadId = await threadFor(superAdmin);
    const conversation = await service
      .from('performance_insight_conversations')
      .insert({
        user_id: superAdmin.userId,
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
        user_id: superAdmin.userId,
        role: 'assistant',
        content: 'Fictional reflection answer.',
      })
      .select('id')
      .single();
    if (message.error) throw message.error;
    const args = persistArgs(threadId, {
      p_context_used: 'performance',
      p_performance_message_id: message.data.id,
      p_intent: 'performance',
      p_answer: '',
      p_model: 'fixture-model',
    });
    expect((await persist(args)).error).toBeNull();
    expect((await load(superAdmin, threadId)).answers[0]).toMatchObject({
      content: 'Fictional reflection answer.',
    });

    // The 30-day erase deletes the message; the FK clears the pointer and the trigger marks it.
    await service.from('performance_insight_messages').delete().eq('id', message.data.id);
    const turn = await service
      .from('unified_ai_turns')
      .select('performance_message_id, performance_purged_at')
      .eq('id', args.p_turn_id)
      .single();
    expect(turn.data?.performance_message_id).toBeNull();
    expect(turn.data?.performance_purged_at).toEqual(expect.any(String));
    const after = await load(superAdmin, threadId);
    expect(after.answers[0]).toMatchObject({ content: V2_PERFORMANCE_GONE, redacted: true });

    // Browser roles can't clear the marker.
    await superAdmin.client
      .from('unified_ai_turns')
      .update({ performance_purged_at: null })
      .eq('id', args.p_turn_id);
    const kept = await service
      .from('unified_ai_turns')
      .select('performance_purged_at')
      .eq('id', args.p_turn_id)
      .single();
    expect(kept.data?.performance_purged_at).toEqual(turn.data?.performance_purged_at);
  });
});

describe('reflection conversations per thread (round-1 B3)', () => {
  async function conversationFor(userId: string): Promise<string> {
    const { data, error } = await service
      .from('performance_insight_conversations')
      .insert({
        user_id: userId,
        evaluation_kind: 'five_percent',
        period_key: '2026-11',
        title: 'Fixture',
      })
      .select('id')
      .single();
    if (error) throw error;
    insightConversations.push(data.id as string);
    return data.id as string;
  }

  it('links exactly one conversation when two first turns race', async () => {
    const threadId = await threadFor(superAdmin);
    const [first, second] = [
      await conversationFor(superAdmin.userId),
      await conversationFor(superAdmin.userId),
    ];
    const link = (conversationId: string) =>
      superAdmin.client
        .from('unified_ai_threads')
        .update({ performance_conversation_id: conversationId })
        .eq('id', threadId)
        .eq('user_id', superAdmin.userId)
        .is('performance_conversation_id', null)
        .select('id');
    const results = await Promise.all([link(first as string), link(second as string)]);
    expect(results.map((result) => result.error)).toEqual([null, null]);
    expect(results.map((result) => (result.data ?? []).length).sort()).toEqual([0, 1]);
  });

  it('thread delete soft-deletes every conversation its turns point at', async () => {
    const threadId = await threadFor(superAdmin);
    const linked = await conversationFor(superAdmin.userId);
    const other = await conversationFor(superAdmin.userId);
    await superAdmin.client
      .from('unified_ai_threads')
      .update({ performance_conversation_id: linked })
      .eq('id', threadId);
    const message = await service
      .from('performance_insight_messages')
      .insert({
        conversation_id: other,
        user_id: superAdmin.userId,
        role: 'assistant',
        content: 'Fictional reflection answer.',
      })
      .select('id')
      .single();
    if (message.error) throw message.error;
    const args = persistArgs(threadId, {
      p_context_used: 'performance',
      p_performance_message_id: message.data.id,
      p_intent: 'performance',
      p_answer: '',
    });
    expect((await persist(args)).error).toBeNull();

    state.client = superAdmin.client;
    const response = await deleteThread(new Request(`http://localhost/x/${threadId}`), {
      params: Promise.resolve({ context: 'unified', id: threadId }),
    });
    expect(response.status).toBe(204);
    const conversations = await service
      .from('performance_insight_conversations')
      .select('id, deleted_at')
      .in('id', [linked, other]);
    expect(conversations.data).toHaveLength(2);
    for (const row of conversations.data ?? []) expect(row.deleted_at).not.toBeNull();
  });
});
