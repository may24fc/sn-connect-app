import { type EmbedBatchFn, type IndexOutcome, indexBsbSource } from '@/lib/ai/rag/bsb-index';
import { parseOkfV02 } from '@/lib/bsb/okf';
import { chunkDocument } from '@hr-portal/ai';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import type { Corpus } from './types';

/**
 * The bench's access to the LOCAL Supabase stack (plan "Local real-stack runner"). It refuses any
 * non-loopback URL (after `loadLocalSupabaseEnv` already did) and refuses in CI. The service-role
 * key is never printed. Every row it writes carries the `ragbench-` prefix (notes: `drive_file_id`;
 * documents: `metadata.ragbench`), and it only ever deletes rows with that marker: the local
 * database is shared with other worktrees.
 */

export const DRIVE_PREFIX = 'ragbench-';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export type TargetRefusal = 'ci' | 'not_loopback' | 'invalid_url';

export class BenchTargetError extends Error {
  constructor(readonly reason: TargetRefusal) {
    super(
      reason === 'ci'
        ? 'rag-bench never runs against a database in CI.'
        : 'rag-bench runs against the local Supabase stack only (loopback URL required).'
    );
    this.name = 'BenchTargetError';
  }
}

export function isCi(env: Record<string, string | undefined> = process.env): boolean {
  const ci = env.CI;
  return ci !== undefined && ci !== '' && ci !== '0' && ci !== 'false';
}

/** Throws unless `url` is a loopback URL and the process is not in CI. No network. */
export function assertLocalTarget(
  url: string,
  env: Record<string, string | undefined> = process.env
): void {
  if (isCi(env)) throw new BenchTargetError('ci');
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new BenchTargetError('invalid_url');
  }
  if (!LOOPBACK.has(host)) throw new BenchTargetError('not_loopback');
}

/** `ragbench-<lockHash8>-<key>`: a seed at another lock hash is replaced, never mixed. */
export function driveFileIdFor(lockHash: string, key: string): string {
  return `${DRIVE_PREFIX}${lockHash.slice(0, 8)}-${key}`;
}

export interface BenchUser {
  client: SupabaseClient;
  userId: string;
}

export interface BenchDb {
  admin: SupabaseClient;
  signIn(role: 'admin' | 'employee'): Promise<BenchUser>;
}

