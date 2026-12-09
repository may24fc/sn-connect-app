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

/**
 * Resume cursor for the sweep, kept in the service-role-only `upload-staging`
 * bucket (no RLS policies; signed upload URLs are only issued for `<uid>/...`).
 * Its root entry `_uhp-sweep` is not a UUID, so the sweep never touches it.
 */
export const UHP_SWEEP_CURSOR_PATH = '_uhp-sweep/cursor.json';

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
  /** Objects in remove chunks that timed out: they may or may not have been deleted. */
  indeterminate: number;
  capped: boolean;
  /** Root listing offset to resume from on the next run; 0 once the root wrapped. */
  nextOffset: number;
}

export interface UhpStagingSweepOptions {
  now: Date;
  maxDeletions?: number;
  maxFolders?: number;
  maxPerFolder?: number;
  /** Most `uhp/` list pages read per folder, so one user's fresh objects can't eat the time budget. */
  maxPagesPerFolder?: number;
  /** Time budget per folder (ms). When it runs out, the folder is deferred and the cursor moves on. */
  folderBudgetMs?: number;
  pageSize?: number;
  /** Root listing offset to resume from (the previous run's `nextOffset`). */
  startOffset?: number;
  /** Epoch ms. Every storage call is checked before it starts and raced against it. */
  deadline?: number;
  clock?: () => number;
}

const DEFAULT_MAX_PER_FOLDER = 200;
const DEFAULT_MAX_PAGES_PER_FOLDER = 20;
const DEFAULT_FOLDER_BUDGET_MS = 10_000;

type Timed<T> = { ok: true; value: T } | { ok: false };

/**
 * Races `work` against `ms`, clearing the timer either way. Rejections from
 * `work` propagate. A non-positive budget times out without waiting.
 */
