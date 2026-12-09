import { uhpClientSchema } from '@/lib/schemas/uhp.schema';
import type { uhpClientImportCheckSchema, uhpClientImportSchema } from '@/lib/schemas/uhp.schema';
import type { UHP_CLIENT_STATUS_VALUES, UHP_CLIENT_TYPE_VALUES, UhpClientContact } from '@/lib/uhp';
import type { UhpFillBlankField, UhpImportMatchStrength } from '@/lib/uhp-import';
import type { z } from 'zod';

/**
 * Pure browser-side logic for the screenshot import dialog: row actions, request bodies,
 * mapping commit results back onto the grid, and a small concurrency limiter.
 * No React, no fetch, so every rule here is unit tested.
 */

export const UHP_IMPORT_MAX_FILES = 20;
export const UHP_IMPORT_CONCURRENCY = 3;
/** Below this extraction confidence a field gets a visible "check this" hint. */
export const UHP_IMPORT_LOW_CONFIDENCE = 0.6;

export type UhpImportRowChoice = 'create' | 'skip' | 'update' | 'add_as_new';

export const UHP_IMPORT_CHOICE_LABELS: Record<UhpImportRowChoice, string> = {
  create: 'Create',
  skip: 'Skip',
  update: 'Update existing',
  add_as_new: 'Add as new',
};

/** The server's duplicate check for one row. `null` until the row has been checked. */
export type UhpImportMatchInfo = {
  strength: UhpImportMatchStrength | null;
  matches: Array<UhpClientContact>;
  batchDuplicateOf: string | null;
};

/** The options a row offers, default first (plan §12.3). */
export function uhpImportChoiceOptions(
  match: UhpImportMatchInfo | null
): Array<UhpImportRowChoice> {
  if (match?.batchDuplicateOf) return ['skip'];
  if (match?.strength === 'strong') return ['skip', 'update'];
  if (match?.strength === 'name') return ['skip', 'update', 'add_as_new'];
  return ['create', 'skip'];
}

export function defaultUhpImportChoice(match: UhpImportMatchInfo | null): UhpImportRowChoice {
  return uhpImportChoiceOptions(match)[0] as UhpImportRowChoice;
}

/**
 * After a (re-)check: an untouched row takes the new default; a row the user changed keeps
 * its choice while that choice is still offered.
 */
export function reconcileUhpImportChoice(
  current: UhpImportRowChoice,
  touched: boolean,
  match: UhpImportMatchInfo | null
): UhpImportRowChoice {
  if (touched && uhpImportChoiceOptions(match).includes(current)) return current;
  return defaultUhpImportChoice(match);
}

/** Keeps the chosen update target while it still matches, else the first (strongest) match. */
export function reconcileUhpImportTarget(
  current: string | null,
  match: UhpImportMatchInfo | null
): string | null {
  const matches = match?.matches ?? [];
  if (current && matches.some((client) => client.id === current)) return current;
  return matches[0]?.id ?? null;
}

// ---------------------------------------------------------------------------
// Extraction results
// ---------------------------------------------------------------------------

export type UhpImportField = 'name' | 'phone' | 'email';
export type UhpExtractionConfidence = Record<UhpImportField, number>;

function isScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * `extract-contact` returns per-field confidence alongside the contact. It is read
 * defensively: a missing or malformed value means "no hint", never a crash.
 */
export function readUhpExtractionConfidence(value: unknown): UhpExtractionConfidence | null {
  if (typeof value !== 'object' || value === null || !('confidence' in value)) return null;
  const confidence: unknown = value.confidence;
  if (typeof confidence !== 'object' || confidence === null) return null;
  const record = confidence as Record<string, unknown>;
  if (!(isScore(record.name) && isScore(record.phone) && isScore(record.email))) return null;
  return { name: record.name, phone: record.phone, email: record.email };
}

