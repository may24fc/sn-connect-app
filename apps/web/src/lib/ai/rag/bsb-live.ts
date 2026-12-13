import 'server-only';
import { readDocVersion } from '@/lib/bsb/drive';
import { type OkfV02, isOkfV02, isPublishable, isSameInstant } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

/**
 * Use-time gate for meeting notes. Retrieval already filters on `bsb_source_is_eligible()`, but
 * the TypeScript gate stays the authority for any text read (PR3 row): a note's text reaches a
 * prompt only after
 *   1. the row is re-read (tenant, approved, not revoked),
 *   2. `isPublishable` passes (owner, classification, processor, ACL check, retention, expiry and
 *      OKF validity, which SQL doesn't check),
 *   3. the live Google Doc still has the version the note was approved at, and
 *   4. last, ONE statement (`bsb_source_snapshot_is_eligible`) confirms the DB rule holds now for
 *      exactly the revision and version read in step 1 (B2, round 2: the DB verdict and the
 *      text always belong to the same snapshot; a note withdrawn, re-approved or re-indexed
 *      while Drive was being read is dropped).
 * Checks run in parallel with a 2.5 s Drive timeout, at most 6 notes per turn. Every failure,
 * timeout or error drops that note (fail closed). `recheckBsbSnapshot` repeats steps 3 and 4 for
 * an approved snapshot at every later handoff: after the quota check (DB only), and before each
 * map batch and before the reduce of a long summary (Drive and DB).
 */

export const BSB_LIVE_TIMEOUT_MS = 2_500;
export const BSB_LIVE_MAX_NOTES = 6;
export const BSB_TENANT_KEY = 'sn-group';

/** The checks the retrieval query applies, plus `isPublishable`. Used by the parity test. */
export function isBsbRowUsable(row: Record<string, unknown>, now: Date = new Date()): boolean {
  return (
    row.tenant_key === BSB_TENANT_KEY &&
    row.decision === 'approved' &&
    (row.revoked_at === null || row.revoked_at === undefined) &&
    isPublishable(row, now)
  );
}

export interface LiveNote {
  sourceId: string;
  title: string;
  /** `source_modified_at`, the approved version. */
  version: string;
  revision: number;
  /** The Google Doc behind the note (for Drive rechecks at later handoffs). */
  driveFileId: string;
  okf: OkfV02;
}

/** What a chunk claims about its note; a chunk from an older version is stale. */
export interface NoteExpectation {
  sourceId: string;
  version?: string;
  revision?: number | null;
}

export type ReadDocVersion = (
  fileId: string,
  options: { timeoutMs: number; signal: AbortSignal }
) => Promise<string>;

export interface BsbLiveDeps {
  admin: SupabaseClient;
  readVersion?: ReadDocVersion;
  timeoutMs?: number;
  now?: () => Date;
  /** The turn's signal (B3): cancels the Drive reads; an aborted gate checks nothing more. */
  signal?: AbortSignal | undefined;
}

/** Thrown when the turn is cancelled, so callers stop instead of treating it as a drop. */
export class GateAborted extends Error {
  constructor() {
    super('aborted');
    this.name = 'GateAborted';
  }
}

export type GateFailure =
  | 'missing'
  | 'not_publishable'
  | 'db_ineligible'
  | 'stale_chunk'
  | 'drive_changed'
  | 'drive_unavailable'
  | 'over_limit';

export interface GateResult {
  live: Map<string, LiveNote>;
  /** Reasons by source id: enum labels only, safe for spans. */
  dropped: Map<string, GateFailure>;
}

type GateDeps = Required<Pick<BsbLiveDeps, 'admin' | 'readVersion' | 'timeoutMs' | 'now'>> &
  Pick<BsbLiveDeps, 'signal'>;

/** The Drive read, cancelled by its timeout or the turn's signal, whichever comes first. */
async function readLiveVersion(deps: GateDeps, fileId: string): Promise<string> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (deps.signal?.aborted) controller.abort();
  else deps.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs + 100);
  try {
    const aborted = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) reject(new Error('aborted'));
      controller.signal.addEventListener('abort', () => reject(new Error('aborted')), {
        once: true,
      });
    });
    return await Promise.race([
      deps.readVersion(fileId, { timeoutMs: deps.timeoutMs, signal: controller.signal }),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener('abort', onAbort);
  }
}

