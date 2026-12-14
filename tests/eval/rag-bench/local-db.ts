import { type EmbedBatchFn, type IndexOutcome, indexBsbSource } from '@/lib/ai/rag/bsb-index';
import { parseOkfV02 } from '@/lib/bsb/okf';
import { chunkDocument } from '@hr-portal/ai';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import type { Corpus } from './types';

/**
 * The bench's access to the LOCAL Supabase stack (plan "Local real-stack runner"). It refuses any
 * non-loopback URL (after `loadLocalSupabaseEnv` already did) and refuses in CI. The service-role
 * key is never printed. Every row it writes carries an exact `ragbench-<hash8>-<key>` marker
 * (notes: `drive_file_id`; documents: `metadata.ragbench`), and it only ever deletes a parent row
 * whose marker validates and still matches at delete time (FK cascades remove its chunks): the
 * local database is shared with other worktrees. Writes take only the branded client that
 * `connectLocal` issues (canonical loopback origin, redirects refused).
 */

export const DRIVE_PREFIX = 'ragbench-';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Fixed labels for setup failures whose cause may carry external text (never printed). */
export const STAGE_ERROR_LABELS = ['sign_in_failed', 'seed_embedding_failed'] as const;
export type StageErrorLabel = (typeof STAGE_ERROR_LABELS)[number];

export class BenchStageError extends Error {
  constructor(readonly label: StageErrorLabel) {
    super(
      label === 'sign_in_failed'
        ? 'rag-bench could not sign in a sample account; run `pnpm e2e:seed`.'
        : 'rag-bench could not embed the bench documents.'
    );
    this.name = 'BenchStageError';
  }
}

export type TargetRefusal =
  | 'ci'
  | 'not_loopback'
  | 'invalid_url'
  | 'not_canonical'
  | 'unbranded_client';

export class BenchTargetError extends Error {
  constructor(readonly reason: TargetRefusal) {
    super(
      reason === 'ci'
        ? 'rag-bench never runs against a database in CI.'
        : reason === 'unbranded_client'
          ? 'rag-bench writes only through the client connectLocal issues.'
          : 'rag-bench runs against the local Supabase stack only (canonical loopback origin required).'
    );
    this.name = 'BenchTargetError';
  }
}

export function isCi(env: Record<string, string | undefined> = process.env): boolean {
  const ci = env.CI;
  return ci !== undefined && ci !== '' && ci !== '0' && ci !== 'false';
}

/**
 * The canonical origin of a local stack URL: http(s) and a loopback host, with no userinfo, query
 * or fragment (a path is dropped: the client gets the origin only). Throws otherwise. No network.
 */
