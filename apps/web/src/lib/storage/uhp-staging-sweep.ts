import { timingSafeEqual } from 'node:crypto';

/**
 * Server-only helpers for the daily sweep of abandoned UHP staged uploads
 * (`GET /api/cron/uhp-staging-sweep`). Only objects staged with
 * `scope: 'uhp'` (`<user id>/uhp/<uuid>-<name>`) and older than 24 hours are
 * deleted. Unscoped staged objects from other features are never touched.
 *
 * Storage and `now` are injected so paging and caps can be unit tested.
 */

export const UHP_STAGING_SCOPE = 'uhp';

export const UHP_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const DEFAULT_MAX_DELETIONS = 1000;
const DEFAULT_MAX_FOLDERS = 5000;
const DEFAULT_PAGE_SIZE = 100;

const UUID_SOURCE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUID_PATTERN = new RegExp(`^${UUID_SOURCE}$`);
const SWEEPABLE_PATH_PATTERN = new RegExp(
  `^${UUID_SOURCE}/${UHP_STAGING_SCOPE}/${UUID_SOURCE}-[A-Za-z0-9._-]+$`
);

/** True only for `<uuid>/uhp/<uuid>-<sanitized name>`: three segments, `uhp` second. */
export function isSweepableUhpStagedPath(path: string): boolean {
  return SWEEPABLE_PATH_PATTERN.test(path);
}

/** True only when `createdAt` parses and is strictly more than 24 hours before `now`. */
export function isOlderThanMaxAge(createdAt: string | null | undefined, now: Date): boolean {
  if (!createdAt) return false;
  const created = Date.parse(createdAt);
  const reference = now.getTime();
  if (Number.isNaN(created) || Number.isNaN(reference)) return false;
  return reference - created > UHP_STAGING_MAX_AGE_MS;
}

/** Constant-time check of `Authorization: Bearer <secret>`. A missing or empty secret always fails. */
export function isAuthorizedCronRequest(
  authorization: string | null,
  secret: string | undefined
): boolean {
  if (!(secret && authorization)) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(authorization);
  if (received.length !== expected.length) {
    // Still spend a comparison so a length mismatch isn't measurably faster.
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(received, expected);
}

export interface StagingListEntry {
  name: string;
  id: string | null;
  created_at?: string | null;
}

export interface StagingSweepStorage {
  list(
    prefix: string,
    options: { limit: number; offset: number }
  ): Promise<{ data: Array<StagingListEntry> | null; error: unknown }>;
  remove(paths: Array<string>): Promise<{ error: unknown }>;
}

export interface UhpStagingSweepResult {
  foldersScanned: number;
  candidates: number;
  deleted: number;
  failed: number;
  capped: boolean;
}

/**
 * Lists user folders at the bucket root, then each folder's `uhp/` prefix,
 * and removes sweepable objects in chunks of at most `pageSize`.
 *
 * Every listing is collected in full before anything is deleted, so removals
 * never shift the offsets of a listing that is still being paged.
 *
 * Bounded by counts (`maxDeletions`, `maxFolders`) and, when `deadline` (epoch
 * ms) is set, by time: the run stops before the next folder or remove chunk
 * once `clock() >= deadline`, and reports `capped: true`. Candidates not yet
 * removed are left for the next run. `clock` defaults to `Date.now`.
 */
export async function sweepUhpStagedUploads(
  storage: StagingSweepStorage,
  options: {
    now: Date;
    maxDeletions?: number;
    maxFolders?: number;
    pageSize?: number;
    deadline?: number;
    clock?: () => number;
  }
): Promise<UhpStagingSweepResult> {
  const { deadline } = options;
  const clock = options.clock ?? Date.now;
  const timeUp = () => deadline !== undefined && clock() >= deadline;
  const maxDeletions = options.maxDeletions ?? DEFAULT_MAX_DELETIONS;
  const maxFolders = options.maxFolders ?? DEFAULT_MAX_FOLDERS;
  const pageSize = Math.max(1, Math.floor(options.pageSize ?? DEFAULT_PAGE_SIZE));

  const result: UhpStagingSweepResult = {
    foldersScanned: 0,
    candidates: 0,
    deleted: 0,
    failed: 0,
    capped: false,
  };

  const folders = await listUserFolders(storage, maxFolders, pageSize);
  result.capped = folders.capped;

  for (const userId of folders.names) {
    if (result.candidates >= maxDeletions || timeUp()) {
      result.capped = true;
      break;
    }

    result.foldersScanned += 1;
    const budget = maxDeletions - result.candidates;
    const listed = await listSweepableInFolder(storage, userId, options.now, budget, pageSize);
    if (!listed) {
      result.failed += 1;
      continue;
    }

    result.candidates += listed.paths.length;
    const removed = await removeInChunks(storage, listed.paths, pageSize, timeUp);
    result.deleted += removed.deleted;
    result.failed += removed.failed;

    if (listed.capped || removed.stopped) {
      result.capped = true;
      break;
    }
  }

  return result;
}

/** Pages through `prefix` until a short page. Throws when a page can't be listed. */
async function listAll(
  storage: StagingSweepStorage,
  prefix: string,
  pageSize: number,
  visit: (entry: StagingListEntry) => 'continue' | 'stop'
): Promise<'done' | 'stopped'> {
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await storage.list(prefix, { limit: pageSize, offset });
    if (error || !data) throw new Error('Failed to list upload-staging objects');
    for (const entry of data) {
      if (visit(entry) === 'stop') return 'stopped';
    }
    if (data.length < pageSize) return 'done';
  }
}