/** Steps 1 and 2: the row and `isPublishable`. Returns the row or why it failed. */
async function readUsableRow(
  deps: Pick<GateDeps, 'admin' | 'now' | 'signal'>,
  sourceId: string
): Promise<Record<string, unknown> | GateFailure> {
  let query = deps.admin
    .from('bsb_okf_sources')
    .select('*')
    .eq('id', sourceId)
    .eq('tenant_key', BSB_TENANT_KEY)
    .eq('decision', 'approved')
    .is('revoked_at', null);
  if (deps.signal) query = query.abortSignal(deps.signal);
  const { data: row, error } = await query.maybeSingle();
  if (deps.signal?.aborted) throw new GateAborted();
  if (error || !row) return 'missing';
  const record = row as Record<string, unknown>;
  if (!(isBsbRowUsable(record, deps.now()) && isOkfV02(record.okf))) return 'not_publishable';
  const revision = Number(record.content_revision);
  if (!Number.isSafeInteger(revision) || revision < 1) return 'not_publishable';
  if (typeof record.drive_file_id !== 'string' || !record.drive_file_id) return 'drive_unavailable';
  return record;
}

/**
 * Step 4: one statement binds the DB verdict to the exact snapshot (B2, round 2). False for a
 * different revision or version, a revoked, expired or unapproved note, and on any error.
 */
async function snapshotIsEligible(
  deps: Pick<GateDeps, 'admin' | 'signal'>,
  ref: Pick<LiveNote, 'sourceId' | 'version' | 'revision'>
): Promise<boolean> {
  if (deps.signal?.aborted) throw new GateAborted();
  const call = deps.admin.rpc('bsb_source_snapshot_is_eligible', {
    p_source_id: ref.sourceId,
    p_revision: ref.revision,
    p_version: ref.version,
  });
  const { data, error } = await (deps.signal ? call.abortSignal(deps.signal) : call);
  if (deps.signal?.aborted) throw new GateAborted();
  return !error && data === true;
}

/** Step 3: the live Google Doc still has the approved version. */
async function driveIsFresh(
  deps: GateDeps,
  note: Pick<LiveNote, 'version' | 'driveFileId'>
): Promise<GateFailure | null> {
  if (deps.signal?.aborted) throw new GateAborted();
  let liveVersion: string;
  try {
    liveVersion = await readLiveVersion(deps, note.driveFileId);
  } catch {
    if (deps.signal?.aborted) throw new GateAborted();
    return 'drive_unavailable';
  }
  return isSameInstant(liveVersion, note.version) ? null : 'drive_changed';
}

function toLiveNote(sourceId: string, record: Record<string, unknown>): LiveNote {
  return {
    sourceId,
    title: typeof record.title === 'string' ? record.title : 'Meeting note',
    version: String(record.source_modified_at),
    revision: Number(record.content_revision),
    driveFileId: String(record.drive_file_id),
    okf: record.okf as OkfV02,
  };
}

async function checkOne(
  deps: GateDeps,
  expected: NoteExpectation
): Promise<LiveNote | GateFailure> {
  const row = await readUsableRow(deps, expected.sourceId);
  if (typeof row === 'string') return row;
  const snapshot = toLiveNote(expected.sourceId, row);
  if (
    (expected.version !== undefined && !isSameInstant(expected.version, snapshot.version)) ||
    (expected.revision !== undefined &&
      expected.revision !== null &&
      expected.revision !== snapshot.revision)
  ) {
    return 'stale_chunk';
  }
  const drive = await driveIsFresh(deps, snapshot);
  if (drive) return drive;
  // Last, after Drive has answered: the DB rule, for exactly this snapshot, in one statement.
  return (await snapshotIsEligible(deps, snapshot)) ? snapshot : 'db_ineligible';
}

/**
 * Gates up to `BSB_LIVE_MAX_NOTES` notes in the given order (best first); the rest are dropped
 * as `over_limit`. Duplicate source ids are checked once (the first expectation wins).
 */
export async function gateBsbNotes(
  deps: BsbLiveDeps,
  notes: ReadonlyArray<NoteExpectation>
): Promise<GateResult> {
  const resolved = {
    admin: deps.admin,
    readVersion: deps.readVersion ?? readDocVersion,
    timeoutMs: deps.timeoutMs ?? BSB_LIVE_TIMEOUT_MS,
    now: deps.now ?? (() => new Date()),
    signal: deps.signal,
  };
  if (deps.signal?.aborted) throw new GateAborted();
  const unique = new Map<string, NoteExpectation>();
  for (const note of notes) if (!unique.has(note.sourceId)) unique.set(note.sourceId, note);

  const live = new Map<string, LiveNote>();
  const dropped = new Map<string, GateFailure>();
  const ordered = [...unique.values()];
  const checked = ordered.slice(0, BSB_LIVE_MAX_NOTES);
  for (const note of ordered.slice(BSB_LIVE_MAX_NOTES)) dropped.set(note.sourceId, 'over_limit');

  const results = await Promise.all(
    checked.map((note) => checkOne(resolved, note).catch((): GateFailure => 'missing'))
  );
  // A cancelled turn stops here rather than reporting every note as dropped.
  if (deps.signal?.aborted) throw new GateAborted();
  results.forEach((result, index) => {
    const id = checked[index]?.sourceId;
    if (!id) return;
    if (typeof result === 'string') dropped.set(id, result);
    else live.set(id, result);
  });
  return { live, dropped };
}