/** Fields that were extracted but scored below the threshold. Empty fields get no hint. */
export function lowConfidenceUhpFields(
  contact: { name: string | null; phone: string | null; email: string | null },
  confidence: UhpExtractionConfidence | null
): Array<UhpImportField> {
  if (!confidence) return [];
  return (['name', 'phone', 'email'] as const).filter(
    (field) => Boolean(contact[field]?.trim()) && confidence[field] < UHP_IMPORT_LOW_CONFIDENCE
  );
}

export function isEmptyUhpExtraction(contact: {
  name: string | null;
  phone: string | null;
  email: string | null;
}): boolean {
  return !(contact.name?.trim() || contact.phone?.trim() || contact.email?.trim());
}

// ---------------------------------------------------------------------------
// Row validation and request bodies
// ---------------------------------------------------------------------------

/** The editable part of a grid row that the request builders need. */
export type UhpImportDraftRow = {
  clientKey: string;
  name: string;
  phone: string;
  email: string;
  choice: UhpImportRowChoice;
  targetClientId: string | null;
};

export type UhpImportDefaults = {
  status: (typeof UHP_CLIENT_STATUS_VALUES)[number];
  clientType: (typeof UHP_CLIENT_TYPE_VALUES)[number] | null;
  leadOwner: string;
  sourceName: string;
  logInitialOutreach: boolean;
};

export type UhpImportCheckBody = z.input<typeof uhpClientImportCheckSchema>;
export type UhpImportCommitBody = z.input<typeof uhpClientImportSchema>;
type CommitRow = UhpImportCommitBody['rows'][number];

function blankToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

// The commit route validates rows with these exact shapes; reusing them keeps a row the
// grid accepts from failing the whole request with a 400.
function validName(value: string): string | null {
  const parsed = uhpClientSchema.shape.name.safeParse(value);
  return parsed.success ? parsed.data : null;
}
function validEmail(value: string): boolean {
  const email = blankToNull(value);
  return email === null || uhpClientSchema.shape.email.safeParse(email).success;
}
function validPhone(value: string): boolean {
  const phone = blankToNull(value);
  return phone === null || uhpClientSchema.shape.phone.safeParse(phone).success;
}

/** Why a row can't be saved as chosen, in plain words, or null when it can. Skip rows always can. */
export function uhpImportRowProblem(row: UhpImportDraftRow): string | null {
  if (row.choice === 'skip') return null;
  if (!row.name.trim()) return 'Add a name';
  if (!validName(row.name)) return 'Name is too long';
  if (!validEmail(row.email)) return 'Check the email address';
  if (!validPhone(row.phone)) return 'Phone number is too long';
  if (row.choice === 'update' && !row.targetClientId) return 'Choose the client to update';
  return null;
}

/**
 * The check route needs a name on every row and accepts loose OCR text. Rows without a
 * usable name are left out (and shown as "needs a name" in the grid); null when none remain.
 */
export function buildUhpImportCheckBody(
  rows: ReadonlyArray<UhpImportDraftRow>
): UhpImportCheckBody | null {
  const checkable = rows.flatMap((row) => {
    const name = row.name.trim();
    const email = blankToNull(row.email);
    const phone = blankToNull(row.phone);
    if (!name || name.length > 300) return [];
    if ((email?.length ?? 0) > 320 || (phone?.length ?? 0) > 30) return [];
    return [{ clientKey: row.clientKey, name, email, phone }];
  });
  return checkable.length ? { rows: checkable } : null;
}

export function toUhpImportCommitDefaults(
  defaults: UhpImportDefaults
): NonNullable<UhpImportCommitBody['defaults']> {
  return {
    status: defaults.status,
    clientType: defaults.clientType,
    leadOwner: blankToNull(defaults.leadOwner),
    sourceName: blankToNull(defaults.sourceName),
    logInitialOutreach: defaults.logInitialOutreach,
  };
}