export async function withTimeout<T>(work: PromiseLike<T>, ms: number): Promise<Timed<T>> {
  if (ms <= 0) return { ok: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Timed<T>>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false }), ms);
  });
  try {
    return await Promise.race([
      Promise.resolve(work).then((value): Timed<T> => ({ ok: true, value })),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function normalizeOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  const offset = Math.floor(value);
  return offset >= 0 && Number.isSafeInteger(offset) ? offset : 0;
}

interface SweepContext {
  storage: StagingSweepStorage;
  now: Date;
  pageSize: number;
  maxPagesPerFolder: number;
  clock: () => number;
  /** The run's deadline (epoch ms), if any. */
  globalDeadline: number | undefined;
  /** Deadline for calls in this scope: the global one, or min(global, folder) inside a folder. */
  limit: number | undefined;
}

function isTimeUp(ctx: SweepContext): boolean {
  return ctx.limit !== undefined && ctx.clock() >= ctx.limit;
}

/** True when a timeout in this scope means the whole run is out of time, not just the folder. */
function isGlobalExpiry(ctx: SweepContext): boolean {
  const global = ctx.globalDeadline;
  if (global === undefined) return false;
  return ctx.clock() >= global || ctx.limit === global;
}

/** Runs one storage call within this scope's remaining time (unbounded without a limit). */
function timed<T>(ctx: SweepContext, work: () => PromiseLike<T>): Promise<Timed<T>> {
  if (ctx.limit === undefined) {
    return Promise.resolve(work()).then((value) => ({ ok: true as const, value }));
  }
  return withTimeout(work(), ctx.limit - ctx.clock());
}

interface RootEntry {
  index: number;
  folder: string | null;
}

/**
 * Sweeps sweepable UHP objects (`<uuid>/uhp/<uuid>-<name>`, older than 24 h).
 *
 * 1. Lists the bucket root from `startOffset` (restarting once from 0 when the
 *    offset is past the end), collecting up to `maxFolders` UUID folders.
 * 2. Visits each folder in order: lists `<uid>/uhp`, keeps at most
 *    `min(maxPerFolder, remaining maxDeletions)` candidates from at most
 *    `maxPagesPerFolder` list pages (either cap still counts the folder as
 *    handled, so the cursor moves on), then removes them
 *    in chunks of at most `pageSize`. Listings are collected before anything
 *    is deleted, so removals never shift offsets mid-run.
 *
 * Any cap (deletions, folders, per-folder, deadline) sets `capped: true`.
 * `nextOffset` is the root offset just after the last fully handled entry, or
 * 0 when the root's end was reached and every entry was handled, so capped
 * runs keep moving forward instead of re-sweeping the same early folders.
 *
 * Every list page, folder and remove chunk is checked before it starts, and
 * every storage call is raced against the remaining time: the run's
 * `deadline` at the root, `min(deadline, folderBudgetMs)` inside a folder.
 * When only a folder's budget runs out, that folder is deferred (handled, so
 * the cursor moves on) and the run continues; only the run's deadline leaves
 * the cursor on the folder. A timed-out remove chunk may still complete
 * server-side, so it counts as `indeterminate`, not `failed`.
 */
export async function sweepUhpStagedUploads(
  storage: StagingSweepStorage,
  options: UhpStagingSweepOptions
): Promise<UhpStagingSweepResult> {
  const maxDeletions = options.maxDeletions ?? DEFAULT_MAX_DELETIONS;
  const maxFolders = options.maxFolders ?? DEFAULT_MAX_FOLDERS;
  const maxPerFolder = options.maxPerFolder ?? DEFAULT_MAX_PER_FOLDER;
  const pageSize = Math.max(1, Math.floor(options.pageSize ?? DEFAULT_PAGE_SIZE));
  const clock = options.clock ?? Date.now;
  const folderBudgetMs = Math.max(0, options.folderBudgetMs ?? DEFAULT_FOLDER_BUDGET_MS);

  const ctx: SweepContext = {
    storage,
    now: options.now,
    pageSize,
    maxPagesPerFolder: Math.max(
      1,
      Math.floor(options.maxPagesPerFolder ?? DEFAULT_MAX_PAGES_PER_FOLDER)
    ),
    clock,
    globalDeadline: options.deadline,
    limit: options.deadline,
  };

  const result: UhpStagingSweepResult = {
    foldersScanned: 0,
    candidates: 0,
    deleted: 0,
    failed: 0,
    indeterminate: 0,
    capped: false,
    nextOffset: 0,
  };

  const root = await collectRootEntries(ctx, normalizeOffset(options.startOffset), maxFolders);
  if (root.capped) result.capped = true;

  let cursor = root.startOffset;
  let handledAll = true;
  for (const entry of root.entries) {
    const outcome = await handleEntry(ctx, entry, result, {
      maxDeletions,
      maxPerFolder,
      folderBudgetMs,
    });
    if (outcome === 'stop') {
      handledAll = false;
      break;
    }
    cursor = entry.index + 1;
  }

  result.nextOffset = root.reachedEnd && handledAll ? 0 : cursor;
  return result;
}

/** Returns 'handled' when the entry is done (the cursor moves past it), 'stop' when it isn't. */
async function handleEntry(
  ctx: SweepContext,
  entry: RootEntry,
  result: UhpStagingSweepResult,
  limits: { maxDeletions: number; maxPerFolder: number; folderBudgetMs: number }
): Promise<'handled' | 'stop'> {
  if (entry.folder === null) return 'handled';

  const budget = limits.maxDeletions - result.candidates;
  if (budget <= 0 || isTimeUp(ctx)) {
    result.capped = true;
    return 'stop';
  }

  const folderDeadline = ctx.clock() + limits.folderBudgetMs;
  const folderCtx: SweepContext = {
    ...ctx,
    limit: ctx.limit === undefined ? folderDeadline : Math.min(ctx.limit, folderDeadline),
  };

  result.foldersScanned += 1;
  const listed = await listSweepableInFolder(
    folderCtx,
    entry.folder,
    Math.min(limits.maxPerFolder, budget)
  );
  if (listed === 'error') {
    result.failed += 1;
    return 'handled';
  }
  if (listed === 'timeout') {
    result.capped = true;
    return isGlobalExpiry(folderCtx) ? 'stop' : 'handled';
  }

  result.candidates += listed.paths.length;
  const removed = await removeInChunks(folderCtx, listed.paths);
  result.deleted += removed.deleted;
  result.failed += removed.failed;
  result.indeterminate += removed.indeterminate;
  if (listed.capped || removed.stopped) result.capped = true;
  return removed.stopped && isGlobalExpiry(folderCtx) ? 'stop' : 'handled';
}

type PageOutcome = 'end' | 'stopped' | 'timeout' | 'error';

/**
 * Pages `prefix` from `startOffset` until a short page, checking the deadline
 * before every page and racing each list call against it. `visit` returns
 * false to stop early. Throws only if the storage call itself throws.
 */
async function pageThrough(
  ctx: SweepContext,
  prefix: string,
  startOffset: number,
  visit: (data: Array<StagingListEntry>, offset: number) => boolean
): Promise<PageOutcome> {
  for (let offset = startOffset; ; offset += ctx.pageSize) {
    if (isTimeUp(ctx)) return 'timeout';
    const page = await timed(ctx, () => ctx.storage.list(prefix, { limit: ctx.pageSize, offset }));
    if (!page.ok) return 'timeout';
    const { data, error } = page.value;
    if (error || !data) return 'error';
    if (!visit(data, offset)) return 'stopped';
    if (data.length < ctx.pageSize) return 'end';
  }
}

interface RootCollection {
  entries: Array<RootEntry>;
  startOffset: number;
  reachedEnd: boolean;
  capped: boolean;
}

async function collectRootEntries(
  ctx: SweepContext,
  startOffset: number,
  maxFolders: number
): Promise<RootCollection> {
  const first = await collectRootFrom(ctx, startOffset, maxFolders);
  // A stale cursor past the end of the root: restart once from the beginning.
  if (first.pastEnd && startOffset > 0) {
    return (await collectRootFrom(ctx, 0, maxFolders)).collection;
  }
  return first.collection;
}

/** A user folder at the root: a prefix (no id) named with a UUID. */
function rootFolderName(item: StagingListEntry): string | null {
  return item.id === null && UUID_PATTERN.test(item.name) ? item.name : null;
}

async function collectRootFrom(
  ctx: SweepContext,
  startOffset: number,
  maxFolders: number
): Promise<{ collection: RootCollection; pastEnd: boolean }> {
  const entries: Array<RootEntry> = [];
  let folders = 0;
  let pastEnd = false;
  const outcome = await pageThrough(ctx, '', startOffset, (data, offset) => {
    if (offset === startOffset && data.length === 0) pastEnd = true;
    for (const [position, item] of data.entries()) {
      const folder = rootFolderName(item);
      if (folder !== null && folders >= maxFolders) return false;
      if (folder !== null) folders += 1;
      entries.push({ index: offset + position, folder });
    }
    return true;
  });
  if (outcome === 'error') throw new Error('Failed to list upload-staging root');
  return {
    collection: { entries, startOffset, reachedEnd: outcome === 'end', capped: outcome !== 'end' },
    pastEnd,
  };
}

async function listSweepableInFolder(
  ctx: SweepContext,
  userId: string,
  limit: number
): Promise<{ paths: Array<string>; capped: boolean } | 'timeout' | 'error'> {
  const prefix = `${userId}/${UHP_STAGING_SCOPE}`;
  const paths: Array<string> = [];
  const keep = (entry: StagingListEntry): boolean =>
    entry.id !== null &&
    isSweepableUhpStagedPath(`${prefix}/${entry.name}`) &&
    isOlderThanMaxAge(entry.created_at, ctx.now);

  let pages = 0;
  let outcome: PageOutcome;
  try {
    outcome = await pageThrough(ctx, prefix, 0, (data) => {
      pages += 1;
      for (const entry of data.filter(keep)) {
        if (paths.length >= limit) return false;
        paths.push(`${prefix}/${entry.name}`);
      }
      // A full page at the page cap means more remain: stop listing this folder.
      return !(pages >= ctx.maxPagesPerFolder && data.length >= ctx.pageSize);
    });
  } catch {
    return 'error';
  }
  if (outcome === 'timeout' || outcome === 'error') return outcome;
  return { paths, capped: outcome === 'stopped' };
}

async function removeInChunks(
  ctx: SweepContext,
  paths: Array<string>
): Promise<{ deleted: number; failed: number; indeterminate: number; stopped: boolean }> {
  const counts = { deleted: 0, failed: 0, indeterminate: 0 };
  for (let start = 0; start < paths.length; start += ctx.pageSize) {
    if (isTimeUp(ctx)) return { ...counts, stopped: true };
    const chunk = paths.slice(start, start + ctx.pageSize);
    let outcome: Timed<{ error: unknown }>;
    try {
      outcome = await timed(ctx, () => ctx.storage.remove(chunk));
    } catch {
      counts.failed += chunk.length;
      continue;
    }
    if (!outcome.ok) {
      counts.indeterminate += chunk.length;
      return { ...counts, stopped: true };
    }
    if (outcome.value.error) counts.failed += chunk.length;
    else counts.deleted += chunk.length;
  }
  return { ...counts, stopped: false };
}