export function canonicalLocalOrigin(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BenchTargetError('invalid_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BenchTargetError('invalid_url');
  }
  // The raw string too: `new URL` drops an empty `?` or `#`, and `@` marks userinfo.
  if (
    /[?#@\\]/.test(url) ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new BenchTargetError('not_canonical');
  }
  if (!LOOPBACK.has(parsed.hostname)) throw new BenchTargetError('not_loopback');
  return parsed.origin;
}

/** Throws unless `url` is a canonical loopback origin and the process is not in CI. No network. */
export function assertLocalTarget(
  url: string,
  env: Record<string, string | undefined> = process.env
): void {
  if (isCi(env)) throw new BenchTargetError('ci');
  canonicalLocalOrigin(url);
}

/** `ragbench-<lockHash8>-<key>`: a seed at another lock hash is replaced, never mixed. */
export function driveFileIdFor(lockHash: string, key: string): string {
  return `${DRIVE_PREFIX}${lockHash.slice(0, 8)}-${key}`;
}

/** An exact bench marker: `ragbench-`, 8 hex digits, `-`, then a corpus key. */
export const BENCH_MARKER = /^ragbench-[0-9a-f]{8}-[a-z0-9][a-z0-9:-]{0,119}$/;

export function isBenchMarker(value: unknown): value is string {
  return typeof value === 'string' && BENCH_MARKER.test(value);
}

/** True when `marker` is a valid bench marker for this lock hash. */
export function isCurrentMarker(value: unknown, lockHash: string): value is string {
  return isBenchMarker(value) && value.startsWith(driveFileIdFor(lockHash, ''));
}

/**
 * A bench document's marker: `metadata.ragbench` holding the FULL marker
 * (`ragbench-<hash8>-<key>`). Anything else (including the retired short form) is not a bench
 * document (null): never deleted by the bench, and counted as foreign.
 */
export function documentMarker(
  metadata: Record<string, unknown> | null | undefined
): string | null {
  const raw = metadata?.ragbench;
  return isBenchMarker(raw) ? raw : null;
}

declare const LOCAL_WRITE: unique symbol;
/** The only client seed and reset accept: issued by `connectLocal` (or `brandLocalClient`). */
export type LocalWriteClient = SupabaseClient & { readonly [LOCAL_WRITE]: true };
const issued = new WeakSet<object>();

/** Refuses any client `connectLocal` did not issue (a type cast cannot forge the brand). */
export function assertLocalWriteClient(client: unknown): asserts client is LocalWriteClient {
  if (typeof client !== 'object' || client === null || !issued.has(client)) {
    throw new BenchTargetError('unbranded_client');
  }
}

/** A fetch that never follows a redirect (a redirect is an error). */
export function noRedirectFetch(base: typeof fetch = fetch): typeof fetch {
  return (input, init) => base(input, { ...init, redirect: 'error' });
}

/**
 * Creates the branded write client for a canonical loopback origin, redirects refused. Exported
 * for tests (with a fake `fetch`); the bench reaches it only through `connectLocal`.
 */
export function brandLocalClient(
  url: string,
  serviceRoleKey: string,
  baseFetch: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env
): LocalWriteClient {
  assertLocalTarget(url, env);
  const client = createClient(canonicalLocalOrigin(url), serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: noRedirectFetch(baseFetch) },
  });
  issued.add(client);
  return client as LocalWriteClient;
}

export interface BenchUser {
  client: SupabaseClient;
  userId: string;
}

export interface BenchDb {
  admin: LocalWriteClient;
  signIn(role: 'admin' | 'employee'): Promise<BenchUser>;
}

/**
 * A sample-account client on the same transport as the write client: the canonical loopback
 * origin, redirects refused. Exported for tests (with a fake `fetch`).
 */
export function localUserClient(
  url: string,
  anonKey: string,
  baseFetch: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env
): SupabaseClient {
  assertLocalTarget(url, env);
  return createClient(canonicalLocalOrigin(url), anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: noRedirectFetch(baseFetch) },
  });
}