function commitRow(row: UhpImportDraftRow): CommitRow | null {
  const name = validName(row.name);
  const email = blankToNull(row.email);
  const phone = blankToNull(row.phone);
  if (row.choice === 'skip') {
    // Skip rows are only counted by the server, but they still pass its schema: invalid
    // optional fields are dropped, and a row with no usable name is not sent at all.
    if (!name) return null;
    return {
      clientKey: row.clientKey,
      action: 'skip',
      name,
      email: validEmail(row.email) ? email : null,
      phone: validPhone(row.phone) ? phone : null,
    };
  }
  if (!name) return null;
  const base = { clientKey: row.clientKey, name, email, phone };
  if (row.choice === 'update') {
    return row.targetClientId
      ? { ...base, action: 'update', targetClientId: row.targetClientId }
      : null;
  }
  return { ...base, action: 'create', confirmNameMatch: row.choice === 'add_as_new' };
}

export type UhpImportCommitPlan = {
  /** Null when no row needs sending, e.g. every row is a nameless skip. */
  body: UhpImportCommitBody | null;
  /** Skip rows left out of the request; they still leave the grid. */
  omittedSkipKeys: Array<string>;
};

/** Callers must block Confirm while any non-skip row has a `uhpImportRowProblem`. */
export function buildUhpImportCommitBody(input: {
  batchId: string;
  defaults: UhpImportDefaults;
  rows: ReadonlyArray<UhpImportDraftRow>;
}): UhpImportCommitPlan {
  const rows: Array<CommitRow> = [];
  const omittedSkipKeys: Array<string> = [];
  for (const row of input.rows) {
    const built = commitRow(row);
    if (built) rows.push(built);
    else if (row.choice === 'skip') omittedSkipKeys.push(row.clientKey);
  }
  return {
    body: rows.length
      ? {
          batchId: input.batchId,
          importSource: 'screenshot',
          defaults: toUhpImportCommitDefaults(input.defaults),
          rows,
        }
      : null,
    omittedSkipKeys,
  };
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

export type UhpImportConflict = {
  clientKey: string;
  /** One of the PR1 reasons; kept as a string so a new server reason still renders. */
  reason: string;
  matches: Array<UhpClientContact>;
};

type RowRef = { clientKey: string; id: string };

export type UhpImportCommitResult = {
  batchId: string;
  created: Array<RowRef>;
  updated: Array<
    RowRef & { filledFields: Array<UhpFillBlankField>; keptExisting: Array<UhpFillBlankField> }
  >;
  unchanged: Array<RowRef>;
  skipped: number;
  alreadyImported: Array<RowRef>;
  conflicts: Array<UhpImportConflict>;
  outreachLogged: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isContact(value: unknown): value is UhpClientContact {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    (value.email === null || typeof value.email === 'string') &&
    (value.phone === null || typeof value.phone === 'string')
  );
}

function isRowRef(value: unknown): value is RowRef {
  return isRecord(value) && typeof value.clientKey === 'string' && typeof value.id === 'string';
}

function isRefList(value: unknown): value is Array<RowRef> {
  return Array.isArray(value) && value.every(isRowRef);
}

function isFieldList(value: unknown): value is Array<UhpFillBlankField> {
  return Array.isArray(value) && value.every((field) => field === 'phone' || field === 'email');
}

function isUpdatedRef(value: unknown): boolean {
  if (!(isRecord(value) && isRowRef(value))) return false;
  const fields = value as Record<string, unknown>;
  return isFieldList(fields.filledFields) && isFieldList(fields.keptExisting);
}

/** Reads `{ data }` from the check route; null when the shape is not what PR1 returns. */
export function readUhpImportCheckResult(
  payload: unknown
): Array<UhpImportMatchInfo & { clientKey: string }> | null {
  if (!(isRecord(payload) && Array.isArray(payload.data))) return null;
  const rows: Array<UhpImportMatchInfo & { clientKey: string }> = [];
  for (const entry of payload.data) {
    if (!isRecord(entry) || typeof entry.clientKey !== 'string') return null;
    const { strength, matches, batchDuplicateOf } = entry;
    if (!(strength === null || strength === 'strong' || strength === 'name')) return null;
    if (!(Array.isArray(matches) && matches.every(isContact))) return null;
    if (!(batchDuplicateOf === null || typeof batchDuplicateOf === 'string')) return null;
    rows.push({ clientKey: entry.clientKey, strength, matches, batchDuplicateOf });
  }
  return rows;
}

/** Reads `{ data }` from the commit route; null when the shape is not what PR1 returns. */
export function readUhpImportCommitResult(payload: unknown): UhpImportCommitResult | null {
  if (!(isRecord(payload) && isRecord(payload.data))) return null;
  const data = payload.data;
  const updatedOk = Array.isArray(data.updated) && data.updated.every(isUpdatedRef);
  const conflictsOk =
    Array.isArray(data.conflicts) &&
    data.conflicts.every(
      (entry: unknown) =>
        isRecord(entry) &&
        typeof entry.clientKey === 'string' &&
        typeof entry.reason === 'string' &&
        Array.isArray(entry.matches) &&
        entry.matches.every(isContact)
    );
  if (
    typeof data.batchId !== 'string' ||
    !isRefList(data.created) ||
    !updatedOk ||
    !isRefList(data.unchanged) ||
    typeof data.skipped !== 'number' ||
    !isRefList(data.alreadyImported) ||
    !conflictsOk ||
    typeof data.outreachLogged !== 'boolean'
  ) {
    return null;
  }
  return data as UhpImportCommitResult;
}

/** Reads `{ deleted, kept }` from the undo route. */
export function readUhpImportUndoResult(
  payload: unknown
): { deleted: number; kept: number } | null {
  if (!(isRecord(payload) && isRecord(payload.data))) return null;
  const { deleted, kept } = payload.data;
  return typeof deleted === 'number' && typeof kept === 'number' ? { deleted, kept } : null;
}

/** The server's `{ error }` text (including the 429 "try again in N minutes"), else the fallback. */
export function readUhpImportError(payload: unknown, fallback: string): string {
  return isRecord(payload) && typeof payload.error === 'string' && payload.error.trim()
    ? payload.error
    : fallback;
}

export function uhpImportConflictMessage(reason: string): string {
  switch (reason) {
    case 'existing_match':
      return 'A client with this phone or email is already on file. Skip it or update the existing client.';
    case 'name_match_unconfirmed':
      return 'A client with this name is already on file. Choose Add as new to create a separate client, or update the existing one.';
    case 'batch_duplicate':
      return 'Another row in this import has the same details.';
    case 'target_missing':
      return 'The client to update is no longer on file. Choose another action.';
    case 'target_not_matched':
      return 'The chosen client no longer matches these details. Re-check and choose again.';
    case 'update_failed':
      return 'The existing client could not be updated. Try again.';
    default:
      return 'This row could not be saved. Check it and try again.';
  }
}

export type UhpImportCommitCounts = {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  alreadyImported: number;
  conflicts: number;
};

export type UhpImportCommitOutcome<T> = {
  /** Rows that stay in the grid: conflicts, plus anything the server did not account for. */
  remaining: Array<T>;
  conflictsByKey: Map<string, UhpImportConflict>;
  /**
   * Rows whose screenshot is attached next: created, updated, and already-imported rows.
   * An already-imported row still in the grid was saved by an earlier attempt whose response
   * never arrived, so its screenshot was never attached.
   */
  uploads: Array<{ clientKey: string; clientId: string }>;
  /** "Update existing" rows with nothing to fill: the client is untouched, so no screenshot. */
  notAttached: Array<string>;
  counts: UhpImportCommitCounts;
};

/**
 * Created, updated, unchanged and already-imported rows leave the grid, and so do skip
 * rows. Conflict rows stay with their reason so the user can change the action and confirm
 * again under the same batch id.
 */
export function applyUhpImportCommitResult<
  T extends { clientKey: string; choice: UhpImportRowChoice },
>(rows: ReadonlyArray<T>, result: UhpImportCommitResult): UhpImportCommitOutcome<T> {
  const done = new Set<string>();
  for (const list of [result.created, result.updated, result.unchanged, result.alreadyImported]) {
    for (const ref of list) done.add(ref.clientKey);
  }
  const conflictsByKey = new Map(
    result.conflicts.map((conflict) => [conflict.clientKey, conflict])
  );
  let skipped = 0;
  const remaining: Array<T> = [];
  for (const row of rows) {
    if (conflictsByKey.has(row.clientKey)) remaining.push(row);
    else if (done.has(row.clientKey)) continue;
    else if (row.choice === 'skip') skipped += 1;
    else remaining.push(row);
  }
  return {
    remaining,
    conflictsByKey,
    uploads: [...result.created, ...result.updated, ...result.alreadyImported].map((ref) => ({
      clientKey: ref.clientKey,
      clientId: ref.id,
    })),
    notAttached: result.unchanged.map((ref) => ref.clientKey),
    counts: {
      created: result.created.length,
      updated: result.updated.length,
      unchanged: result.unchanged.length,
      skipped,
      alreadyImported: result.alreadyImported.length,
      conflicts: result.conflicts.length,
    },
  };
}

export function addUhpImportCounts(
  left: UhpImportCommitCounts,
  right: UhpImportCommitCounts
): UhpImportCommitCounts {
  return {
    created: left.created + right.created,
    updated: left.updated + right.updated,
    unchanged: left.unchanged + right.unchanged,
    skipped: left.skipped + right.skipped,
    alreadyImported: left.alreadyImported + right.alreadyImported,
    // Conflicts are the latest attempt's, not a running total: retried rows would double count.
    conflicts: right.conflicts,
  };
}

export type UhpImportOutcomeTone = 'saved' | 'partial' | 'attention' | 'none';

/**
 * The result panel heading. "Saved" counts clients this batch wrote, including rows an
 * earlier attempt saved; conflicts are the latest attempt's.
 */
export function uhpImportResultHeading(counts: UhpImportCommitCounts): {
  tone: UhpImportOutcomeTone;
  title: string;
} {
  const saved = counts.created + counts.updated + counts.alreadyImported;
  if (saved && counts.conflicts) return { tone: 'partial', title: 'Import partly saved' };
  if (saved) return { tone: 'saved', title: 'Import saved' };
  if (counts.conflicts) return { tone: 'attention', title: 'Nothing saved yet' };
  return { tone: 'none', title: 'No clients changed' };
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function uhpImportUndoMessage(result: { deleted: number; kept: number }): string {
  const removed = `Removed ${plural(result.deleted, 'client')}`;
  if (!result.kept) return `${removed}.`;
  return `${removed}; kept ${result.kept} that ${result.kept === 1 ? 'was' : 'were'} already changed.`;
}

// ---------------------------------------------------------------------------
// Concurrency
// ---------------------------------------------------------------------------

/**
 * Runs at most `limit` tasks at once, in submission order. Tasks can be submitted at any
 * time (e.g. more screenshots dropped while a wave is running) and share the same limit.
 */
export function createConcurrencyLimiter(limit: number) {
  if (!(Number.isInteger(limit) && limit >= 1)) throw new Error('limit must be a positive integer');
  let active = 0;
  const queue: Array<() => void> = [];

  function next() {
    active -= 1;
    queue.shift()?.();
  }

  return function run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        active += 1;
        // Promise.resolve().then() turns a synchronous throw into a rejection.
        Promise.resolve().then(task).then(resolve, reject).finally(next);
      };
      if (active < limit) start();
      else queue.push(start);
    });
  };
}

/** Maps `items` through `worker` with at most `limit` in flight; never rejects. */
export function runWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<Array<PromiseSettledResult<R>>> {
  const run = createConcurrencyLimiter(limit);
  return Promise.allSettled(items.map((item, index) => run(() => worker(item, index))));
}