/** Connects to the local stack. The env loader and the sign-in helper load only after the guard. */
export async function connectLocal(root: string = process.cwd()): Promise<BenchDb> {
  if (isCi()) throw new BenchTargetError('ci');
  const { loadLocalSupabaseEnv } = await import('../../../scripts/e2e/local-supabase-env.mjs');
  const env = loadLocalSupabaseEnv(root) as { url: string; serviceRoleKey: string };
  assertLocalTarget(env.url);
  const rls = await import('../../rls/local-supabase');
  const admin = createClient(env.url, env.serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  return { admin, signIn: (role) => rls.signInAs(role) };
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface SeededNote {
  id: string;
  driveFileId: string;
  /** `source_modified_at` as the database returns it. */
  version: string;
  revision: number;
}

export interface SeedManifest {
  lockHash: string;
  notes: Record<string, SeededNote>;
  documents: Record<string, { id: string }>;
}

interface NoteRow {
  id: string;
  drive_file_id: string;
  source_modified_at: string;
  content_revision: number | string;
}

async function pagedSelect<T>(
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>
): Promise<Array<T>> {
  const out: Array<T> = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await page(from, from + 499);
    if (error) throw new Error('local database read failed');
    const rows = (data ?? []) as Array<T>;
    out.push(...rows);
    if (rows.length < 500) return out;
  }
}

async function benchNoteRows(admin: SupabaseClient): Promise<Array<NoteRow>> {
  return pagedSelect<NoteRow>((from, to) =>
    admin
      .from('bsb_okf_sources')
      .select('id,drive_file_id,source_modified_at,content_revision')
      .like('drive_file_id', `${DRIVE_PREFIX}%`)
      .order('drive_file_id')
      .range(from, to)
  );
}

async function benchDocumentRows(
  admin: SupabaseClient
): Promise<Array<{ id: string; metadata: Record<string, unknown> | null }>> {
  return pagedSelect((from, to) =>
    admin
      .from('knowledge_sources')
      .select('id,metadata')
      .not('metadata->>ragbench', 'is', null)
      .order('id')
      .range(from, to)
  );
}

async function readyIds(admin: SupabaseClient, rows: ReadonlyArray<NoteRow>): Promise<Set<string>> {
  const ready = new Set<string>();
  for (let i = 0; i < rows.length; i += 200) {
    const slice = rows.slice(i, i + 200);
    const { data, error } = await admin
      .from('bsb_note_index_state')
      .select('source_id,status,indexed_revision')
      .in(
        'source_id',
        slice.map((row) => row.id)
      );
    if (error) throw new Error('local database read failed');
    const revisions = new Map(slice.map((row) => [row.id, Number(row.content_revision)]));
    for (const state of (data ?? []) as Array<{
      source_id: string;
      status: string;
      indexed_revision: number | null;
    }>) {
      if (state.status === 'ready' && state.indexed_revision === revisions.get(state.source_id)) {
        ready.add(state.source_id);
      }
    }
  }
  return ready;
}

/**
 * The manifest of the current seed: every corpus note and document must be present at this lock
 * hash (and every note ready), else it throws ("run --seed").
 */
export async function loadManifest(
  admin: SupabaseClient,
  corpus: Corpus,
  lockHash: string
): Promise<SeedManifest> {
  const rows = await benchNoteRows(admin);
  const byDrive = new Map(rows.map((row) => [row.drive_file_id, row]));
  const ready = await readyIds(admin, rows);
  const manifest: SeedManifest = { lockHash, notes: {}, documents: {} };
  for (const note of corpus.notes) {
    const row = byDrive.get(driveFileIdFor(lockHash, note.key));
    if (!(row && ready.has(row.id))) {
      throw new Error('The bench corpus is not seeded at this lock hash; run --seed first.');
    }
    manifest.notes[note.key] = {
      id: row.id.toLowerCase(),
      driveFileId: row.drive_file_id,
      version: row.source_modified_at,
      revision: Number(row.content_revision),
    };
  }
  const hash8 = lockHash.slice(0, 8);
  for (const doc of await benchDocumentRows(admin)) {
    const key = doc.metadata?.key;
    if (doc.metadata?.ragbench === hash8 && typeof key === 'string') {
      manifest.documents[key] = { id: doc.id.toLowerCase() };
    }
  }
  for (const doc of corpus.documents) {
    if (!manifest.documents[doc.key]) {
      throw new Error('The bench documents are not seeded at this lock hash; run --seed first.');
    }
  }
  return manifest;
}

// ---------------------------------------------------------------------------
// Seed and reset
// ---------------------------------------------------------------------------

export interface ResetResult {
  notes: number;
  documents: number;
}

async function deleteNotes(admin: SupabaseClient, ids: ReadonlyArray<string>): Promise<void> {
  for (let i = 0; i < ids.length; i += 100) {
    const { error } = await admin
      .from('bsb_okf_sources')
      .delete()
      .in('id', ids.slice(i, i + 100))
      .like('drive_file_id', `${DRIVE_PREFIX}%`);
    if (error) throw new Error('local database delete failed');
  }
}

async function deleteDocuments(admin: SupabaseClient, ids: ReadonlyArray<string>): Promise<void> {
  if (ids.length === 0) return;
  const embeddings = await admin.from('knowledge_embeddings').delete().in('source_id', ids);
  if (embeddings.error) throw new Error('local database delete failed');
  const sources = await admin
    .from('knowledge_sources')
    .delete()
    .in('id', ids)
    .not('metadata->>ragbench', 'is', null);
  if (sources.error) throw new Error('local database delete failed');
}

/** Deletes every bench row (any lock hash), and only bench rows. */
export async function reset(admin: SupabaseClient): Promise<ResetResult> {
  const notes = await benchNoteRows(admin);
  await deleteNotes(
    admin,
    notes.map((row) => row.id)
  );
  const documents = await benchDocumentRows(admin);
  await deleteDocuments(
    admin,
    documents.map((doc) => doc.id)
  );
  return { notes: notes.length, documents: documents.length };
}

export interface SeedResult {
  manifest: SeedManifest;
  inserted: number;
  removedStale: number;
  outcomes: Partial<Record<IndexOutcome | 'skipped_ready' | 'error', number>>;
  documentsInserted: number;
}

/** The RLS-test row shape (`unified-rag-backfill.rls.test.ts`), with the bench's own values. */
function noteRow(lockHash: string, note: Corpus['notes'][number]) {
  const decidedAt = new Date(`${note.date}T20:00:00Z`).toISOString();
  return {
    drive_file_id: driveFileIdFor(lockHash, note.key),
    title: note.title,
    source_modified_at: note.modifiedAt,
    source_owner_email: 'owner@example.test',
    classification: 'Imported Google Doc',
    retention_rule: 'never',
    processor: 'openai',
    acl_checked_at: decidedAt,
    decided_at: decidedAt,
    decision: 'approved',
    approval_origin: 'auto',
    import_source: 'auto',
    imported_by: null,
    reviewer_id: null,
    okf: parseOkfV02(note.text),
  };
}

async function pool<T>(
  items: ReadonlyArray<T>,
  size: number,
  work: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next] as T;
      next += 1;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, lane));
}

