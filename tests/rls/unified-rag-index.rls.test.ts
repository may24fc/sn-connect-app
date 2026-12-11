import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { anonClient, serviceClient, signInAs } from './local-supabase';

/**
 * Unified RAG retrieval index and answer store (20261211000002, 20261211000003).
 *
 * - The three new tables and the retrieval functions are server-only: anon and signed-in callers
 *   are refused, whatever their role.
 * - match_unified_chunks serves a meeting note only when it is eligible, indexed and ready at its
 *   current version, only when include_bsb is true, and never serves admin-level knowledge to a
 *   caller whose access levels are ['all'].
 * - The trigger on bsb_okf_sources deletes a note's chunks and purges stored answers that used it,
 *   on revoke, on a version change and on delete.
 * - Full-text search finds a proper noun that vector search alone misses.
 *
 * Embeddings are unit vectors on chosen axes, so cosine similarity is exactly 1 or 0.
 */

const service = serviceClient();
const runId = randomUUID();
// Letters only, so the English parser keeps it as one lexeme.
const rareName = `zephyrine${runId.replace(/[^a-f]/g, '').slice(0, 8)}`;

function axis(index: number): string {
  return `[${Array.from({ length: 1536 }, (_, i) => (i === index ? '1' : '0')).join(',')}]`;
}
const QUERY = axis(0);
const NEAR = axis(0); // cosine 1 with QUERY
const FAR = axis(1); // cosine 0 with QUERY: below the 0.25 vector-only floor

type Row = {
  kind: string;
  chunk_id: string;
  source_id: string;
  chunk_text: string;
  similarity: number | null;
  vector_rank: number | null;
  fts_rank: number | null;
  rrf_score: number;
};

const knowledgeIds: Record<'all' | 'admin', string> = { all: '', admin: '' };
const noteIds: Record<NoteKey, string> = {
  live: '',
  revoked: '',
  changed: '',
  staleIndex: '',
  expired: '',
  notReady: '',
  deleted: '',
  rareName: '',
};
type NoteKey =
  | 'live'
  | 'revoked'
  | 'changed'
  | 'staleIndex'
  | 'expired'
  | 'notReady'
  | 'deleted'
  | 'rareName';
const versions: Record<NoteKey, string> = {} as Record<NoteKey, string>;
let admin: Awaited<ReturnType<typeof signInAs>>;
let employee: Awaited<ReturnType<typeof signInAs>>;
let threadId = '';

function at(offsetMinutes: number): string {
  return new Date(Date.now() + offsetMinutes * 60_000).toISOString();
}

async function insertNote(key: NoteKey, overrides: Record<string, unknown> = {}): Promise<string> {
  const now = new Date().toISOString();
  const version = at(-60);
  const { data, error } = await service
    .from('bsb_okf_sources')
    .insert({
      drive_file_id: `rls-rag-${key}-${runId}`,
      title: `RAG fixture note ${key} ${runId}`,
      source_modified_at: version,
      source_owner_email: 'owner@example.com',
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
      okf: parseOkfV02(`A fictional fixture note (${key}) used by the unified RAG index tests.`),
      ...overrides,
    })
    .select('id')
    .single();
  if (error || !data) throw error ?? new Error(`no ${key} note inserted`);
  const id = (data as { id: string }).id;
  noteIds[key] = id;
  versions[key] = version;
  return id;
}

async function insertChunk(sourceId: string, version: string, text: string, embedding: string) {
  return service.from('bsb_note_chunks').insert({
    source_id: sourceId,
    source_version: version,
    chunk_index: 0,
    start_offset: 0,
    end_offset: text.length,
    content_sha256: 'a'.repeat(64),
    chunk_text: text,
    embedding,
  });
}

async function markReady(sourceId: string, indexedVersion: string) {
  const { error } = await service.from('bsb_note_index_state').insert({
    source_id: sourceId,
    status: 'ready',
    indexed_version: indexedVersion,
    ready_at: new Date().toISOString(),
    chunk_count: 1,
  });
  if (error) throw error;
}

