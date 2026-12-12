import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { serviceClient, signInAs } from './local-supabase';

/**
 * PR4 real-stack checks against the LOCAL stack: the real v2 route handler and the real reload
 * handler, with the caller's real RLS session, the real service-role client, the real persist and
 * read RPCs, the real RLS policies, rate limits and audit writes.
 *
 * Mocked at the boundary only: `runRagTurn` (no model or embedding call; it returns a fabricated
 * outcome over real fixture ids) and the Drive version read used by the reload's live check.
 *
 * Fixtures are fictional, inserted here and deleted in afterAll.
 */

const state = vi.hoisted(() => ({
  client: null as unknown,
  events: [] as Array<Record<string, unknown>>,
  outcome: null as unknown,
  scopes: [] as Array<{ allowedAccessLevels: ReadonlyArray<string>; includeBsb: boolean }>,
  drive: new Map<string, string>(),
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
    const version = state.drive.get(fileId);
    if (!version) throw new Error('fixture: no such Doc');
    return version;
  },
}));

import { GET as reload } from '../../apps/web/src/app/api/ai/unified-chat/conversations/[context]/[id]/route';
import { POST } from '../../apps/web/src/app/api/ai/unified-chat/route';
import { V2_REDACTED_NOTICE } from '../../apps/web/src/lib/ai/rag/reload';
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
    },
    usage: { inputTokens: 10, outputTokens: 5 },
    model: 'fixture-model',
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
  for (const key of ['UNIFIED_RAG_PIPELINE', 'AI_CHAT_SUPER_ADMIN_ONLY', 'OPENAI_API_KEY']) {
    savedEnv[key] = process.env[key];
  }
  process.env.UNIFIED_RAG_PIPELINE = 'v2';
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
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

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