/**
 * Idempotent seed: rows at another lock hash are deleted, missing notes inserted, and every note
 * not already ready is indexed through production's `indexBsbSource` (its chunker and embedding
 * input) with the injected (cached) embedder. Documents are chunked and embedded as the upload
 * route does (`chunkDocument`, the chunk text as input).
 */
export async function seed(
  admin: SupabaseClient,
  corpus: Corpus,
  lockHash: string,
  embed: EmbedBatchFn,
  progress?: (done: number, total: number) => void
): Promise<SeedResult> {
  const prefix = driveFileIdFor(lockHash, '');
  const existing = await benchNoteRows(admin);
  const stale = existing.filter((row) => !row.drive_file_id.startsWith(prefix));
  await deleteNotes(
    admin,
    stale.map((row) => row.id)
  );
  const current = new Map(
    existing
      .filter((row) => row.drive_file_id.startsWith(prefix))
      .map((row) => [row.drive_file_id, row])
  );
  const missing = corpus.notes.filter((note) => !current.has(driveFileIdFor(lockHash, note.key)));
  for (let i = 0; i < missing.length; i += 25) {
    const { error } = await admin
      .from('bsb_okf_sources')
      .insert(missing.slice(i, i + 25).map((note) => noteRow(lockHash, note)));
    if (error) throw new Error('local database insert failed');
  }

  const rows = (await benchNoteRows(admin)).filter((row) => row.drive_file_id.startsWith(prefix));
  const ready = await readyIds(admin, rows);
  const outcomes: SeedResult['outcomes'] = {};
  const count = (key: keyof SeedResult['outcomes']) => {
    outcomes[key] = (outcomes[key] ?? 0) + 1;
  };
  let done = 0;
  await pool(rows, 4, async (row) => {
    if (ready.has(row.id)) count('skipped_ready');
    else {
      try {
        count((await indexBsbSource({ admin, embed }, row.id)).outcome);
      } catch {
        count('error');
      }
    }
    done += 1;
    progress?.(done, rows.length);
  });

  // Documents: replace any at another hash; insert the missing ones with their chunks.
  const hash8 = lockHash.slice(0, 8);
  const docs = await benchDocumentRows(admin);
  await deleteDocuments(
    admin,
    docs.filter((doc) => doc.metadata?.ragbench !== hash8).map((doc) => doc.id)
  );
  const present = new Set(
    docs.filter((doc) => doc.metadata?.ragbench === hash8).map((doc) => doc.metadata?.key)
  );
  let documentsInserted = 0;
  for (const doc of corpus.documents.filter((d) => !present.has(d.key))) {
    const { data, error } = await admin
      .from('knowledge_sources')
      .insert({
        title: doc.title,
        source_type: 'manual',
        content: doc.text,
        processing_status: 'ready',
        is_active: true,
        access_level: doc.accessLevel,
        metadata: { ragbench: hash8, key: doc.key },
      })
      .select('id')
      .single();
    if (error || !data) throw new Error('local database insert failed');
    const id = (data as { id: string }).id;
    const { chunks } = chunkDocument({
      id,
      content: doc.text,
      sourceType: 'manual',
      title: doc.title,
    });
    const { embeddings } = await embed(
      chunks.map((chunk) => chunk.content),
      {}
    );
    const insert = await admin.from('knowledge_embeddings').insert(
      chunks.map((chunk, i) => ({
        source_id: id,
        chunk_index: chunk.metadata.chunkIndex,
        chunk_text: chunk.content,
        embedding: JSON.stringify(embeddings[i]),
        metadata: { ...chunk.metadata },
      }))
    );
    if (insert.error) throw new Error('local database insert failed');
    documentsInserted += 1;
  }

  return {
    manifest: await loadManifest(admin, corpus, lockHash),
    inserted: missing.length,
    removedStale: stale.length,
    outcomes,
    documentsInserted,
  };
}

/**
 * Foreign data guard: eligible, ready meeting notes that are not the bench's (another worktree's
 * fixtures). They compete in retrieval, so a baseline is refused unless this is 0.
 */
export async function foreignEligibleNotes(admin: SupabaseClient): Promise<number> {
  const rows = await pagedSelect<NoteRow>((from, to) =>
    admin
      .from('bsb_okf_sources')
      .select('id,drive_file_id,source_modified_at,content_revision')
      .not('drive_file_id', 'like', `${DRIVE_PREFIX}%`)
      .eq('decision', 'approved')
      .is('revoked_at', null)
      .order('id')
      .range(from, to)
  );
  if (rows.length === 0) return 0;
  return (await readyIds(admin, rows)).size;
}