/** Connects to the local stack. The env loader and the account list load only after the guard. */
export async function connectLocal(root: string = process.cwd()): Promise<BenchDb> {
  if (isCi()) throw new BenchTargetError('ci');
  const { loadLocalSupabaseEnv } = await import('../../../scripts/e2e/local-supabase-env.mjs');
  const env = loadLocalSupabaseEnv(root) as {
    url: string;
    anonKey: string;
    serviceRoleKey: string;
  };
  const admin = brandLocalClient(env.url, env.serviceRoleKey);
  // The env loader above already refused a non-local URL; the guarded client re-checks it.
  assertLocalTarget(env.url);
  const rls = await import('../../rls/local-supabase');
  return {
    admin,
    /**
     * Signs in through the RLS helper exactly as the RLS tests do (its password source, no literal
     * here), then moves the session onto the bench's guarded client (canonical origin,
     * redirect: 'error'), so every read after sign-in uses the guarded transport.
     *
     * ACCEPTED FOLLOW-UP: the single sign-in request itself goes through the helper's default
     * transport (redirects followed), to the same loopback origin validated above.
     *
     * Tokens are never logged; any failure (including the provider's own message) is the fixed
     * label `sign_in_failed`.
     */
    signIn: async (role) => {
      try {
        const signed = await rls.signInAs(role);
        const { data } = await signed.client.auth.getSession();
        const session = data.session;
        if (!session) throw new Error('no session');
        const client = localUserClient(env.url, env.anonKey);
        const { data: set, error } = await client.auth.setSession({
          access_token: session.access_token,
          refresh_token: session.refresh_token,
        });
        if (error || !set.user || set.user.id !== signed.userId) throw new Error('no user');
        return { client, userId: signed.userId };
      } catch {
        throw new BenchStageError('sign_in_failed');
      }
    },
  };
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
  const prefix = driveFileIdFor(lockHash, '');
  for (const doc of await benchDocumentRows(admin)) {
    const marker = documentMarker(doc.metadata);
    if (marker?.startsWith(prefix)) {
      manifest.documents[marker.slice(prefix.length)] = { id: doc.id.toLowerCase() };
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

/**
 * Deletes note rows by id, each only while its `drive_file_id` is still one of the validated exact
 * markers (re-checked by the delete's own filter). Rows without a valid marker are never passed in.
 * Chunks and index state go with the parent (ON DELETE CASCADE).
 */
/** Rows per delete request (ids plus exact markers in the URL; ~2 KB). */
export const DELETE_BATCH = 25;

async function deleteNotes(
  admin: LocalWriteClient,
  rows: ReadonlyArray<Pick<NoteRow, 'id' | 'drive_file_id'>>
): Promise<number> {
  const valid = rows.filter((row) => isBenchMarker(row.drive_file_id));
  // Small batches: each delete URL carries the ids AND the exact markers (100 of each exceeded
  // the gateway's URL limit: HTTP 414).
  for (let i = 0; i < valid.length; i += DELETE_BATCH) {
    const slice = valid.slice(i, i + DELETE_BATCH);
    const { error } = await admin
      .from('bsb_okf_sources')
      .delete()
      .in(
        'id',
        slice.map((row) => row.id)
      )
      .in(
        'drive_file_id',
        slice.map((row) => row.drive_file_id)
      );
    if (error) throw new Error('local database delete failed');
  }
  return valid.length;
}

/**
 * Deletes document rows one by one, each only while `metadata.ragbench` still holds the exact value
 * that validated as a bench marker. Embeddings go with the parent (ON DELETE CASCADE).
 */
async function deleteDocuments(
  admin: LocalWriteClient,
  docs: ReadonlyArray<{ id: string; metadata: Record<string, unknown> | null }>
): Promise<number> {
  let deleted = 0;
  for (const doc of docs) {
    const raw = doc.metadata?.ragbench;
    if (documentMarker(doc.metadata) === null || typeof raw !== 'string') continue;
    const { error } = await admin
      .from('knowledge_sources')
      .delete()
      .eq('id', doc.id)
      .eq('metadata->>ragbench', raw);
    if (error) throw new Error('local database delete failed');
    deleted += 1;
  }
  return deleted;
}

/** Deletes every bench row (any lock hash) with a valid exact marker, and only those. */
export async function reset(admin: LocalWriteClient): Promise<ResetResult> {
  assertLocalWriteClient(admin);
  const notes = await deleteNotes(admin, await benchNoteRows(admin));
  const documents = await deleteDocuments(admin, await benchDocumentRows(admin));
  return { notes, documents };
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
  admin: LocalWriteClient,
  corpus: Corpus,
  lockHash: string,
  embed: EmbedBatchFn,
  progress?: (done: number, total: number) => void
): Promise<SeedResult> {
  assertLocalWriteClient(admin);
  const existing = await benchNoteRows(admin);
  const stale = existing.filter((row) => !isCurrentMarker(row.drive_file_id, lockHash));
  const removedStale = await deleteNotes(admin, stale);
  const current = new Map(
    existing
      .filter((row) => isCurrentMarker(row.drive_file_id, lockHash))
      .map((row) => [row.drive_file_id, row])
  );
  const missing = corpus.notes.filter((note) => !current.has(driveFileIdFor(lockHash, note.key)));
  for (let i = 0; i < missing.length; i += 25) {
    const { error } = await admin
      .from('bsb_okf_sources')
      .insert(missing.slice(i, i + 25).map((note) => noteRow(lockHash, note)));
    if (error) throw new Error('local database insert failed');
  }

  const rows = (await benchNoteRows(admin)).filter((row) =>
    isCurrentMarker(row.drive_file_id, lockHash)
  );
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
  const prefix = driveFileIdFor(lockHash, '');
  const docs = await benchDocumentRows(admin);
  await deleteDocuments(
    admin,
    docs.filter((doc) => !documentMarker(doc.metadata)?.startsWith(prefix))
  );
  const present = new Set(
    docs
      .map((doc) => documentMarker(doc.metadata))
      .filter((marker): marker is string => marker?.startsWith(prefix) === true)
      .map((marker) => marker.slice(prefix.length))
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
        metadata: { ragbench: driveFileIdFor(lockHash, doc.key), key: doc.key },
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
    let embeddings: Array<Array<number>>;
    try {
      ({ embeddings } = await embed(
        chunks.map((chunk) => chunk.content),
        {}
      ));
    } catch {
      throw new BenchStageError('seed_embedding_failed');
    }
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
    removedStale,
    outcomes,
    documentsInserted,
  };
}

/**
 * Foreign data guard: approved meeting notes in ANY index state (and revoked ones too: a superset)
 * that are not the current bench seed's (another worktree's fixtures, or anything without a valid
 * current marker). Any of them could be rendered by a read the bench makes, so text capture and a
 * baseline are refused unless this is 0.
 */
export async function foreignEligibleNotes(
  admin: SupabaseClient,
  lockHash: string
): Promise<number> {
  const rows = await pagedSelect<NoteRow>((from, to) =>
    admin
      .from('bsb_okf_sources')
      .select('id,drive_file_id,source_modified_at,content_revision')
      .eq('decision', 'approved')
      .order('id')
      .range(from, to)
  );
  return rows.filter((row) => !isCurrentMarker(row.drive_file_id, lockHash)).length;
}

/**
 * Foreign knowledge documents: active, in ANY processing state, with or without embeddings, and no
 * valid current bench marker (a text-producing read can render a document before it is indexed).
 * Counted with the service-role client, so the count is a superset of what any role can read.
 */
export async function foreignEligibleDocuments(
  admin: SupabaseClient,
  lockHash: string
): Promise<number> {
  const rows = await pagedSelect<{ id: string; metadata: Record<string, unknown> | null }>(
    (from, to) =>
      admin
        .from('knowledge_sources')
        .select('id,metadata')
        .eq('is_active', true)
        .order('id')
        .range(from, to)
  );
  return rows.filter((row) => !isCurrentMarker(documentMarker(row.metadata), lockHash)).length;
}

export interface ForeignSources {
  notes: number;
  documents: number;
}

/** A run refused because retrievable sources outside the bench seed exist (counts only). */
export class ForeignSourcesRefused extends Error {
  constructor(readonly count: number) {
    super(`run refused: ${count} retrievable sources are not the bench's (foreign_sources).`);
    this.name = 'ForeignSourcesRefused';
  }
}

/** Preflight: ANY foreign source aborts the run, in every question-running mode. */
export function assertNoForeignSources(found: ForeignSources): void {
  const count = found.notes + found.documents;
  if (count !== 0) throw new ForeignSourcesRefused(count);
}

/**
 * Every eligible retrievable source outside the current bench seed, by kind (counts only). The
 * scope matches retrieval exactly: supabase/migrations/20261212000005_unified_rag_search_use_vector_index.sql
 * filters `ks.is_active = true` and `s.decision = 'approved'` (no index-state condition).
 */
export async function foreignEligibleSources(
  admin: SupabaseClient,
  lockHash: string
): Promise<ForeignSources> {
  return {
    notes: await foreignEligibleNotes(admin, lockHash),
    documents: await foreignEligibleDocuments(admin, lockHash),
  };
}