async function indexNote(key: NoteKey, text: string, embedding = NEAR) {
  const { error } = await insertChunk(noteIds[key], versions[key], text, embedding);
  if (error) throw error;
  await markReady(noteIds[key], versions[key]);
}

async function match(args: {
  queryText?: string | null;
  queryEmbedding?: string | null;
  levels?: Array<string>;
  includeBsb?: boolean;
}): Promise<Array<Row>> {
  const { data, error } = await service.rpc('match_unified_chunks', {
    query_embedding: args.queryEmbedding === undefined ? QUERY : args.queryEmbedding,
    query_text: args.queryText ?? null,
    allowed_access_levels: args.levels ?? ['all', 'admin'],
    include_bsb: args.includeBsb ?? true,
    source_ids: [...Object.values(knowledgeIds), ...Object.values(noteIds)].filter(Boolean),
  });
  if (error) throw error;
  return (data ?? []) as Array<Row>;
}

async function insertAnswer(turnSourceIds: Array<string>): Promise<string> {
  const turn = await service
    .from('unified_ai_turns')
    .insert({
      thread_id: threadId,
      user_id: admin.userId,
      question: 'Summarize the fixture note.',
      context_used: 'bsb',
      intent: 'summarize',
      answer_version: 2,
      status: 'complete',
    })
    .select('id')
    .single();
  if (turn.error || !turn.data) throw turn.error ?? new Error('no turn inserted');
  const turnId = (turn.data as { id: string }).id;
  const answer = await service.from('unified_ai_turn_answers').insert({
    turn_id: turnId,
    answer: 'A fictional generated summary [1].',
    model: 'fixture-model',
    citations: [
      {
        n: 1,
        kind: 'bsb',
        sourceId: turnSourceIds[0],
        version: versions.live,
        chunkIndex: 0,
        start: 0,
        end: 10,
        sha256: 'a'.repeat(64),
      },
    ],
    context_refs: turnSourceIds.map((sourceId) => ({ kind: 'bsb', sourceId })),
  });
  if (answer.error) throw answer.error;
  return turnId;
}

async function readAnswer(turnId: string) {
  const { data, error } = await service
    .from('unified_ai_turn_answers')
    .select('answer,citations,purged_at,purge_reason,context_refs')
    .eq('turn_id', turnId)
    .single();
  if (error) throw error;
  return data as {
    answer: string | null;
    citations: Array<unknown>;
    purged_at: string | null;
    purge_reason: string | null;
  };
}

async function chunkCount(sourceId: string): Promise<number> {
  const { count, error } = await service
    .from('bsb_note_chunks')
    .select('id', { count: 'exact', head: true })
    .eq('source_id', sourceId);
  if (error) throw error;
  return count ?? 0;
}

type Call = { name: string; args: Record<string, unknown> };
const rpcCalls: Array<Call> = [
  {
    name: 'match_unified_chunks',
    args: {
      query_embedding: QUERY,
      query_text: 'fixture',
      allowed_access_levels: ['all'],
      include_bsb: false,
    },
  },
  { name: 'list_eligible_bsb_sources', args: { p_query: null, p_limit: 5 } },
  { name: 'bsb_source_is_eligible', args: { p_source_id: randomUUID() } },
];

async function rpc(client: SupabaseClient, call: Call) {
  return (
    client.rpc as (name: string, args: Record<string, unknown>) => ReturnType<SupabaseClient['rpc']>
  )(call.name, call.args);
}