export type SnapshotRef = Pick<LiveNote, 'sourceId' | 'version' | 'revision'> & {
  /** Present to recheck Drive as well (delayed handoffs); absent for a DB-only recheck. */
  driveFileId?: string;
};

/**
 * B2 (later handoffs): re-checks snapshots the gate already approved. With a `driveFileId`, the
 * Google Doc's version is read again first (one bounded read per note, the gate's timeout);
 * then one statement confirms the DB rule for the exact revision and version. Used after the
 * quota check (DB only) and before each map batch and the reduce of a long summary (Drive and
 * DB). Throws `GateAborted` when the turn is cancelled.
 */
export async function recheckBsbSnapshot(
  deps: BsbLiveDeps,
  notes: ReadonlyArray<SnapshotRef>
): Promise<{ eligible: Set<string>; dropped: Map<string, GateFailure> }> {
  const resolved: GateDeps = {
    admin: deps.admin,
    readVersion: deps.readVersion ?? readDocVersion,
    timeoutMs: deps.timeoutMs ?? BSB_LIVE_TIMEOUT_MS,
    now: deps.now ?? (() => new Date()),
    signal: deps.signal,
  };
  if (deps.signal?.aborted) throw new GateAborted();
  const eligible = new Set<string>();
  const dropped = new Map<string, GateFailure>();
  const results = await Promise.all(
    notes.map(async (note): Promise<GateFailure | null> => {
      try {
        if (note.driveFileId) {
          const drive = await driveIsFresh(resolved, { ...note, driveFileId: note.driveFileId });
          if (drive) return drive;
        }
        return (await snapshotIsEligible(resolved, note)) ? null : 'db_ineligible';
      } catch (error) {
        if (error instanceof GateAborted) throw error;
        return 'missing';
      }
    })
  );
  if (deps.signal?.aborted) throw new GateAborted();
  results.forEach((failure, index) => {
    const id = notes[index]?.sourceId;
    if (!id) return;
    if (failure) dropped.set(id, failure);
    else eligible.add(id);
  });
  return { eligible, dropped };
}

/** The most notes one set check accepts (the RPC's own limit; PR1's per-turn ref cap). */
export const SNAPSHOT_SET_MAX = 50;

export interface SnapshotSetResult {
  /** Every note passed Drive and the one DB statement. */
  ok: boolean;
  /** Notes whose Google Doc changed or could not be read. */
  dropped: Map<string, GateFailure>;
  /** Drive passed, but the set statement said no (or failed): one or more notes no longer qualify. */
  dbIneligible: boolean;
}

/**
 * B2 (re-check): the final gate's check for every note in one model request. All Google Doc
 * reads finish first (in parallel, each bounded); then ONE statement checks every exact snapshot
 * together, as the last step. Checking notes one statement each let note A pass and then be
 * revoked while note B still waited on Drive. Every note needs a `driveFileId`; an empty set, a
 * note without one, or more than SNAPSHOT_SET_MAX notes fails closed. Throws `GateAborted` when
 * the turn is cancelled.
 */
export async function recheckBsbSnapshotSet(
  deps: BsbLiveDeps,
  notes: ReadonlyArray<SnapshotRef>
): Promise<SnapshotSetResult> {
  const resolved: GateDeps = {
    admin: deps.admin,
    readVersion: deps.readVersion ?? readDocVersion,
    timeoutMs: deps.timeoutMs ?? BSB_LIVE_TIMEOUT_MS,
    now: deps.now ?? (() => new Date()),
    signal: deps.signal,
  };
  if (deps.signal?.aborted) throw new GateAborted();
  const dropped = new Map<string, GateFailure>();
  const fail = { ok: false, dropped, dbIneligible: false };
  if (notes.length === 0 || notes.length > SNAPSHOT_SET_MAX) return fail;
  const failures = await Promise.all(
    notes.map(async (note): Promise<GateFailure | null> => {
      if (!note.driveFileId) return 'drive_unavailable';
      return driveIsFresh(resolved, { ...note, driveFileId: note.driveFileId });
    })
  );
  if (deps.signal?.aborted) throw new GateAborted();
  failures.forEach((failure, index) => {
    const id = notes[index]?.sourceId;
    if (id && failure) dropped.set(id, failure);
  });
  if (dropped.size > 0) return fail;
  // Last, after every Drive read has answered: one statement for every snapshot.
  const call = deps.admin.rpc('bsb_sources_snapshot_eligible', {
    p_snapshots: notes.map((note) => ({
      id: note.sourceId,
      revision: note.revision,
      version: note.version,
    })),
  });
  const { data, error } = await (deps.signal ? call.abortSignal(deps.signal) : call);
  if (deps.signal?.aborted) throw new GateAborted();
  const ok = !error && data === true;
  return { ok, dropped, dbIneligible: !ok };
}