async function listUserFolders(
  storage: StagingSweepStorage,
  maxFolders: number,
  pageSize: number
): Promise<{ names: Array<string>; capped: boolean }> {
  const names: Array<string> = [];
  const outcome = await listAll(storage, '', pageSize, (entry) => {
    if (entry.id !== null || !UUID_PATTERN.test(entry.name)) return 'continue';
    if (names.length >= maxFolders) return 'stop';
    names.push(entry.name);
    return 'continue';
  });
  return { names, capped: outcome === 'stopped' };
}

/** Returns null when the folder can't be listed; the caller counts it as one failure. */
async function listSweepableInFolder(
  storage: StagingSweepStorage,
  userId: string,
  now: Date,
  budget: number,
  pageSize: number
): Promise<{ paths: Array<string>; capped: boolean } | null> {
  const prefix = `${userId}/${UHP_STAGING_SCOPE}`;
  const paths: Array<string> = [];
  try {
    const outcome = await listAll(storage, prefix, pageSize, (entry) => {
      if (entry.id === null) return 'continue';
      const path = `${prefix}/${entry.name}`;
      if (!(isSweepableUhpStagedPath(path) && isOlderThanMaxAge(entry.created_at, now))) {
        return 'continue';
      }
      if (paths.length >= budget) return 'stop';
      paths.push(path);
      return 'continue';
    });
    return { paths, capped: outcome === 'stopped' };
  } catch {
    return null;
  }
}

async function removeInChunks(
  storage: StagingSweepStorage,
  paths: Array<string>,
  chunkSize: number,
  timeUp: () => boolean
): Promise<{ deleted: number; failed: number; stopped: boolean }> {
  let deleted = 0;
  let failed = 0;
  for (let start = 0; start < paths.length; start += chunkSize) {
    if (timeUp()) return { deleted, failed, stopped: true };
    const chunk = paths.slice(start, start + chunkSize);
    let ok = false;
    try {
      const { error } = await storage.remove(chunk);
      ok = !error;
    } catch {
      ok = false;
    }
    if (ok) deleted += chunk.length;
    else failed += chunk.length;
  }
  return { deleted, failed, stopped: false };
}
