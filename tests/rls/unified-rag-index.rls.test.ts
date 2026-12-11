import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { anonClient, localEnv, serviceClient, signInAs } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * Unified RAG retrieval index and answer store (20261211000002, 20261211000003).
 *
 * - The new tables are server-only; the answer tables are function-only, even for the service
 *   role. Effective privileges are asserted with has_table_privilege.
 * - match_unified_chunks serves a meeting note only when it is eligible and indexed-ready at its
 *   current content_revision, only with include_bsb, never admin-level knowledge for ['all'];
 *   ranks are deterministic and RRF scores follow the formula.
 * - Chunks and the ready mark need an eligible note at the same revision, checked under a lock.
 * - persist_unified_turn_answer stores the redaction marker when a note is no longer eligible or
 *   has moved on, including when a revoke or content change races the write (two sessions).
 * - Every way a note leaves (revoke, back to draft, revoked_at alone, expiry moved into the past,
 *   version change, same-timestamp content change, delete) purges every answer that used it,
 *   cited or not, and nothing else. Time-based expiry is redacted on read and swept.
 * - Expiry is judged after the lock: a write that waits past a deadline stores the marker; a
 *   renewal after a lapse erases answers from before it; the sweep waits for writes in flight
 *   and skips a note renewed while it waited (two sessions, each with lock-wait proof).
 * - Broad retrieval cuts each list at 40 (fixtures ranked 41st+ in one list rank high in the
 *   other) and breaks distance ties by id inside the ANN candidate pool.
 * - persist_unified_turn_answer refuses bad input with fixed messages that never echo it.
 * - Answers in threads deleted more than 7 days ago are purged; deleted_at is stamped by the
 *   database, whatever a browser client sends.
 * - A turn that used notes is hidden from its owner once they are no longer an AI admin, and
 *   browser roles cannot set the server-controlled turn columns.
 *
 * Embeddings are unit vectors on chosen axes, so cosine similarity is exactly 1 or 0.
 */

const service = serviceClient();
const runId = randomUUID();
const letters = (s: string) => s.replace(/[^a-f]/g, '').slice(0, 8);
// Letters only, so the parser keeps each as one lexeme.
const rareName = `zephyrine${letters(runId)}`;
const bulkWord = `quokkabulk${letters(randomUUID())}`;

function axis(index: number): string {
  return `[${Array.from({ length: 1536 }, (_, i) => (i === index ? '1' : '0')).join(',')}]`;
}
const QUERY = axis(0);
const NEAR = axis(0); // cosine 1 with QUERY
const FAR = axis(1); // cosine 0 with QUERY: below the 0.25 floor
const vWord = `vcutword${letters(randomUUID())}`;
const fWord = `fcutword${letters(randomUUID())}`;

/** A unit vector in the plane of axes a and b, at cosine `cos` from axis a. */
function mix(a: number, b: number, cos: number): string {
  const sin = Math.sqrt(1 - cos * cos);
  return `[${Array.from({ length: 1536 }, (_, i) => (i === a ? String(cos) : i === b ? String(sin) : '0')).join(',')}]`;
}
const ZERO = `[${Array.from({ length: 1536 }, () => '0').join(',')}]`;
const SHA = 'a'.repeat(64);

type Row = {
  kind: string;
  chunk_id: string;
  source_id: string;
  source_revision: number | null;
  similarity: number | null;
  vector_rank: number | null;
  fts_rank: number | null;
  rrf_score: number;
};
type Note = { id: string; version: string; revision: number };
type Ref = { sourceId: string; version: string; revision: number };

const notes = new Map<string, Note>();
const knowledgeIds: Record<'all' | 'admin' | 'bulk' | 'vcut' | 'fcut', string> = {
  all: '',
  admin: '',
  bulk: '',
  vcut: '',
  fcut: '',
};
/** Chunk ids of the cutoff fixtures, by chunk_index. */
const cutChunks: Record<'vcut' | 'fcut', Array<string>> = { vcut: [], fcut: [] };
const threadIds: Array<string> = [];
const createdUserIds: Array<string> = [];
let admin: Awaited<ReturnType<typeof signInAs>>;
let employee: Awaited<ReturnType<typeof signInAs>>;
let adminThread = '';

function at(offsetMinutes: number): string {
  return new Date(Date.now() + offsetMinutes * 60_000).toISOString();
}

async function readNote(id: string): Promise<Note> {
  const { data, error } = await service
    .from('bsb_okf_sources')
    .select('id,source_modified_at,content_revision')
    .eq('id', id)
    .single();
  if (error || !data) throw error ?? new Error('note not found');
  const row = data as { id: string; source_modified_at: string; content_revision: number };
  return { id: row.id, version: row.source_modified_at, revision: Number(row.content_revision) };
}