beforeAll(async () => {
  admin = await signInAs('admin');
  employee = await signInAs('employee');

  for (const level of ['all', 'admin'] as const) {
    const { data, error } = await service
      .from('knowledge_sources')
      .insert({
        title: `RAG fixture knowledge ${level} ${runId}`,
        source_type: 'manual',
        content: `fictional ${level}-level policy`,
        access_level: level,
        is_active: true,
        processing_status: 'ready',
      })
      .select('id')
      .single();
    if (error || !data) throw error ?? new Error(`no ${level} knowledge source`);
    knowledgeIds[level] = (data as { id: string }).id;
  }
  const chunks = await service.from('knowledge_embeddings').insert([
    {
      source_id: knowledgeIds.all,
      chunk_index: 0,
      chunk_text: 'Fictional leave policy for all staff.',
      embedding: NEAR,
    },
    {
      source_id: knowledgeIds.admin,
      chunk_index: 0,
      chunk_text: 'Fictional admin-only escalation policy.',
      embedding: NEAR,
    },
  ]);
  if (chunks.error) throw chunks.error;

  await insertNote('live');
  await indexNote('live', 'The live fictional note discusses onboarding.');
  await insertNote('revoked');
  await indexNote('revoked', 'The revoked fictional note discusses onboarding.');
  await insertNote('changed');
  await indexNote('changed', 'The changed fictional note discusses onboarding.');
  await insertNote('deleted');
  await indexNote('deleted', 'The deleted fictional note discusses onboarding.');
  await insertNote('expired');
  await indexNote('expired', 'The expired fictional note discusses onboarding.');
  // Expiry is time-based; no trigger fires, so only the eligibility predicate can exclude it.
  const expire = await service
    .from('bsb_okf_sources')
    .update({ expires_at: at(-1) })
    .eq('id', noteIds.expired);
  if (expire.error) throw expire.error;

  // Chunks exist for the current version, but the index state is not ready.
  await insertNote('notReady');
  const pending = await insertChunk(
    noteIds.notReady,
    versions.notReady,
    'The pending fictional note discusses onboarding.',
    NEAR
  );
  if (pending.error) throw pending.error;
  const pendingState = await service
    .from('bsb_note_index_state')
    .insert({ source_id: noteIds.notReady, status: 'pending' });
  if (pendingState.error) throw pendingState.error;

  // Chunks exist for the current version, but the ready marker names an older version.
  await insertNote('staleIndex');
  const staleChunk = await insertChunk(
    noteIds.staleIndex,
    versions.staleIndex,
    'The stale-index fictional note discusses onboarding.',
    NEAR
  );
  if (staleChunk.error) throw staleChunk.error;
  await markReady(noteIds.staleIndex, at(-120));

  // Only full-text search can find this one: its vector is orthogonal to the query.
  await insertNote('rareName');
  await indexNote('rareName', `The educator praised ${rareName} for building confidence.`, FAR);

  const thread = await service
    .from('unified_ai_threads')
    .insert({ user_id: admin.userId, title: 'RLS unified RAG fixture' })
    .select('id')
    .single();
  if (thread.error || !thread.data) throw thread.error ?? new Error('no thread inserted');
  threadId = (thread.data as { id: string }).id;
});

afterAll(async () => {
  if (threadId) await service.from('unified_ai_threads').delete().eq('id', threadId);
  const notes = Object.values(noteIds).filter(Boolean);
  if (notes.length > 0) {
    await service.from('audit_logs').delete().in('record_id', notes);
    await service.from('bsb_okf_sources').delete().in('id', notes);
  }
  const knowledge = Object.values(knowledgeIds).filter(Boolean);
  if (knowledge.length > 0) {
    await service.from('knowledge_embeddings').delete().in('source_id', knowledge);
    await service.from('knowledge_sources').delete().in('id', knowledge);
  }
});

describe('server-only tables and functions', () => {
  const tables = ['bsb_note_chunks', 'bsb_note_index_state', 'unified_ai_turn_answers'];

  it.each(tables)('refuses reads and writes on %s to anon, employee and admin', async (table) => {
    for (const client of [anonClient(), employee.client, admin.client]) {
      const read = await client.from(table).select('*').limit(1);
      expect(read.error?.code).toBe('42501');
      expect(read.data ?? []).toEqual([]);

      const write = await client.from(table).insert({});
      expect(write.error?.code).toBe('42501');
    }
  });

  it.each(rpcCalls.map((call) => [call.name, call]))(
    'refuses %s to anon, employee and admin',
    async (_label, call) => {
      for (const client of [anonClient(), employee.client, admin.client]) {
        const result = await rpc(client, call);
        expect(result.error?.code).toBe('42501');
      }
    }
  );

  it.each(rpcCalls.map((call) => [call.name, call]))(
    'serves %s to the service role',
    async (_label, call) => {
      const result = await rpc(service, call);
      expect(result.error).toBeNull();
    }
  );
});

