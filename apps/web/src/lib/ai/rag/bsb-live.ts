import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readDocVersion } from '@/lib/bsb/drive';
import { isOkfV02, isPublishable, isSameInstant, type OkfV02 } from '@/lib/bsb/okf';

/**
 * Use-time gate for meeting notes. Retrieval already filters on `bsb_source_is_eligible()`, but
 * the TypeScript gate stays the authority for any text read (PR3 row): a note's text reaches a
 * prompt only after
 *   1. the row is re-read (tenant, approved, not revoked),
 *   2. `isPublishable` passes (owner, classification, processor, ACL check, retention, expiry and
 *      OKF validity, which SQL doesn't check),
 *   3. the DB rule agrees (`bsb_source_is_eligible`, judged at the wall clock), and
 *   4. the live Google Doc still has the version the note was approved at, and
 *   5. after Drive answers, steps 1 to 3 run again and must find the exact revision and version
 *      the Drive check approved (B2: a note withdrawn or re-approved while Drive was being read
 *      is dropped, so the DB and Drive checks can't approve different snapshots).
 * Checks run in parallel with a 2.5 s Drive timeout, at most 6 notes per turn. Every failure,
 * timeout or error drops that note (fail closed). `recheckBsbSnapshot` repeats steps 1 to 3 for
 * the exact snapshot at later model handoffs (map batches, the reduce).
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

/** Steps 1 to 3: the row, `isPublishable` and the DB rule. Returns the row or why it failed. */
async function readEligibleRow(
  deps: Pick<GateDeps, 'admin' | 'now'>,
  sourceId: string
): Promise<Record<string, unknown> | GateFailure> {
  const { data: row, error } = await deps.admin
    .from('bsb_okf_sources')
    .select('*')
    .eq('id', sourceId)
    .eq('tenant_key', BSB_TENANT_KEY)
    .eq('decision', 'approved')
    .is('revoked_at', null)
    .maybeSingle();
  if (error || !row) return 'missing';
  const record = row as Record<string, unknown>;
  if (!(isBsbRowUsable(record, deps.now()) && isOkfV02(record.okf))) return 'not_publishable';
  const revision = record.content_revision;
  if (typeof revision !== 'number' && typeof revision !== 'string') return 'not_publishable';

  const { data: eligible, error: rpcError } = await deps.admin.rpc('bsb_source_is_eligible', {
    p_source_id: sourceId,
  });
  if (rpcError || eligible !== true) return 'db_ineligible';
  return record;
}

function toLiveNote(sourceId: string, record: Record<string, unknown>): LiveNote {
  return {
    sourceId,
    title: typeof record.title === 'string' ? record.title : 'Meeting note',
    version: String(record.source_modified_at),
    revision: Number(record.content_revision),
    okf: record.okf as OkfV02,
  };
}

/** The row still describes exactly this snapshot (same revision and approved version). */
function sameSnapshot(
  record: Record<string, unknown>,
  note: Pick<LiveNote, 'version' | 'revision'>
) {
  return (
    Number(record.content_revision) === note.revision &&
    isSameInstant(note.version, record.source_modified_at)
  );
}

async function checkOne(
  deps: GateDeps,
  expected: NoteExpectation
): Promise<LiveNote | GateFailure> {
  const first = await readEligibleRow(deps, expected.sourceId);
  if (typeof first === 'string') return first;
  const snapshot = toLiveNote(expected.sourceId, first);
  if (
    (expected.version !== undefined && !isSameInstant(expected.version, snapshot.version)) ||
    (expected.revision !== undefined &&
      expected.revision !== null &&
      expected.revision !== snapshot.revision)
  ) {
    return 'stale_chunk';
  }

  const fileId = first.drive_file_id;
  if (typeof fileId !== 'string') return 'drive_unavailable';
  if (deps.signal?.aborted) throw new GateAborted();
  let liveVersion: string;
  try {
    liveVersion = await readLiveVersion(deps, fileId);
  } catch {
    if (deps.signal?.aborted) throw new GateAborted();
    return 'drive_unavailable';
  }
  if (!isSameInstant(liveVersion, snapshot.version)) return 'drive_changed';

  // B2: the DB verdict must still hold, for the same snapshot, once Drive has answered.
  const second = await readEligibleRow(deps, expected.sourceId);
  if (typeof second === 'string') return second;
  if (!sameSnapshot(second, snapshot)) return 'stale_chunk';
  return toLiveNote(expected.sourceId, second);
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

/**
 * B2 (delayed handoffs): re-runs the row, `isPublishable` and DB checks for snapshots the gate
 * already approved, and keeps a note only if it is still eligible at the exact same revision and
 * version. Drive isn't re-read (the version pin covers a Drive edit: re-approval moves it). Used
 * before each map batch and before the reduce of a long summary.
 */
export type SnapshotRef = Pick<LiveNote, 'sourceId' | 'version' | 'revision'>;

export async function recheckBsbSnapshot(
  deps: Pick<BsbLiveDeps, 'admin' | 'now'>,
  notes: ReadonlyArray<SnapshotRef>
): Promise<{ eligible: Set<string>; dropped: Map<string, GateFailure> }> {
  const resolved = { admin: deps.admin, now: deps.now ?? (() => new Date()) };
  const eligible = new Set<string>();
  const dropped = new Map<string, GateFailure>();
  await Promise.all(
    notes.map(async (note) => {
      const row = await readEligibleRow(resolved, note.sourceId).catch(
        (): GateFailure => 'missing'
      );
      if (typeof row === 'string') dropped.set(note.sourceId, row);
      else if (!sameSnapshot(row, note)) dropped.set(note.sourceId, 'stale_chunk');
      else eligible.add(note.sourceId);
    })
  );
  return { eligible, dropped };
}