/** One exact note snapshot, as a set key: lowercased id, revision, and the version as an instant. */
export function snapshotKey(ref: Pick<SnapshotRef, 'sourceId' | 'version' | 'revision'>): string {
  return `${ref.sourceId.toLowerCase()}|${ref.revision}|${Date.parse(ref.version)}`;
}

export interface CallerSnapshotsResult {
  /** `snapshotKey`s that passed Drive and the one statement (caller and snapshot together). */
  eligible: Set<string>;
  /** Notes whose Google Doc changed or could not be read (by source id). */
  dropped: Map<string, GateFailure>;
  /** No caller, or the statement failed or answered something unexpected: nothing passed. */
  failed: boolean;
}

const callerSnapshotRow = z.object({
  source_id: z.string(),
  source_revision: z.coerce.number(),
  source_version: z.string(),
  eligible: z.boolean(),
});

/**
 * Multi-turn PR4 round 1, B1: the final check over every note snapshot a planner request is
 * about to contain (offered titles and replayed answers), with the caller's own eligibility.
 * Every Google Doc read finishes first (in parallel, each bounded); then ONE statement
 * (`bsb_caller_snapshots_eligible`) judges the caller (admin role, active, confirmed email: the
 * persist predicate) and each exact snapshot together, as the last step, so no verdict is older
 * than another. Per snapshot: the caller can keep the items that still pass. A note without a
 * Google Doc id, no caller, or a failed statement fails closed. Throws `GateAborted` when the turn
 * is cancelled. Callers send the planner request with no await after this resolves.
 */
export async function recheckCallerSnapshots(
  deps: BsbLiveDeps,
  callerId: string | null | undefined,
  notes: ReadonlyArray<SnapshotRef>
): Promise<CallerSnapshotsResult> {
  const resolved: GateDeps = {
    admin: deps.admin,
    readVersion: deps.readVersion ?? readDocVersion,
    timeoutMs: deps.timeoutMs ?? BSB_LIVE_TIMEOUT_MS,
    now: deps.now ?? (() => new Date()),
    signal: deps.signal,
  };
  if (deps.signal?.aborted) throw new GateAborted();
  const eligible = new Set<string>();
  const dropped = new Map<string, GateFailure>();
  if (!callerId || notes.length === 0 || notes.length > SNAPSHOT_SET_MAX) {
    return { eligible, dropped, failed: notes.length > 0 };
  }
  const failures = await Promise.all(
    notes.map(async (note): Promise<GateFailure | null> => {
      if (!note.driveFileId) return 'drive_unavailable';
      return driveIsFresh(resolved, { ...note, driveFileId: note.driveFileId });
    })
  );
  if (deps.signal?.aborted) throw new GateAborted();
  const fresh = notes.filter((note, index) => {
    const failure = failures[index];
    if (failure) dropped.set(note.sourceId, failure);
    return !failure;
  });
  if (fresh.length === 0) return { eligible, dropped, failed: false };
  // Last, after every Drive read has answered: one statement for the caller and every snapshot.
  const call = deps.admin.rpc('bsb_caller_snapshots_eligible', {
    p_user_id: callerId,
    p_snapshots: fresh.map((note) => ({
      id: note.sourceId,
      revision: note.revision,
      version: note.version,
    })),
  });
  const { data, error } = await (deps.signal ? call.abortSignal(deps.signal) : call);
  if (deps.signal?.aborted) throw new GateAborted();
  const rows = z.array(callerSnapshotRow).safeParse(data);
  if (error || !rows.success) return { eligible, dropped, failed: true };
  for (const row of rows.data) {
    if (!row.eligible) continue;
    eligible.add(
      snapshotKey({
        sourceId: row.source_id,
        revision: row.source_revision,
        version: row.source_version,
      })
    );
  }
  return { eligible, dropped, failed: false };
}