describe('match_unified_chunks filters', () => {
  it('serves only the live, eligible, ready note among the BSB fixtures', async () => {
    const rows = await match({ queryText: 'onboarding' });
    const bsbSources = new Set(rows.filter((row) => row.kind === 'bsb').map((r) => r.source_id));
    expect(bsbSources.has(noteIds.live)).toBe(true);
    expect(bsbSources.has(noteIds.changed)).toBe(true); // not changed yet
    for (const excluded of ['expired', 'notReady', 'staleIndex'] as const) {
      expect(bsbSources.has(noteIds[excluded])).toBe(false);
    }
  });

  it('returns no BSB rows when include_bsb is false', async () => {
    const rows = await match({ queryText: 'onboarding', includeBsb: false });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.kind === 'bsb')).toEqual([]);
  });

  it("never returns admin-level knowledge for ['all']", async () => {
    const employeeRows = await match({ levels: ['all'], queryText: 'policy' });
    const sources = employeeRows.map((row) => row.source_id);
    expect(sources).toContain(knowledgeIds.all);
    expect(sources).not.toContain(knowledgeIds.admin);

    const adminRows = await match({ levels: ['all', 'admin'], queryText: 'policy' });
    expect(adminRows.map((row) => row.source_id)).toContain(knowledgeIds.admin);
  });

  it('returns no knowledge when no access levels are passed', async () => {
    const rows = await match({ levels: [], includeBsb: false, queryText: 'policy' });
    expect(rows).toEqual([]);
  });

  it('finds a proper noun through full-text search that vector search alone misses', async () => {
    const vectorOnly = await match({ queryText: null });
    expect(vectorOnly.map((row) => row.source_id)).not.toContain(noteIds.rareName);

    const hybrid = await match({ queryText: `What did the educator say about ${rareName}?` });
    const hit = hybrid.find((row) => row.source_id === noteIds.rareName);
    expect(hit).toBeDefined();
    // It may still hold a vector rank (the vector list is top 40 by rank, unfloored); without
    // the full-text hit, the 0.25 floor drops it, as the vector-only query above shows.
    expect(hit?.fts_rank).toBe(1);
    expect(hit?.similarity).toBeLessThan(0.25);
  });

  it('rejects a note row for any tenant other than sn-group', async () => {
    const { error } = await service.from('bsb_okf_sources').insert({
      drive_file_id: `rls-rag-tenant-${runId}`,
      tenant_key: 'other-tenant',
      title: 'Wrong tenant fixture',
      source_modified_at: at(-60),
      okf: parseOkfV02('A fictional note for a tenant that does not exist here.'),
      imported_by: null,
      import_source: 'auto',
    });
    expect(error?.code).toBe('23514');
  });
});

describe('chunk insert guard', () => {
  it('refuses chunks for a version other than the current one', async () => {
    const { error } = await insertChunk(noteIds.live, at(-500), 'Old version text.', NEAR);
    expect(error?.code).toBe('23514');
  });

  it('refuses chunks for a note that is not approved', async () => {
    const version = at(-60);
    const inserted = await service
      .from('bsb_okf_sources')
      .insert({
        drive_file_id: `rls-rag-draft-${runId}`,
        title: `RAG fixture draft ${runId}`,
        source_modified_at: version,
        imported_by: null,
        import_source: 'auto',
        okf: parseOkfV02('A fictional draft note that has not been approved.'),
      })
      .select('id')
      .single();
    expect(inserted.error).toBeNull();
    const draftId = (inserted.data as { id: string }).id;
    try {
      const { error } = await insertChunk(draftId, version, 'Draft text.', NEAR);
      expect(error?.code).toBe('23514');
    } finally {
      await service.from('bsb_okf_sources').delete().eq('id', draftId);
    }
  });
});