async function insertNote(key: string, overrides: Record<string, unknown> = {}): Promise<Note> {
  const now = new Date().toISOString();
  const { data, error } = await service
    .from('bsb_okf_sources')
    .insert({
      drive_file_id: `rls-rag-${key}-${runId}`,
      title: `RAG fixture note ${key} ${runId}`,
      source_modified_at: at(-60),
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
  const note = await readNote((data as { id: string }).id);
  notes.set(key, note);
  return note;
}

function note(key: string): Note {
  const value = notes.get(key);
  if (!value) throw new Error(`no fixture note ${key}`);
  return value;
}

async function insertChunk(n: Note, text: string, embedding = NEAR, index = 0) {
  return service.from('bsb_note_chunks').insert({
    source_id: n.id,
    source_revision: n.revision,
    source_version: n.version,
    chunk_index: index,
    start_offset: 0,
    end_offset: text.length,
    content_sha256: SHA,
    chunk_text: text,
    embedding,
  });
}

async function markReady(n: Note, chunkCount = 1) {
  return service.from('bsb_note_index_state').upsert({
    source_id: n.id,
    status: 'ready',
    indexed_revision: n.revision,
    indexed_version: n.version,
    ready_at: new Date().toISOString(),
    chunk_count: chunkCount,
  });
}

async function indexNote(key: string, text: string, embedding = NEAR) {
  const n = note(key);
  const chunk = await insertChunk(n, text, embedding);
  if (chunk.error) throw chunk.error;
  const ready = await markReady(n);
  if (ready.error) throw ready.error;
}

function allSourceIds(): Array<string> {
  return [...Object.values(knowledgeIds), ...[...notes.values()].map((n) => n.id)].filter(Boolean);
}

async function match(args: {
  queryText?: string | null;
  queryEmbedding?: string | null;
  levels?: Array<string>;
  includeBsb?: boolean;
  /** Omit for every fixture source (the exact path); null for the broad (ANN) path. */
  sourceIds?: Array<string> | null;
}): Promise<Array<Row>> {
  const { data, error } = await service.rpc('match_unified_chunks', {
    query_embedding: args.queryEmbedding === undefined ? QUERY : args.queryEmbedding,
    query_text: args.queryText ?? null,
    allowed_access_levels: args.levels ?? ['all', 'admin'],
    include_bsb: args.includeBsb ?? true,
    source_ids: args.sourceIds === undefined ? allSourceIds() : args.sourceIds,
  });
  if (error) throw error;
  return (data ?? []) as Array<Row>;
}

function ref(n: Note): Ref {
  return { sourceId: n.id, version: n.version, revision: n.revision };
}

function bsbCitation(n: Note, num = 1) {
  return {
    n: num,
    kind: 'bsb',
    sourceId: n.id,
    chunkIndex: 0,
    revision: n.revision,
    version: new Date(n.version).toISOString(),
    start: 0,
    end: 10,
    sha256: SHA,
  };
}

async function insertTurn(client: SupabaseClient, userId: string, threadId: string) {
  const { data, error } = await client
    .from('unified_ai_turns')
    .insert({
      thread_id: threadId,
      user_id: userId,
      question: 'Summarize the fixture note.',
      context_used: 'bsb',
    })
    .select('id')
    .single();
  if (error || !data) throw error ?? new Error('no turn inserted');
  return (data as { id: string }).id;
}

async function persist(
  turnId: string,
  refs: Array<Ref>,
  citations: Array<unknown>,
  intent = 'summarize'
) {
  return service.rpc('persist_unified_turn_answer', {
    p_turn_id: turnId,
    p_intent: intent,
    p_status: 'complete',
    p_answer:
      intent === 'catalog'
        ? 'A fictional inventory naming a meeting note title.'
        : 'A fictional generated summary [1].',
    p_citations: citations,
    p_model: 'fixture-model',
    p_prompt_tokens: 10,
    p_completion_tokens: 5,
    p_bsb_refs: refs,
  });
}

/** Inserts an owned turn and persists an answer that used `used` notes and cited `cited`. */
async function answerUsing(used: Array<Note>, cited: Array<Note>): Promise<string> {
  const turnId = await insertTurn(admin.client, admin.userId, adminThread);
  const { data, error } = await persist(
    turnId,
    used.map(ref),
    cited.map((n, i) => bsbCitation(n, i + 1))
  );
  if (error) throw error;
  expect((data as Array<{ stored: boolean }>)[0]?.stored).toBe(true);
  return turnId;
}

type Read = {
  turn_id: string;
  answer: string | null;
  citations: Array<unknown>;
  redacted: boolean;
  redaction_reason: string | null;
  bsb_refs: Array<{ sourceId: string }>;
};

async function read(turnId: string): Promise<Read | undefined> {
  const { data, error } = await service.rpc('read_unified_turn_answers', {
    p_turn_ids: [turnId],
  });
  if (error) throw error;
  return ((data ?? []) as Array<Read>)[0];
}

async function rawAnswer(session: SqlSession, turnId: string) {
  const { out } = await session.run(
    `SELECT coalesce(purge_reason, '-') || '|' || (answer IS NULL)::text FROM public.unified_ai_turn_answers WHERE turn_id = '${turnId}';`
  );
  const [reason, answerIsNull] = out.split('|');
  return { reason: reason === '-' ? null : reason, answerIsNull: answerIsNull === 'true' };
}

function persistSql(turnId: string, n: Note): string {
  const refs = JSON.stringify([ref(n)]).replaceAll("'", "''");
  const citations = JSON.stringify([bsbCitation(n)]).replaceAll("'", "''");
  return `SELECT stored FROM public.persist_unified_turn_answer('${turnId}', 'summarize', 'complete', 'A fictional summary [1].', '${citations}'::jsonb, 'fixture-model', 1, 1, '${refs}'::jsonb);`;
}

/** Sets a note to expire a few seconds from the database clock (committed at once). */
function expireSoonSql(id: string, seconds: number): string {
  return `UPDATE public.bsb_okf_sources SET expires_at = clock_timestamp() + interval '${seconds} seconds' WHERE id = '${id}';`;
}

/** Sleeps in the database until half a second after the note's deadline. */
function sleepPastExpirySql(id: string): string {
  return `SELECT pg_sleep(greatest(0, extract(epoch FROM (expires_at - clock_timestamp()))::float8 + 0.5)) FROM public.bsb_okf_sources WHERE id = '${id}';`;
}

function sweep() {
  // Query builders are lazy: .then() sends the request now.
  return service.rpc('sweep_ineligible_bsb_content', { p_limit: 1000 }).then((result) => result);
}

async function chunkCount(sourceId: string): Promise<number> {
  const { count, error } = await service
    .from('bsb_note_chunks')
    .select('id', { count: 'exact', head: true })
    .eq('source_id', sourceId);
  if (error) throw error;
  return count ?? 0;
}

async function updateNote(key: string, values: Record<string, unknown>) {
  const { error } = await service.from('bsb_okf_sources').update(values).eq('id', note(key).id);
  expect(error).toBeNull();
}

async function newThread(userId: string): Promise<string> {
  const { data, error } = await service
    .from('unified_ai_threads')
    .insert({ user_id: userId, title: 'RLS unified RAG fixture' })
    .select('id')
    .single();
  if (error || !data) throw error ?? new Error('no thread inserted');
  const id = (data as { id: string }).id;
  threadIds.push(id);
  return id;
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
  { name: 'resolve_bsb_source_titles', args: { p_query: 'fixture', p_limit: 5 } },
  { name: 'bsb_source_is_eligible', args: { p_source_id: randomUUID() } },
  { name: 'read_unified_turn_answers', args: { p_turn_ids: [randomUUID()] } },
  { name: 'sweep_ineligible_bsb_content', args: { p_limit: 1 } },
  { name: 'purge_deleted_thread_answers', args: { p_limit: 1 } },
];

async function rpc(client: SupabaseClient, call: Call) {
  return (
    client.rpc as (name: string, args: Record<string, unknown>) => ReturnType<SupabaseClient['rpc']>
  )(call.name, call.args);
}

beforeAll(async () => {
  admin = await signInAs('admin');
  employee = await signInAs('employee');

  for (const level of ['all', 'admin', 'bulk', 'vcut', 'fcut'] as const) {
    const { data, error } = await service
      .from('knowledge_sources')
      .insert({
        title: `RAG fixture knowledge ${level} ${runId}`,
        source_type: 'manual',
        content: `fictional ${level} policy`,
        access_level: level === 'admin' ? 'admin' : 'all',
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
    ...Array.from({ length: 45 }, (_, i) => ({
      source_id: knowledgeIds.bulk,
      chunk_index: i,
      chunk_text: `The ${bulkWord} procedure, identical in every chunk.`,
      embedding: NEAR,
    })),
    // Vector cutoff: distinct distances from axis 5; only the five ranked 41st-45th by distance
    // contain the query word, so they top the full-text list.
    ...Array.from({ length: 45 }, (_, i) => ({
      source_id: knowledgeIds.vcut,
      chunk_index: i,
      chunk_text:
        i >= 40
          ? `${vWord} ${vWord} ${vWord} fictional vector cutoff chunk.`
          : 'Fictional vector cutoff chunk.',
      embedding: mix(5, 6, 0.99 - i * 0.01),
    })),
    // Full-text cutoff: chunk j holds the query word 45 - j times (distinct full-text ranks).
    // Only the five ranked 41st-45th by text have a usable vector, close to axis 8, so they top
    // the vector list; the rest are zero vectors, which never enter the vector list.
    ...Array.from({ length: 45 }, (_, j) => ({
      source_id: knowledgeIds.fcut,
      chunk_index: j,
      chunk_text: `${`${fWord} `.repeat(45 - j)}fictional text cutoff chunk.`,
      embedding: j >= 40 ? mix(8, 9, 0.99 - (j - 40) * 0.01) : ZERO,
    })),
  ]);
  if (chunks.error) throw chunks.error;
  for (const key of ['vcut', 'fcut'] as const) {
    const { data, error } = await service
      .from('knowledge_embeddings')
      .select('id,chunk_index')
      .eq('source_id', knowledgeIds[key])
      .order('chunk_index');
    if (error || !data) throw error ?? new Error(`no ${key} chunks`);
    cutChunks[key] = (data as Array<{ id: string }>).map((row) => row.id);
  }

  for (const key of [
    'live',
    'other',
    'revoked',
    'draftBack',
    'revokedAtOnly',
    'expiredByUpdate',
    'changed',
    'sameTs',
    'deleted',
  ]) {
    await insertNote(key);
    await indexNote(key, `The ${key} fictional note discusses onboarding.`);
  }

  // Chunks exist for the current revision, but the index state is not ready.
  await insertNote('notReady');
  const pending = await insertChunk(note('notReady'), 'The pending note discusses onboarding.');
  if (pending.error) throw pending.error;

  // Only full-text search can find this one: its vector is orthogonal to the query.
  await insertNote('rareName');
  await indexNote('rareName', `The educator praised ${rareName} for building confidence.`, FAR);

  adminThread = await newThread(admin.userId);
}, 180_000);

afterAll(async () => {
  if (threadIds.length > 0) await service.from('unified_ai_threads').delete().in('id', threadIds);
  const noteIds = [...notes.values()].map((n) => n.id);
  if (noteIds.length > 0) {
    await service.from('audit_logs').delete().in('record_id', noteIds);
    await service.from('bsb_okf_sources').delete().in('id', noteIds);
  }
  const knowledge = Object.values(knowledgeIds).filter(Boolean);
  if (knowledge.length > 0) {
    await service.from('knowledge_embeddings').delete().in('source_id', knowledge);
    await service.from('knowledge_sources').delete().in('id', knowledge);
  }
  for (const id of createdUserIds) await service.auth.admin.deleteUser(id);
}, 180_000);

describe('privileges', () => {
  const tables = [
    'bsb_note_chunks',
    'bsb_note_index_state',
    'unified_ai_turn_answers',
    'unified_ai_turn_answer_bsb_sources',
  ];

  it.each(tables)('refuses reads and writes on %s to anon, employee and admin', async (table) => {
    for (const client of [anonClient(), employee.client, admin.client]) {
      const readResult = await client.from(table).select('*').limit(1);
      expect(readResult.error?.code).toBe('42501');
      expect(readResult.data ?? []).toEqual([]);
      const write = await client.from(table).insert({});
      expect(write.error?.code).toBe('42501');
    }
  });

  it('gives the service role no direct access to the answer tables', async () => {
    for (const table of ['unified_ai_turn_answers', 'unified_ai_turn_answer_bsb_sources']) {
      const { error } = await service.from(table).select('*').limit(1);
      expect(error?.code).toBe('42501');
    }
  });

  it('has exactly the intended effective table privileges', async () => {
    const expected: Record<string, Record<string, Array<string>>> = {
      bsb_note_chunks: { service_role: ['SELECT', 'INSERT', 'DELETE'] },
      bsb_note_index_state: { service_role: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
      unified_ai_turn_answers: { service_role: [] },
      unified_ai_turn_answer_bsb_sources: { service_role: [] },
    };
    const session = SqlSession.open();
    try {
      for (const [table, grants] of Object.entries(expected)) {
        for (const role of ['public', 'anon', 'authenticated', 'service_role']) {
          for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
            const { out } = await session.run(
              `SELECT has_table_privilege('${role}', 'public.${table}', '${privilege}');`
            );
            const allowed = (grants[role] ?? []).includes(privilege);
            expect({ table, role, privilege, allowed: out === 't' }).toEqual({
              table,
              role,
              privilege,
              allowed,
            });
          }
        }
      }
    } finally {
      await session.close();
    }
  }, 180_000);

  it.each(
    [
      ...rpcCalls,
      {
        name: 'persist_unified_turn_answer',
        args: {
          p_turn_id: randomUUID(),
          p_intent: 'lookup',
          p_status: 'complete',
          p_answer: 'x',
          p_citations: [],
          p_model: 'm',
        },
      },
    ].map((call) => [call.name, call])
  )('refuses %s to anon, employee and admin', async (_label, call) => {
    for (const client of [anonClient(), employee.client, admin.client]) {
      const result = await rpc(client, call);
      expect(result.error?.code).toBe('42501');
    }
  });

  it.each(rpcCalls.map((call) => [call.name, call]))(
    'serves %s to the service role',
    async (_label, call) => {
      const result = await rpc(service, call);
      expect(result.error).toBeNull();
    }
  );
});

describe('match_unified_chunks', () => {
  it('serves only eligible, ready notes at their current revision', async () => {
    const rows = await match({ queryText: 'onboarding' });
    const sources = new Set(rows.filter((r) => r.kind === 'bsb').map((r) => r.source_id));
    expect(sources.has(note('live').id)).toBe(true);
    expect(sources.has(note('notReady').id)).toBe(false);
    for (const row of rows.filter((r) => r.kind === 'bsb')) {
      const source = [...notes.values()].find((n) => n.id === row.source_id);
      expect(Number(row.source_revision)).toBe(source?.revision);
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
    expect(await match({ levels: [], includeBsb: false, queryText: 'policy' })).toEqual([]);
  });

  it('finds a proper noun through full-text search that vector search alone misses', async () => {
    const vectorOnly = await match({ queryText: null });
    expect(vectorOnly.map((row) => row.source_id)).not.toContain(note('rareName').id);
    const hybrid = await match({ queryText: `What did the educator say about ${rareName}?` });
    const hit = hybrid.find((row) => row.source_id === note('rareName').id);
    expect(hit).toBeDefined();
    expect(hit?.fts_rank).toBe(1);
    expect(hit?.similarity).toBeLessThan(0.25);
  });

  it('rejects a zero-norm query vector', async () => {
    const { error } = await service.rpc('match_unified_chunks', {
      query_embedding: ZERO,
      query_text: 'policy',
      allowed_access_levels: ['all'],
      include_bsb: false,
      source_ids: [knowledgeIds.all],
    });
    expect(error?.code).toBe('22023');
  });

  it('caps each list at 40, ranks ties by id and scores by RRF on the exact path', async () => {
    const args = {
      queryText: bulkWord,
      sourceIds: [knowledgeIds.bulk],
      includeBsb: false,
    };
    const first = await match(args);
    const second = await match(args);
    expect(first).toHaveLength(24);
    expect(second.map((r) => r.chunk_id)).toEqual(first.map((r) => r.chunk_id));

    // Equal distances and equal full-text ranks: both lists rank by chunk id.
    const byId = [...first].sort((a, b) => a.chunk_id.localeCompare(b.chunk_id));
    expect(first.map((r) => r.chunk_id)).toEqual(byId.map((r) => r.chunk_id));
    first.forEach((row, i) => {
      expect(row.vector_rank).toBe(i + 1);
      expect(row.fts_rank).toBe(i + 1);
      expect(row.vector_rank).toBeLessThanOrEqual(40);
      expect(row.rrf_score).toBeCloseTo(2 / (60 + i + 1), 12);
    });

    // With 45 matching chunks, the 41st by id is outside both lists, so the exact path's cutoff
    // holds: no returned row has a rank above 40.
    const ranks = first.flatMap((r) => [r.vector_rank ?? 0, r.fts_rank ?? 0]);
    expect(Math.max(...ranks)).toBeLessThanOrEqual(40);
  });

  it('cuts the broad vector list at 40: the 41st by distance keeps only its full-text score', async () => {
    const rows = await match({
      queryEmbedding: axis(5),
      queryText: vWord,
      levels: ['all'],
      includeBsb: false,
      sourceIds: null,
    });
    const ids = cutChunks.vcut;
    const index = (row: Row) => ids.indexOf(row.chunk_id);

    // Ranked 41st-45th by distance, 1st-5th by text: without the cut they would carry a vector rank.
    const cut = rows.filter((row) => index(row) >= 40);
    expect(cut).toHaveLength(5);
    for (const row of cut) {
      expect(row.vector_rank).toBeNull();
      expect(row.fts_rank).toBeGreaterThanOrEqual(1);
      expect(row.fts_rank).toBeLessThanOrEqual(5);
      expect(row.rrf_score).toBeCloseTo(1 / (60 + (row.fts_rank ?? 0)), 12);
    }
    const kept = rows.filter((row) => index(row) >= 0 && index(row) < 40);
    expect(kept.length).toBeGreaterThan(0);
    for (const row of kept) {
      expect(row.vector_rank).toBe(index(row) + 1);
      expect(row.fts_rank).toBeNull();
      expect(row.rrf_score).toBeCloseTo(1 / (60 + index(row) + 1), 12);
    }
  });

  it('cuts the broad full-text list at 40: the 41st by text keeps only its vector score', async () => {
    const rows = await match({
      queryEmbedding: axis(8),
      queryText: fWord,
      levels: ['all'],
      includeBsb: false,
      sourceIds: null,
    });
    const ids = cutChunks.fcut;
    const index = (row: Row) => ids.indexOf(row.chunk_id);

    // Ranked 41st-45th by text, 1st-5th by distance: without the cut they would carry a text rank.
    const cut = rows.filter((row) => index(row) >= 40);
    expect(cut).toHaveLength(5);
    for (const row of cut) {
      expect(row.fts_rank).toBeNull();
      expect(row.vector_rank).toBe(index(row) - 39);
      expect(row.rrf_score).toBeCloseTo(1 / (60 + index(row) - 39), 12);
    }
    const kept = rows.filter((row) => index(row) >= 0 && index(row) < 40);
    expect(kept.length).toBeGreaterThan(0);
    for (const row of kept) {
      expect(row.fts_rank).toBe(index(row) + 1);
      expect(row.vector_rank).toBeNull();
      expect(row.rrf_score).toBeCloseTo(1 / (60 + index(row) + 1), 12);
    }
  });

  it('breaks equal-distance ties by id inside the broad candidate pool', async () => {
    const args = { queryText: bulkWord, levels: ['all'], includeBsb: false, sourceIds: null };
    const first = await match(args);
    const second = await match(args);
    expect(second).toEqual(first);

    // Every chunk at distance 0 from the query, in id order. The whole tie fits in the 100-row
    // ANN pool, so the vector list must be exactly its first 40 by id.
    const session = SqlSession.open();
    let tied: Array<string>;
    try {
      const { out } = await session.run(
        `SELECT ke.id FROM public.knowledge_embeddings ke JOIN public.knowledge_sources ks ON ks.id = ke.source_id WHERE ks.is_active AND ks.deleted_at IS NULL AND ks.access_level = 'all' AND (ke.embedding <=> '${QUERY}'::vector) = 0 ORDER BY ke.id;`
      );
      tied = out.split('\n').filter(Boolean);
    } finally {
      await session.close();
    }
    expect(tied.length).toBeGreaterThan(40);
    expect(tied.length).toBeLessThanOrEqual(100);
    const ranked = first.filter((row) => row.vector_rank !== null);
    expect(ranked.length).toBeGreaterThan(0);
    for (const row of ranked) {
      expect(row.vector_rank).toBe(tied.indexOf(row.chunk_id) + 1);
    }
  });

  it('resolves titles to ids server-side and lists the catalog without ids or ranks', async () => {
    const resolved = await service.rpc('resolve_bsb_source_titles', {
      p_query: `fixture note live ${runId}`,
      p_limit: 50,
    });
    expect(resolved.error).toBeNull();
    const ids = ((resolved.data ?? []) as Array<{ source_id: string }>).map((r) => r.source_id);
    expect(ids).toContain(note('live').id);

    const catalog = await service.rpc('list_eligible_bsb_sources', {
      p_query: `fixture note ${runId}`,
      p_limit: 50,
    });
    expect(catalog.error).toBeNull();
    const rows = (catalog.data ?? []) as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(0);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(
      [
        'newest_modified_at',
        'oldest_modified_at',
        'source_modified_at',
        'title',
        'total_count',
      ].sort()
    );
  });
});

// 20261211000010: the guards raise BSB04 (not eligible at this revision and version), so a 23514
// is only ever a CHECK constraint on the row itself.
describe('write guards', () => {
  it('refuses chunks at a revision or version other than the current one', async () => {
    const n = note('live');
    const wrongRevision = await insertChunk({ ...n, revision: n.revision + 5 }, 'x', NEAR, 9);
    expect(wrongRevision.error?.code).toBe('BSB04');
    const wrongVersion = await insertChunk({ ...n, version: at(-500) }, 'x', NEAR, 9);
    expect(wrongVersion.error?.code).toBe('BSB04');
  });

  it('refuses chunks for a note that is not approved', async () => {
    const draft = await insertNote('draftOnly', { decision: 'draft', decided_at: null });
    const { error } = await insertChunk(draft, 'Draft text.');
    expect(error?.code).toBe('BSB04');
  });

  it('refuses a ready mark at the wrong revision or with a wrong chunk count', async () => {
    const n = note('live');
    const wrongRevision = await markReady({ ...n, revision: n.revision + 5 });
    expect(wrongRevision.error?.code).toBe('BSB04');
    const wrongCount = await markReady(n, 3);
    // 20261211000006: a count mismatch has its own SQLSTATE, distinct from supersession.
    expect(wrongCount.error?.code).toBe('BSB01');
  });

  it('fails a waiting chunk writer when a same-timestamp content change commits first', async () => {
    const target = await insertNote('raceChunk');
    const session = SqlSession.open();
    try {
      await session.run(
        `BEGIN; UPDATE public.bsb_okf_sources SET okf = jsonb_set(okf, '{sourceText}', to_jsonb('A changed fictional text that keeps the same timestamp.'::text)) WHERE id = '${target.id}';`
      );
      const pending = insertChunk(target, 'Old revision text.');
      await session.waitForLockWaiter('bsb_note_chunks', pending);
      await session.run('COMMIT;');
      const { error } = await pending;
      expect(error?.code).toBe('BSB04');
      const after = await readNote(target.id);
      expect(after.version).toBe(target.version);
      expect(after.revision).toBe(target.revision + 1);
    } finally {
      await session.close();
    }
  }, 180_000);
});

describe('invalidation and purge', () => {
  it.each([
    [
      'revoke',
      'revoked',
      () => ({ decision: 'revoked', revoked_at: new Date().toISOString() }),
      'bsb_source_withdrawn',
    ],
    ['approved to draft', 'draftBack', () => ({ decision: 'draft' }), 'bsb_source_withdrawn'],
    [
      'revoked_at alone',
      'revokedAtOnly',
      () => ({ revoked_at: new Date().toISOString() }),
      'bsb_source_withdrawn',
    ],
    [
      'expiry moved into the past',
      'expiredByUpdate',
      () => ({ expires_at: at(-1) }),
      'bsb_source_withdrawn',
    ],
    ['version change', 'changed', () => ({ source_modified_at: at(-5) }), 'bsb_source_changed'],
    [
      'same-timestamp content change',
      'sameTs',
      () => ({ okf: parseOkfV02('Different fictional content, same Drive timestamp.') }),
      'bsb_source_changed',
    ],
  ])(
    'on %s: drops chunks and purges cited and uncited answers only',
    async (_label, key, values, reason) => {
      const target = note(key as string);
      const cited = await answerUsing([target], [target]);
      const uncited = await answerUsing([target, note('other')], [note('other')]);
      const unrelated = await answerUsing([note('other')], [note('other')]);
      expect(await chunkCount(target.id)).toBe(1);

      // Same write path as the BSB sources route: the service-role client under forced RLS.
      await updateNote(key as string, (values as () => Record<string, unknown>)());

      expect(await chunkCount(target.id)).toBe(0);
      const state = await service
        .from('bsb_note_index_state')
        .select('status,indexed_revision')
        .eq('source_id', target.id)
        .single();
      expect(state.data).toEqual({ status: 'stale', indexed_revision: null });

      const session = SqlSession.open();
      try {
        for (const turnId of [cited, uncited]) {
          expect(await rawAnswer(session, turnId)).toEqual({ reason, answerIsNull: true });
          const view = await read(turnId);
          expect(view).toMatchObject({ answer: null, citations: [], redacted: true });
        }
        expect(await rawAnswer(session, unrelated)).toEqual({ reason: null, answerIsNull: false });
      } finally {
        await session.close();
      }
      expect((await read(unrelated))?.redacted).toBe(false);

      const rows = await match({ queryText: 'onboarding' });
      expect(rows.map((row) => row.source_id)).not.toContain(target.id);
    },
    180_000
  );

  it('on delete: cascades chunks and state, and purges answers', async () => {
    const target = note('deleted');
    const turnId = await answerUsing([target], [target]);
    const { error } = await service.from('bsb_okf_sources').delete().eq('id', target.id);
    expect(error).toBeNull();
    notes.delete('deleted');

    expect(await chunkCount(target.id)).toBe(0);
    const view = await read(turnId);
    expect(view).toMatchObject({
      answer: null,
      redacted: true,
      redaction_reason: 'bsb_source_deleted',
    });
  });

  it('leaves chunks, revision and answers alone on an unrelated update', async () => {
    const before = note('live');
    const turnId = await answerUsing([before], [before]);
    await updateNote('live', { acl_checked_at: new Date().toISOString() });
    const after = await readNote(before.id);
    expect(after.revision).toBe(before.revision);
    expect(await chunkCount(before.id)).toBe(1);
    expect(await read(turnId)).toMatchObject({ redacted: false, answer: expect.any(String) });
  });

  it('deletes the stored answer when its turn is deleted', async () => {
    const turnId = await answerUsing([note('live')], [note('live')]);
    await service.from('unified_ai_turns').delete().eq('id', turnId);
    expect(await read(turnId)).toBeUndefined();
  });
});

describe('persist_unified_turn_answer', () => {
  it('stores the text and the refs for an eligible note', async () => {
    const turnId = await answerUsing([note('live')], [note('live')]);
    const view = await read(turnId);
    expect(view).toMatchObject({ redacted: false, answer: 'A fictional generated summary [1].' });
    expect(view?.bsb_refs.map((r) => r.sourceId)).toEqual([note('live').id]);
  });

  it('stores the marker for a stale revision and rejects citations outside the refs', async () => {
    const turnId = await insertTurn(admin.client, admin.userId, adminThread);
    const live = note('live');
    const stale = await persist(turnId, [{ ...ref(live), revision: live.revision + 7 }], []);
    expect(stale.error).toBeNull();
    expect(stale.data).toEqual([{ stored: false, purge_reason: 'bsb_source_changed' }]);

    const other = await insertTurn(admin.client, admin.userId, adminThread);
    const outside = await persist(other, [ref(live)], [bsbCitation(note('other'))]);
    expect(outside.error?.code).toBe('22023');
  });

  it.each([
    ['an empty object', () => [{}]],
    ['a mixed array', () => [bsbCitation(note('live')), { n: 2 }]],
    ['a text field', () => [{ ...bsbCitation(note('live')), text: 'quoted' }]],
    [
      'a bsb citation without its hash',
      () => [{ ...bsbCitation(note('live')), sha256: undefined }],
    ],
    [
      'a knowledge citation with bsb fields',
      () => [{ n: 1, kind: 'knowledge', sourceId: randomUUID(), chunkIndex: 0, sha256: SHA }],
    ],
    [
      'an uppercase source id',
      () => [{ n: 1, kind: 'knowledge', sourceId: randomUUID().toUpperCase(), chunkIndex: 0 }],
    ],
    [
      'a string number',
      () => [{ n: '1', kind: 'knowledge', sourceId: randomUUID(), chunkIndex: 0 }],
    ],
    [
      'a version with spaces',
      () => [
        { n: 1, kind: 'knowledge', sourceId: randomUUID(), chunkIndex: 0, version: 'not a token' },
      ],
    ],
  ] as Array<[string, () => Array<unknown>]>)(
    'rejects citations with %s',
    async (_label, citations) => {
      const turnId = await insertTurn(admin.client, admin.userId, adminThread);
      const refs = [ref(note('live'))];
      const cleaned = JSON.parse(JSON.stringify(citations()));
      const { error } = await service.rpc('persist_unified_turn_answer', {
        p_turn_id: turnId,
        p_intent: 'lookup',
        p_status: 'complete',
        p_answer: 'x',
        p_citations: cleaned,
        p_model: 'fixture-model',
        p_bsb_refs: refs,
      });
      expect(error?.code).toBe('22023');
      expect(error?.message).toBe('persist_unified_turn_answer: invalid citations');
    }
  );

  it('refuses bad input with fixed messages that never echo it', async () => {
    const turnId = await insertTurn(admin.client, admin.userId, adminThread);
    const marker = `secretprose${letters(randomUUID())}`;
    const cases: Array<Record<string, unknown>> = [
      { p_answer: `${marker} `.repeat(2_000) },
      {
        p_citations: [
          { n: 1, kind: 'knowledge', sourceId: randomUUID(), chunkIndex: 0, text: marker },
        ],
      },
      { p_model: `bad model ${marker}` },
      { p_intent: marker },
      { p_bsb_refs: [{ sourceId: marker, version: marker, revision: 1 }] },
    ];
    for (const overrides of cases) {
      const { error } = await service.rpc('persist_unified_turn_answer', {
        p_turn_id: turnId,
        p_intent: 'lookup',
        p_status: 'complete',
        p_answer: 'A fictional answer.',
        p_citations: [],
        p_model: 'fixture-model',
        p_bsb_refs: [],
        ...overrides,
      });
      expect(error?.code).toBe('22023');
      expect(JSON.stringify(error)).not.toContain(marker);
    }
  });

  it('stores the marker when a revoke commits while the write waits (revoke first)', async () => {
    const target = await insertNote('raceRevokeFirst');
    await indexNote('raceRevokeFirst', 'Race note text.');
    const turnId = await insertTurn(admin.client, admin.userId, adminThread);
    const session = SqlSession.open();
    try {
      await session.run(
        `BEGIN; UPDATE public.bsb_okf_sources SET decision = 'revoked', revoked_at = now() WHERE id = '${target.id}';`
      );
      const pending = persist(turnId, [ref(target)], [bsbCitation(target)]);
      await session.waitForLockWaiter('persist_unified_turn_answer', pending);
      await session.run('COMMIT;');
      const { data, error } = await pending;
      expect(error).toBeNull();
      expect(data).toEqual([{ stored: false, purge_reason: 'bsb_source_withdrawn' }]);
      expect(await rawAnswer(session, turnId)).toEqual({
        reason: 'bsb_source_withdrawn',
        answerIsNull: true,
      });
    } finally {
      await session.close();
    }
  }, 180_000);

  it('purges the answer when a revoke waits for the write (write first)', async () => {
    const target = await insertNote('raceWriteFirst');
    await indexNote('raceWriteFirst', 'Race note text.');
    const turnId = await insertTurn(admin.client, admin.userId, adminThread);
    const refs = JSON.stringify([ref(target)]).replaceAll("'", "''");
    const citations = JSON.stringify([bsbCitation(target)]).replaceAll("'", "''");
    const session = SqlSession.open();
    try {
      const held = await session.run(
        `BEGIN; SELECT stored FROM public.persist_unified_turn_answer('${turnId}', 'summarize', 'complete', 'A fictional summary [1].', '${citations}'::jsonb, 'fixture-model', 1, 1, '${refs}'::jsonb);`
      );
      expect(held.out).toBe('t');
      // Query builders are lazy: .then() sends the request now, while the write holds its locks.
      const pending = service
        .from('bsb_okf_sources')
        .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
        .eq('id', target.id)
        .then((result) => result);
      await session.waitForLockWaiter('bsb_okf_sources', pending);
      await session.run('COMMIT;');
      const { error } = await pending;
      expect(error).toBeNull();
      expect(await rawAnswer(session, turnId)).toEqual({
        reason: 'bsb_source_withdrawn',
        answerIsNull: true,
      });
    } finally {
      await session.close();
    }
  }, 180_000);

  it('stores the marker when a same-timestamp content change commits while the write waits', async () => {
    const target = await insertNote('raceContent');
    await indexNote('raceContent', 'Race note text.');
    const turnId = await insertTurn(admin.client, admin.userId, adminThread);
    const session = SqlSession.open();
    try {
      await session.run(
        `BEGIN; UPDATE public.bsb_okf_sources SET okf = jsonb_set(okf, '{sourceText}', to_jsonb('Changed fictional text with the same timestamp.'::text)) WHERE id = '${target.id}';`
      );
      const pending = persist(turnId, [ref(target)], [bsbCitation(target)]);
      await session.waitForLockWaiter('persist_unified_turn_answer', pending);
      await session.run('COMMIT;');
      const { data, error } = await pending;
      expect(error).toBeNull();
      expect(data).toEqual([{ stored: false, purge_reason: 'bsb_source_changed' }]);
    } finally {
      await session.close();
    }
  }, 180_000);
});

describe('time-based expiry', () => {
  it('redacts on read as soon as a note expires, and the sweep purges it', async () => {
    const target = await insertNote('expiresSoon');
    await indexNote('expiresSoon', `The expiring note mentions ${rareName}x.`);
    const turnId = await answerUsing([target], [target]);
    expect((await read(turnId))?.redacted).toBe(false);

    // Deadline and waiting both on the database clock (no host clock). After this update the note
    // stays eligible; then no row update happens: only time passes.
    const clock = SqlSession.open();
    try {
      await clock.run(expireSoonSql(target.id, 3));
      expect((await readNote(target.id)).revision).toBe(target.revision);
      await clock.run(sleepPastExpirySql(target.id));
    } finally {
      await clock.close();
    }

    const view = await read(turnId);
    expect(view).toMatchObject({
      answer: null,
      redacted: true,
      redaction_reason: 'bsb_source_withdrawn',
    });
    const rows = await match({ queryText: 'expiring note' });
    expect(rows.map((r) => r.source_id)).not.toContain(target.id);

    const swept = await service.rpc('sweep_ineligible_bsb_content', { p_limit: 1000 });
    expect(swept.error).toBeNull();
    const counts = (swept.data as Array<Record<string, number>>)[0];
    expect(counts?.sources_swept).toBeGreaterThanOrEqual(1);
    expect(counts?.answers_purged).toBeGreaterThanOrEqual(1);
    expect(await chunkCount(target.id)).toBe(0);

    const session = SqlSession.open();
    try {
      expect(await rawAnswer(session, turnId)).toEqual({
        reason: 'bsb_source_ineligible',
        answerIsNull: true,
      });
    } finally {
      await session.close();
    }
  }, 180_000);
});

describe('expiry, renewal and the sweep', () => {
  it('erases answers from before a lapse when an expired note is renewed before the sweep', async () => {
    const target = await insertNote('renewed');
    await indexNote('renewed', 'Renewal note text.');
    const turnId = await answerUsing([target], [target]);
    const session = SqlSession.open();
    try {
      await session.run(expireSoonSql(target.id, 2));
      expect((await readNote(target.id)).revision).toBe(target.revision);
      await session.run(sleepPastExpirySql(target.id));
      expect((await read(turnId))?.redacted).toBe(true);

      // Renewed with no content change; no sweep has run.
      await updateNote('renewed', { expires_at: at(60) });
      expect((await readNote(target.id)).revision).toBe(target.revision + 1);
      expect(await rawAnswer(session, turnId)).toEqual({
        reason: 'bsb_source_ineligible',
        answerIsNull: true,
      });
    } finally {
      await session.close();
    }
  }, 180_000);

  it('keeps answers through a renewal that took the lock before the deadline', async () => {
    const target = await insertNote('onTimeRenewal');
    await indexNote('onTimeRenewal', 'On-time renewal text.');
    const turnId = await answerUsing([target], [target]);
    const holder = SqlSession.open();
    const clock = SqlSession.open();
    try {
      await holder.run(expireSoonSql(target.id, 3));
      // Renewal taken before the deadline, left uncommitted.
      await holder.run(
        `BEGIN; UPDATE public.bsb_okf_sources SET expires_at = clock_timestamp() + interval '1 hour' WHERE id = '${target.id}';`
      );
      // A second session sees the committed (old) deadline; the holder would see its new one.
      await clock.run(sleepPastExpirySql(target.id));

      // Lock-free readers judge the committed row, which has lapsed: they fail closed.
      expect(await read(turnId)).toMatchObject({ answer: null, redacted: true });

      await holder.run('COMMIT;');
      const view = await read(turnId);
      expect(view?.redacted).toBe(false);
      expect(view?.answer).not.toBeNull();
      expect((await readNote(target.id)).revision).toBe(target.revision);
      expect(await rawAnswer(holder, turnId)).toEqual({ reason: null, answerIsNull: false });
    } finally {
      await holder.close();
      await clock.close();
    }
  }, 180_000);

  it('judges expiry after the lock: a write that waited past the deadline stores the marker', async () => {
    const target = await insertNote('crossExpiry');
    await indexNote('crossExpiry', 'Crossing note text.');
    const turnId = await insertTurn(admin.client, admin.userId, adminThread);
    const session = SqlSession.open();
    try {
      // The held update leaves the note eligible for 2 more seconds and blocks the write's lock.
      await session.run(
        `BEGIN; UPDATE public.bsb_okf_sources SET expires_at = clock_timestamp() + interval '2 seconds' WHERE id = '${target.id}';`
      );
      const pending = persist(turnId, [ref(target)], [bsbCitation(target)]);
      await session.waitForLockWaiter('persist_unified_turn_answer', pending);
      // The write's transaction began before the deadline; cross it while it waits.
      await session.run(sleepPastExpirySql(target.id));
      await session.run('COMMIT;');
      const { data, error } = await pending;
      expect(error).toBeNull();
      expect(data).toEqual([{ stored: false, purge_reason: 'bsb_source_withdrawn' }]);
      expect(await rawAnswer(session, turnId)).toEqual({
        reason: 'bsb_source_withdrawn',
        answerIsNull: true,
      });
    } finally {
      await session.close();
    }
  }, 180_000);

  it('makes the sweep wait for a write in flight, then erase it', async () => {
    // Not indexed: the in-flight answer is the note's only dependent row.
    const target = await insertNote('inFlight');
    const turnId = await insertTurn(admin.client, admin.userId, adminThread);
    const session = SqlSession.open();
    try {
      await session.run(expireSoonSql(target.id, 3));
      const held = await session.run(`BEGIN; ${persistSql(turnId, target)}`);
      expect(held.out).toBe('t');
      await session.run(sleepPastExpirySql(target.id));

      const pending = sweep();
      await session.waitForLockWaiter('sweep_ineligible_bsb_content', pending);
      await session.run('COMMIT;');
      const { error } = await pending;
      expect(error).toBeNull();
      expect(await rawAnswer(session, turnId)).toEqual({
        reason: 'bsb_source_ineligible',
        answerIsNull: true,
      });
    } finally {
      await session.close();
    }
  }, 180_000);

  it('skips a note renewed while the sweep waited, keeping the answer written after renewal', async () => {
    const target = await insertNote('sweepRenew');
    await indexNote('sweepRenew', 'Sweep renewal text.');
    const oldTurn = await answerUsing([target], [target]);
    const freshTurn = await insertTurn(admin.client, admin.userId, adminThread);
    const session = SqlSession.open();
    try {
      await session.run(expireSoonSql(target.id, 2));
      await session.run(sleepPastExpirySql(target.id));

      // In one open transaction: renew, then write a fresh answer at the new revision.
      const renewed = await session.run(
        `BEGIN; UPDATE public.bsb_okf_sources SET expires_at = clock_timestamp() + interval '1 hour' WHERE id = '${target.id}' RETURNING content_revision;`
      );
      const revision = Number(renewed.out.split('\n').pop());
      expect(revision).toBe(target.revision + 1);
      const held = await session.run(persistSql(freshTurn, { ...target, revision }));
      expect(held.out).toBe('t');

      // The sweep picked the expired note from its snapshot and must wait for the renewal.
      const pending = sweep();
      await session.waitForLockWaiter('sweep_ineligible_bsb_content', pending);
      await session.run('COMMIT;');
      const { error } = await pending;
      expect(error).toBeNull();

      expect(await rawAnswer(session, freshTurn)).toEqual({ reason: null, answerIsNull: false });
      expect(await rawAnswer(session, oldTurn)).toEqual({
        reason: 'bsb_source_ineligible',
        answerIsNull: true,
      });
      expect((await read(freshTurn))?.redacted).toBe(false);
    } finally {
      await session.close();
    }
  }, 180_000);
  it('skips a note it cannot lock in time, keeps its other purges and reports the skip', async () => {
    const held = await insertNote('sweepHeld');
    await indexNote('sweepHeld', 'Held note text.');
    const heldTurn = await answerUsing([held], [held]);
    const free = await insertNote('sweepFree');
    await indexNote('sweepFree', 'Free note text.');
    const freeTurn = await answerUsing([free], [free]);
    const session = SqlSession.open();
    try {
      await session.run(
        `UPDATE public.bsb_okf_sources SET expires_at = clock_timestamp() + interval '2 seconds' WHERE id IN ('${held.id}', '${free.id}');`
      );
      await session.run(sleepPastExpirySql(held.id));
      // Held for longer than the sweep's 2 s lock timeout: the sweep gives up on this note only.
      await session.run(
        `BEGIN; SELECT 1 FROM public.bsb_okf_sources WHERE id = '${held.id}' FOR SHARE;`
      );
      const pending = sweep();
      await session.waitForLockWaiter('sweep_ineligible_bsb_content', pending);
      const { data, error } = await pending;
      expect(error).toBeNull();
      const counts = (data as Array<Record<string, number>>)[0];
      expect(counts?.sources_skipped).toBeGreaterThanOrEqual(1);
      expect(await rawAnswer(session, freeTurn)).toEqual({
        reason: 'bsb_source_ineligible',
        answerIsNull: true,
      });
      expect(await rawAnswer(session, heldTurn)).toEqual({ reason: null, answerIsNull: false });
      await session.run('ROLLBACK;');
      // The next run retries the skipped note.
      const retry = await sweep();
      expect(retry.error).toBeNull();
      expect(await rawAnswer(session, heldTurn)).toEqual({
        reason: 'bsb_source_ineligible',
        answerIsNull: true,
      });
    } finally {
      await session.close();
    }
  }, 180_000);

  it('takes notes with stored text first, so filler candidates cannot starve them', async () => {
    // Fillers sort ahead by id and have nothing to erase: expired a minute ago, no chunks or answers.
    for (const key of ['filler0', 'filler1', 'filler2']) {
      await insertNote(key, { id: `00000000-${randomUUID().slice(9)}`, expires_at: at(-1) });
    }
    // Revoked with a deadline still ahead: not a candidate at all (its deadline hasn't passed).
    await insertNote('futureDeadline', {
      id: `00000000-${randomUUID().slice(9)}`,
      decision: 'revoked',
      revoked_at: new Date().toISOString(),
      expires_at: at(60),
    });
    const target = await insertNote('starved', { id: `00000001-${randomUUID().slice(9)}` });
    await indexNote('starved', 'Starved note text.');
    const turnId = await answerUsing([target], [target]);
    const session = SqlSession.open();
    try {
      await session.run(expireSoonSql(target.id, 2));
      await session.run(sleepPastExpirySql(target.id));

      // Two slots, three fillers ahead of the target by id.
      const swept = await service.rpc('sweep_ineligible_bsb_content', { p_limit: 2 });
      expect(swept.error).toBeNull();
      expect(await rawAnswer(session, turnId)).toEqual({
        reason: 'bsb_source_ineligible',
        answerIsNull: true,
      });
      expect(await chunkCount(target.id)).toBe(0);
    } finally {
      await session.close();
    }
  }, 180_000);
});

describe('retention of answers in deleted threads', () => {
  it('purges answers in threads deleted more than 7 days ago and keeps the rest', async () => {
    const oldThread = await newThread(admin.userId);
    const recentThread = await newThread(admin.userId);
    const oldTurn = await insertTurn(admin.client, admin.userId, oldThread);
    const recentTurn = await insertTurn(admin.client, admin.userId, recentThread);
    for (const turnId of [oldTurn, recentTurn]) {
      const { error } = await persist(turnId, [], []);
      expect(error).toBeNull();
    }
    await service
      .from('unified_ai_threads')
      .update({ deleted_at: at(-8 * 24 * 60) })
      .eq('id', oldThread);
    await service
      .from('unified_ai_threads')
      .update({ deleted_at: at(-6 * 24 * 60) })
      .eq('id', recentThread);

    const purged = await service.rpc('purge_deleted_thread_answers', { p_limit: 5000 });
    expect(purged.error).toBeNull();
    expect(Number(purged.data)).toBeGreaterThanOrEqual(1);

    expect(await read(oldTurn)).toMatchObject({
      redacted: true,
      redaction_reason: 'thread_retention',
    });
    expect((await read(recentTurn))?.redacted).toBe(false);
  });
});

describe('soft-delete timestamp of threads', () => {
  it('stamps deleted_at with the database clock and refuses a thread born deleted', async () => {
    const thread = await newThread(employee.userId);
    const { error } = await employee.client
      .from('unified_ai_threads')
      .update({ deleted_at: '2999-01-01T00:00:00Z' })
      .eq('id', thread);
    expect(error).toBeNull();
    const { data } = await service
      .from('unified_ai_threads')
      .select('deleted_at')
      .eq('id', thread)
      .single();
    const stamped = Date.parse((data as { deleted_at: string }).deleted_at);
    expect(Math.abs(stamped - Date.now())).toBeLessThan(5 * 60_000);

    const inserted = await employee.client.from('unified_ai_threads').insert({
      user_id: employee.userId,
      title: 'RLS unified RAG fixture born deleted',
      deleted_at: at(-30 * 24 * 60),
    });
    expect(inserted.error?.code).toBe('42501');
    expect(inserted.error?.message).toContain('deleted_at is set by the database');
  });
});

describe('turn columns and the meeting-note role gate', () => {
  it('refuses server-controlled turn columns from a signed-in owner', async () => {
    const thread = await newThread(employee.userId);
    for (const values of [{ uses_bsb: true }, { intent: 'lookup' }, { answer_version: 2 }]) {
      const { error } = await employee.client.from('unified_ai_turns').insert({
        thread_id: thread,
        user_id: employee.userId,
        question: 'Can I set server columns?',
        context_used: 'knowledge',
        ...values,
      });
      expect(error?.code).toBe('42501');
    }
  });

  it('hides a turn that used notes from its owner after demotion', async () => {
    const email = `rls-rag-demote-${runId}@example.com`;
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
    const signedIn = await client.auth.signInWithPassword({ email, password });
    expect(signedIn.error).toBeNull();
    const thread = await newThread(userId);
    const turnId = await insertTurn(client, userId, thread);
    const { error } = await persist(turnId, [ref(note('live'))], [bsbCitation(note('live'))]);
    expect(error).toBeNull();

    const visible = await client.from('unified_ai_turns').select('id,uses_bsb').eq('id', turnId);
    expect(visible.data).toEqual([{ id: turnId, uses_bsb: true }]);

    const demote = await service.from('users').update({ role: 'employee' }).eq('id', userId);
    expect(demote.error).toBeNull();
    const hidden = await client.from('unified_ai_turns').select('id').eq('id', turnId);
    expect(hidden.error).toBeNull();
    expect(hidden.data).toEqual([]);
  });
});

describe('catalog answers that name notes (PR3 B1)', () => {
  // A catalog answer renders note titles (and topic snippets) without citing them, so it
  // persists refs only. Withdrawal and demotion must still hide it.
  async function catalogAnswer(client: SupabaseClient, userId: string, thread: string, n: Note) {
    const turnId = await insertTurn(client, userId, thread);
    const { data, error } = await persist(turnId, [ref(n)], [], 'catalog');
    expect(error).toBeNull();
    expect((data as Array<{ stored: boolean }>)[0]?.stored).toBe(true);
    return turnId;
  }

  it('redacts a stored catalog answer when a note it names is withdrawn', async () => {
    const target = await insertNote('catalogWithdrawn');
    const turnId = await catalogAnswer(admin.client, admin.userId, adminThread, target);
    expect(await read(turnId)).toMatchObject({ redacted: false, answer: expect.any(String) });
    const turn = await admin.client.from('unified_ai_turns').select('uses_bsb').eq('id', turnId);
    expect(turn.data).toEqual([{ uses_bsb: true }]);

    await updateNote('catalogWithdrawn', {
      decision: 'revoked',
      revoked_at: new Date().toISOString(),
    });
    expect(await read(turnId)).toMatchObject({
      answer: null,
      citations: [],
      redacted: true,
      redaction_reason: 'bsb_source_withdrawn',
    });
  });

  it('hides a catalog turn that named a note from its owner after demotion', async () => {
    const email = `rls-rag-catalog-demote-${runId}@example.com`;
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
    const signedIn = await client.auth.signInWithPassword({ email, password });
    expect(signedIn.error).toBeNull();
    const thread = await newThread(userId);
    const turnId = await catalogAnswer(client, userId, thread, note('live'));
    const visible = await client.from('unified_ai_turns').select('id,uses_bsb').eq('id', turnId);
    expect(visible.data).toEqual([{ id: turnId, uses_bsb: true }]);

    const demote = await service.from('users').update({ role: 'employee' }).eq('id', userId);
    expect(demote.error).toBeNull();
    const hidden = await client.from('unified_ai_turns').select('id').eq('id', turnId);
    expect(hidden.error).toBeNull();
    expect(hidden.data).toEqual([]);
  });
});

// The local-only guard in local-supabase.ts already refuses remote URLs; this keeps the import
// used so a misconfigured environment fails here, before any fixture is written.
it('runs against the local stack', () => {
  expect(new URL(localEnv.url).hostname).toMatch(/^(localhost|127\.0\.0\.1|\[::1\]|::1)$/);
});