describe('invalidation trigger', () => {
  it('on revoke: deletes chunks, marks the index stale and purges answers', async () => {
    const turnId = await insertAnswer([noteIds.revoked, noteIds.live]);
    expect(await chunkCount(noteIds.revoked)).toBe(1);

    const { error } = await service
      .from('bsb_okf_sources')
      .update({
        decision: 'revoked',
        revoked_at: new Date().toISOString(),
        revoked_by: admin.userId,
      })
      .eq('id', noteIds.revoked);
    expect(error).toBeNull();

    expect(await chunkCount(noteIds.revoked)).toBe(0);
    const state = await service
      .from('bsb_note_index_state')
      .select('status,indexed_version')
      .eq('source_id', noteIds.revoked)
      .single();
    expect(state.data).toEqual({ status: 'stale', indexed_version: null });

    const answer = await readAnswer(turnId);
    expect(answer.answer).toBeNull();
    expect(answer.citations).toEqual([]);
    expect(answer.purge_reason).toBe('bsb_source_withdrawn');
    expect(answer.purged_at).not.toBeNull();

    const rows = await match({ queryText: 'onboarding' });
    expect(rows.map((row) => row.source_id)).not.toContain(noteIds.revoked);
  });

  it('on a version change: deletes chunks and purges answers', async () => {
    const turnId = await insertAnswer([noteIds.changed]);
    const { error } = await service
      .from('bsb_okf_sources')
      .update({ source_modified_at: at(-5) })
      .eq('id', noteIds.changed);
    expect(error).toBeNull();

    expect(await chunkCount(noteIds.changed)).toBe(0);
    const answer = await readAnswer(turnId);
    expect(answer.answer).toBeNull();
    expect(answer.purge_reason).toBe('bsb_source_changed');

    const rows = await match({ queryText: 'onboarding' });
    expect(rows.map((row) => row.source_id)).not.toContain(noteIds.changed);
  });

  it('on delete: cascades chunks and state, and purges answers', async () => {
    const turnId = await insertAnswer([noteIds.deleted]);
    const deletedId = noteIds.deleted;
    const { error } = await service.from('bsb_okf_sources').delete().eq('id', deletedId);
    expect(error).toBeNull();

    expect(await chunkCount(deletedId)).toBe(0);
    const state = await service
      .from('bsb_note_index_state')
      .select('source_id')
      .eq('source_id', deletedId);
    expect(state.data).toEqual([]);
    const answer = await readAnswer(turnId);
    expect(answer.answer).toBeNull();
    expect(answer.purge_reason).toBe('bsb_source_deleted');
  });

  it('leaves answers about other notes and unrelated updates alone', async () => {
    const turnId = await insertAnswer([noteIds.live]);
    const { error } = await service
      .from('bsb_okf_sources')
      .update({ acl_checked_at: new Date().toISOString() })
      .eq('id', noteIds.live);
    expect(error).toBeNull();

    expect(await chunkCount(noteIds.live)).toBe(1);
    const answer = await readAnswer(turnId);
    expect(answer.answer).not.toBeNull();
    expect(answer.purged_at).toBeNull();
  });

  it('deletes stored answers when their turn is deleted', async () => {
    const turnId = await insertAnswer([noteIds.live]);
    await service.from('unified_ai_turns').delete().eq('id', turnId);
    const { data } = await service
      .from('unified_ai_turn_answers')
      .select('turn_id')
      .eq('turn_id', turnId);
    expect(data).toEqual([]);
  });
});

describe('list_eligible_bsb_sources', () => {
  it('lists eligible notes by title and excludes expired and revoked ones', async () => {
    const { data, error } = await service.rpc('list_eligible_bsb_sources', {
      p_query: `RAG fixture note ${runId}`,
      p_limit: 50,
    });
    expect(error).toBeNull();
    const ids = ((data ?? []) as Array<{ source_id: string }>).map((row) => row.source_id);
    expect(ids).toContain(noteIds.live);
    expect(ids).not.toContain(noteIds.expired);
    expect(ids).not.toContain(noteIds.revoked);
  });
});
