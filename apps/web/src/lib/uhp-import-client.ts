import { isRelaxedUhpEmail, uhpClientSchema } from '@/lib/schemas/uhp.schema';
import type { uhpClientImportCheckSchema, uhpClientImportSchema } from '@/lib/schemas/uhp.schema';
import type { UHP_CLIENT_STATUS_VALUES, UHP_CLIENT_TYPE_VALUES, UhpClientContact } from '@/lib/uhp';
import {
  UHP_IMPORT_MAX_ROWS,
  UHP_IMPORT_SHEET_ERRORS,
  UHP_IMPORT_SHEET_MAX_BYTES,
  type UhpFillBlankField,
  type UhpImportMatchStrength,
  type UhpImportSheetData,
  type UhpImportSheetRow,
  isUhpImportCsvFile,
} from '@/lib/uhp-import';
import type { z } from 'zod';

/**
 * Pure browser-side logic for the contact import dialog (screenshots and spreadsheets): row actions, request bodies,
 * mapping commit results back onto the grid, and a small concurrency limiter.
 * No React, no fetch, so every rule here is unit tested.
 */

export const UHP_IMPORT_MAX_FILES = 20;
export const UHP_IMPORT_CONCURRENCY = 3;
/** Below this extraction confidence a field gets a visible "check this" hint. */
export const UHP_IMPORT_LOW_CONFIDENCE = 0.6;

export type UhpImportRowChoice = 'create' | 'skip' | 'update' | 'add_as_new';

/** Fixed for a whole dialog session: one batch has one source (plan §13.3). */
export type UhpImportSource = 'screenshot' | 'spreadsheet';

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
 * Identifies the match a user looked at: strength, batch duplicate and the matched client
 * ids. A choice made against one signature is not carried over to a different one.
 */
export function uhpImportMatchSignature(match: UhpImportMatchInfo | null): string {
  if (!match) return 'none';
  const ids = match.matches.map((client) => client.id).sort();
  return JSON.stringify([match.strength, match.batchDuplicateOf, ids]);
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

/** Space, quotes and `<>` around an address, at either end. */
const EMAIL_WRAPPERS = /^[\s<>"'“”‘’]+|[\s<>"'“”‘’]+$/g;

/** Strips wrappers and a leading `mailto:` until nothing more comes off, so any nesting works. */
function unwrapEmail(value: string): string {
  let current = value;
  for (;;) {
    const next = current.replace(EMAIL_WRAPPERS, '').replace(/^mailto:/i, '');
    if (next === current) return current;
    current = next;
  }
}

/**
 * Removes the noise CSV cells and OCR text put around an email, once, when a review row is
 * built: surrounding space, quotes and `<>`, a leading `mailto:` (any case), and every address
 * after the first when a cell holds several (split on `,`, `;` or whitespace). Wrappers come off
 * before the first address is picked, so `< Jane@Example.COM >` is one address, and again after,
 * so `<a@b.co>, <c@d.co>` leaves `a@b.co`. Only the domain is lower-cased. It never judges
 * validity: an address that still fails the strict check is flagged in the grid, and what the
 * user types afterwards is left alone.
 */
export function cleanUhpImportEmail(value: string): string {
  const first =
    unwrapEmail(value)
      .split(/[,;\s]+/)
      .find((part) => part !== '') ?? '';
  const email = unwrapEmail(first);
  const at = email.lastIndexOf('@');
  return at < 0 ? email : `${email.slice(0, at)}@${email.slice(at + 1).toLowerCase()}`;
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
  /**
   * The user kept an email the strict check flags (soft validation). Reset whenever the email
   * is edited; absent means not approved.
   */
  emailApproved?: boolean;
  choice: UhpImportRowChoice;
  targetClientId: string | null;
};

/**
 * - `pending`: never checked; the next settled extraction wave checks it.
 * - `checked`: `match` was answered for the row's current version.
 * - `stale`: edited since the last check, or the check could not run; Re-check refreshes it.
 */
export type UhpImportCheckState = 'pending' | 'checked' | 'stale';

/** What an explicit choice was made against: the row version and the match signature. */
export type UhpImportChoiceBasis = { version: number; match: string };

/** A review row's full state. The dialog adds only its file and thumbnail. */
export type UhpImportReviewRow = UhpImportDraftRow & {
  lowConfidence: Array<UhpImportField>;
  match: UhpImportMatchInfo | null;
  checkState: UhpImportCheckState;
  /** Bumped on every edit; check answers for an older version are ignored. */
  version: number;
  /** Set when the user picks the action or target; null means the row follows the default. */
  choiceBasis: UhpImportChoiceBasis | null;
  /** Set by the last commit when the server refused the row. */
  conflict: UhpImportConflict | null;
  /**
   * Why the user must pick the action again, e.g. the client they chose to update is gone.
   * While set, the row blocks Confirm and is never sent; only an explicit choice clears it.
   */
  decisionNeeded: string | null;
};

export const UHP_IMPORT_TARGET_GONE =
  'The client you chose to update is no longer available, so choose again.';
export const UHP_IMPORT_TARGET_CHANGED =
  'The matches for this contact changed, so choose the action again.';
export const UHP_IMPORT_TARGET_NOT_MATCHED =
  'The client you chose no longer matches these details, so choose again.';
export const UHP_IMPORT_EDITED_DECISION = 'You edited this contact, so choose the action again.';

/** Update existing or Add as new that the user picked (not a default). */
function isExplicitWriteChoice(row: UhpImportReviewRow): boolean {
  return (row.choice === 'update' || row.choice === 'add_as_new') && row.choiceBasis !== null;
}

/** A Skip the user picked. It writes nothing, so edits and re-checks never undo it. */
function isExplicitSkip(row: UhpImportReviewRow): boolean {
  return row.choice === 'skip' && row.choiceBasis !== null;
}

export type UhpImportFieldEdit = Partial<Pick<UhpImportDraftRow, UhpImportField>>;

/**
 * Update existing and Add as new write to, or knowingly duplicate, a specific existing client.
 * They count only when the user picked them after the last edit, against the match the row
 * was most recently checked with.
 */
export function isUhpImportChoiceCurrent(row: UhpImportReviewRow): boolean {
  if (row.decisionNeeded) return false;
  if (row.choice !== 'update' && row.choice !== 'add_as_new') return true;
  const basis = row.choiceBasis;
  return (
    row.checkState === 'checked' &&
    basis !== null &&
    basis.version === row.version &&
    basis.match === uhpImportMatchSignature(row.match) &&
    uhpImportChoiceOptions(row.match).includes(row.choice)
  );
}

/**
 * An edit to name, phone or email clears the target and the conflict. An explicit Update or
 * Add as new (or a decision already pending) then needs the user's decision again, an explicit
 * Skip stays Skip, and any other row returns to the default action.
 */
export function editUhpImportRow<T extends UhpImportReviewRow>(
  row: T,
  edit: UhpImportFieldEdit
): T {
  // The approval belongs to the text the user looked at.
  return markUhpImportRowEdited(row, edit, 'email' in edit ? false : row.emailApproved);
}

/** The transition every change to what a row would save goes through: see `editUhpImportRow`. */
function markUhpImportRowEdited<T extends UhpImportReviewRow>(
  row: T,
  edit: UhpImportFieldEdit,
  emailApproved: boolean | undefined
): T {
  const edited: Array<string> = Object.keys(edit);
  const decide = row.decisionNeeded !== null || isExplicitWriteChoice(row);
  const keepSkip = isExplicitSkip(row);
  return {
    ...row,
    ...edit,
    emailApproved,
    version: row.version + 1,
    checkState: row.checkState === 'pending' ? 'pending' : 'stale',
    // An edit is not a choice: an explicit one is kept on hold, never swapped for the default.
    choice: decide || keepSkip ? row.choice : defaultUhpImportChoice(row.match),
    // An explicit Skip keeps its basis, which marks it as the user's choice.
    choiceBasis: keepSkip ? row.choiceBasis : null,
    targetClientId: null,
    decisionNeeded: decide ? (row.decisionNeeded ?? UHP_IMPORT_EDITED_DECISION) : null,
    // The user has now looked at the edited field.
    lowConfidence: row.lowConfidence.filter((field) => !edited.includes(field)),
    conflict: null,
  };
}

/**
 * An explicit action choice. Update gets a target only when exactly one client matches, and
 * that client is shown in the target picker; with several, the user must pick one.
 */
export function chooseUhpImportRowAction<T extends UhpImportReviewRow>(
  row: T,
  choice: UhpImportRowChoice
): T {
  const matches = row.match?.matches ?? [];
  const onlyMatch = matches.length === 1 ? (matches[0]?.id ?? null) : null;
  return {
    ...row,
    choice,
    targetClientId: choice === 'update' ? onlyMatch : null,
    choiceBasis: { version: row.version, match: uhpImportMatchSignature(row.match) },
    conflict: null,
    decisionNeeded: null,
  };
}

export function chooseUhpImportRowTarget<T extends UhpImportReviewRow>(
  row: T,
  targetClientId: string
): T {
  if (!row.match?.matches.some((client) => client.id === targetClientId)) return row;
  return {
    ...row,
    targetClientId,
    choiceBasis: { version: row.version, match: uhpImportMatchSignature(row.match) },
    conflict: null,
  };
}

/**
 * Applies one row's duplicate-check answer. `sentVersion` is the row's version when the
 * request went out (undefined: the row was not in it). An answer for an older version is
 * ignored. An explicit choice survives only when the match is unchanged. Otherwise an
 * explicit Update or Add as new needs a new decision, and any other row returns to the default
 * action; a vanished client is never replaced by another one, or by Create or Skip, silently.
 */
export function applyUhpImportCheckToRow<T extends UhpImportReviewRow>(
  row: T,
  sentVersion: number | undefined,
  result: UhpImportMatchInfo | undefined
): T {
  if (sentVersion === undefined || sentVersion !== row.version) return row;
  const match = result
    ? {
        strength: result.strength,
        matches: result.matches,
        batchDuplicateOf: result.batchDuplicateOf,
      }
    : null;
  const checkState: UhpImportCheckState = result ? 'checked' : 'stale';
  // A pending decision waits for the user, and an explicit Skip (offered for every match)
  // stays, whatever the check now says.
  if (row.decisionNeeded || isExplicitSkip(row)) return { ...row, match, checkState };
  const keep =
    row.choiceBasis !== null &&
    row.choiceBasis.match === uhpImportMatchSignature(match) &&
    uhpImportChoiceOptions(match).includes(row.choice);
  if (keep) return { ...row, match, checkState };
  // An explicit Update or Add as new is never turned into Create or Skip: the user decides again.
  if (isExplicitWriteChoice(row)) {
    const targetGone =
      row.targetClientId !== null &&
      !match?.matches.some((client) => client.id === row.targetClientId);
    return {
      ...row,
      match,
      checkState,
      choiceBasis: null,
      targetClientId: null,
      decisionNeeded: targetGone ? UHP_IMPORT_TARGET_GONE : UHP_IMPORT_TARGET_CHANGED,
    };
  }
  return {
    ...row,
    match,
    checkState,
    choice: defaultUhpImportChoice(match),
    choiceBasis: null,
    targetClientId: null,
  };
}

/** A row that Confirm would save, and whose check must be current first. */
export function needsUhpImportCheck(row: UhpImportReviewRow): boolean {
  return row.choice !== 'skip' && !row.decisionNeeded && row.checkState !== 'checked';
}

/** What the user saw for each row that Confirm would save, before a check ran for them. */
export type UhpImportCheckBasis = Map<string, { choice: UhpImportRowChoice; match: string | null }>;

export function uhpImportCheckBasis(rows: ReadonlyArray<UhpImportReviewRow>): UhpImportCheckBasis {
  return new Map(
    rows
      .filter((row) => row.choice !== 'skip' && !row.decisionNeeded)
      .map((row) => [
        row.clientKey,
        { choice: row.choice, match: row.match ? uhpImportMatchSignature(row.match) : null },
      ])
  );
}

/**
 * True when a check changed what the user was about to confirm: a row's action moved (the
 * default follows the matches), the matches it showed changed, or it needs a new decision.
 * Such a check is shown, never silently followed by a save.
 */
export function uhpImportCheckChangedRows(
  basis: UhpImportCheckBasis,
  rows: ReadonlyArray<UhpImportReviewRow>
): boolean {
  return rows.some((row) => {
    const before = basis.get(row.clientKey);
    if (!before) return false;
    return (
      row.decisionNeeded !== null ||
      row.choice !== before.choice ||
      (before.match !== null && before.match !== uhpImportMatchSignature(row.match))
    );
  });
}

/**
 * Records a commit refusal and queues the row for re-check. A refused Update target means
 * the user must choose again; the row is not converted to another action.
 */
export function applyUhpImportConflictToRow<T extends UhpImportReviewRow>(
  row: T,
  conflict: UhpImportConflict | null
): T {
  const queued = { ...row, conflict, checkState: 'pending' as const };
  if (conflict?.reason === 'target_missing' || conflict?.reason === 'target_not_matched') {
    return {
      ...queued,
      choiceBasis: null,
      targetClientId: null,
      decisionNeeded:
        conflict.reason === 'target_missing'
          ? UHP_IMPORT_TARGET_GONE
          : UHP_IMPORT_TARGET_NOT_MATCHED,
    };
  }
  return queued;
}

/** A failed or impossible check leaves the rows it covered waiting for Re-check. */
export function markUhpImportRowUnchecked<T extends UhpImportReviewRow>(
  row: T,
  sentVersion: number | undefined
): T {
  return sentVersion !== undefined && row.checkState === 'pending'
    ? { ...row, checkState: 'stale' }
    : row;
}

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
/**
 * The one email a row stands for, used by the duplicate check and by Confirm alike: the typed
 * email when it passes the strict check, or when the user kept it and the relaxed check accepts
 * it; otherwise null. It does not depend on the row's action.
 */
export function uhpImportEffectiveEmail(
  row: Pick<UhpImportDraftRow, 'email' | 'emailApproved'>
): string | null {
  const email = blankToNull(row.email);
  if (email === null) return null;
  if (validEmail(email)) return email;
  return row.emailApproved === true && isRelaxedUhpEmail(email) ? email : null;
}

function validPhone(value: string): boolean {
  const phone = blankToNull(value);
  return phone === null || uhpClientSchema.shape.phone.safeParse(phone).success;
}

/** What a row needs from the user before it can be saved as chosen. */
/**
 * The control that fixes a problem, and so the one the footer's Show focuses: a field input,
 * the action picker, or the picker for the client to update.
 */
export type UhpImportFocusField = UhpImportField | 'action' | 'target';

type UhpImportRowIssue = { message: string; field: UhpImportFocusField };

function findRowProblem(row: UhpImportReviewRow): UhpImportRowIssue | null {
  if (row.decisionNeeded) return { message: row.decisionNeeded, field: 'action' };
  if (row.choice === 'skip') return null;
  if (!row.name.trim()) return { message: 'Add a name', field: 'name' };
  if (!validName(row.name)) return { message: 'Name is too long', field: 'name' };
  if (!validPhone(row.phone)) return { message: 'Phone number is too long', field: 'phone' };
  if (isUhpImportChoiceCurrent(row)) {
    return row.choice === 'update' && !row.targetClientId
      ? { message: 'Choose the client to update', field: 'target' }
      : null;
  }
  const label = UHP_IMPORT_CHOICE_LABELS[row.choice];
  return {
    message:
      row.checkState === 'checked'
        ? `Choose ${label} again: the matches changed`
        : `Re-check, then choose ${label} again`,
    field: 'action',
  };
}

/**
 * Why a row can't be saved as chosen, in plain words, or null when it can. Skip rows always can.
 * Blocking only: a doubtful email is a warning (`uhpImportRowWarning`), not a problem.
 */
export function uhpImportRowProblem(row: UhpImportReviewRow): string | null {
  return findRowProblem(row)?.message ?? null;
}

/** The control a row's blocking problem is about, or null when it has none. */
export function uhpImportRowProblemField(row: UhpImportReviewRow): UhpImportFocusField | null {
  return findRowProblem(row)?.field ?? null;
}

export const UHP_IMPORT_EMAIL_WARNING = 'Check the email address';

/**
 * Soft validation of the email (never blocks):
 * - `ok`: blank, or passes the strict check (also every Skip row, which is not saved).
 * - `flagged`: fails the strict check and the user has not kept it, so it is saved without one.
 * - `approved`: fails the strict check, but the user kept it and the server's relaxed check
 *   accepts it, so it is saved as typed.
 */
export type UhpImportEmailState = 'ok' | 'flagged' | 'approved';

export function uhpImportEmailState(
  row: Pick<UhpImportReviewRow, 'choice' | 'email' | 'emailApproved'>
): UhpImportEmailState {
  if (row.choice === 'skip' || validEmail(row.email)) return 'ok';
  return uhpImportEffectiveEmail(row) === null ? 'flagged' : 'approved';
}

/**
 * An email the user can keep: it fails the strict check and the relaxed check accepts it. Not
 * tied to the row's action, because a kept email is also sent for the duplicate check of a
 * Skip row (e.g. one that defaulted to Skip because of a match), and the user must be able to
 * un-keep it without editing the address.
 */
export function canApproveUhpImportEmail(row: Pick<UhpImportDraftRow, 'email'>): boolean {
  return !validEmail(row.email) && isRelaxedUhpEmail(row.email.trim());
}

/** The non-blocking note for a row, or null. Rows waiting for a decision are not saved. */
export function uhpImportRowWarning(row: UhpImportReviewRow): string | null {
  if (row.decisionNeeded) return null;
  return uhpImportEmailState(row) === 'flagged' ? UHP_IMPORT_EMAIL_WARNING : null;
}

/**
 * Keeps or drops a flagged email. That changes the email the row sends, to the duplicate check
 * and to Confirm alike, so it is treated exactly like an edit: the row version moves on, the
 * check goes stale and an explicit Update or Add as new must be chosen again.
 */
export function setUhpImportEmailApproved<T extends UhpImportReviewRow>(
  row: T,
  approved: boolean
): T {
  const next = { ...row, emailApproved: approved };
  if (uhpImportEffectiveEmail(next) === uhpImportEffectiveEmail(row)) return next;
  // The user has now looked at the email, so its low-confidence hint goes.
  return markUhpImportRowEdited(next, { email: next.email }, approved);
}

export type UhpImportAttention = {
  /** Rows with a blocking problem; Confirm stays disabled while there are any. */
  problems: number;
  firstProblem: { clientKey: string; message: string; field: UhpImportFocusField } | null;
  /** Flagged emails: those rows are saved without an email unless the user keeps it. */
  emailsToCheck: number;
  firstEmail: { clientKey: string } | null;
  /** Approved emails that will be saved as typed. */
  emailsApproved: number;
};

/** What the footer and the confirmation say about the review rows. Only rows that will be saved count. */
export function summarizeUhpImportAttention(
  rows: ReadonlyArray<UhpImportReviewRow>
): UhpImportAttention {
  const summary: UhpImportAttention = {
    problems: 0,
    firstProblem: null,
    emailsToCheck: 0,
    firstEmail: null,
    emailsApproved: 0,
  };
  for (const row of rows) {
    const problem = findRowProblem(row);
    if (problem) {
      summary.problems += 1;
      summary.firstProblem ??= { clientKey: row.clientKey, ...problem };
    }
    if (row.decisionNeeded) continue;
    const email = uhpImportEmailState(row);
    if (email === 'flagged') {
      summary.emailsToCheck += 1;
      summary.firstEmail ??= { clientKey: row.clientKey };
    } else if (email === 'approved') {
      summary.emailsApproved += 1;
    }
  }
  return summary;
}

export type UhpImportFooterReason = {
  kind: 'problem' | 'email';
  text: string;
  /** The row and field the footer's Show button scrolls to and focuses. */
  clientKey: string;
  field: UhpImportFocusField;
};

/**
 * Why Confirm is disabled (a blocking problem) or what still needs a look (flagged emails,
 * with Confirm enabled). Null when neither applies. A blocking problem always wins.
 */
export function uhpImportFooterReason(attention: UhpImportAttention): UhpImportFooterReason | null {
  const { firstProblem, firstEmail } = attention;
  if (firstProblem) {
    const rows = attention.problems === 1 ? '1 row needs' : `${attention.problems} rows need`;
    return {
      kind: 'problem',
      text: `${rows} attention: ${firstProblem.message}`,
      clientKey: firstProblem.clientKey,
      field: firstProblem.field,
    };
  }
  if (firstEmail) {
    const emails =
      attention.emailsToCheck === 1 ? '1 email needs' : `${attention.emailsToCheck} emails need`;
    return {
      kind: 'email',
      text: `${emails} a look`,
      clientKey: firstEmail.clientKey,
      field: 'email',
    };
  }
  return null;
}

/** The prompt shown when Confirm is pressed while flagged emails remain. */
export function uhpImportEmailConfirmation(attention: UhpImportAttention): string {
  const without = `${plural(attention.emailsToCheck, 'contact')} will be saved without an email`;
  const kept = attention.emailsApproved
    ? `; ${plural(attention.emailsApproved, 'approved email')} will be saved as typed`
    : '';
  return `${without}${kept}. Import anyway?`;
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
    // The same email Confirm will send, so matches (against clients and within the batch)
    // are judged on what would be saved.
    const email = uhpImportEffectiveEmail(row);
    const phone = blankToNull(row.phone);
    if (!name || name.length > 300) return [];
    if ((phone?.length ?? 0) > 30) return [];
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

/**
 * The row's effective email. One the strict check flags is sent only when the user kept it,
 * and then with `emailApproved`; otherwise it is never sent, so the server has nothing to guess.
 */
function commitEmailFields(row: UhpImportReviewRow): {
  email: string | null;
  emailApproved?: true;
} {
  const email = uhpImportEffectiveEmail(row);
  return email !== null && !validEmail(email) ? { email, emailApproved: true } : { email };
}

function commitRow(row: UhpImportReviewRow): CommitRow | null {
  // Never sent while the user still has to choose; Confirm is blocked anyway.
  if (row.decisionNeeded) return null;
  const name = validName(row.name);
  const phone = blankToNull(row.phone);
  if (row.choice === 'skip') {
    // Skip rows are only counted by the server, but they still pass its schema: invalid
    // optional fields are dropped, and a row with no usable name is not sent at all.
    if (!name) return null;
    return {
      clientKey: row.clientKey,
      action: 'skip',
      name,
      ...commitEmailFields(row),
      phone: validPhone(row.phone) ? phone : null,
    };
  }
  if (!name) return null;
  const base = { clientKey: row.clientKey, name, ...commitEmailFields(row), phone };
  const current = isUhpImportChoiceCurrent(row);
  if (row.choice === 'update') {
    // Never sent without a current, explicit target; the row stays in the grid instead.
    return current && row.targetClientId
      ? { ...base, action: 'update', targetClientId: row.targetClientId }
      : null;
  }
  // `confirmNameMatch` only for an Add as new picked against the current match.
  return { ...base, action: 'create', confirmNameMatch: row.choice === 'add_as_new' && current };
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
  /** Defaults to `screenshot`, the PR2 source. */
  importSource?: UhpImportSource;
  defaults: UhpImportDefaults;
  rows: ReadonlyArray<UhpImportReviewRow>;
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
          importSource: input.importSource ?? 'screenshot',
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
  /** Created and updated rows: their screenshot is attached next. */
  uploads: Array<{ clientKey: string; clientId: string }>;
  /**
   * Rows an earlier attempt saved before its response was lost, so their screenshot was never
   * attached. The client may since have been archived (e.g. by Undo); check before attaching.
   */
  alreadyImported: Array<{ clientKey: string; clientId: string }>;
  counts: UhpImportCommitCounts;
};

function toUpload(ref: RowRef): { clientKey: string; clientId: string } {
  return { clientKey: ref.clientKey, clientId: ref.id };
}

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
    uploads: [...result.created, ...result.updated].map(toUpload),
    alreadyImported: result.alreadyImported.map(toUpload),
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

/**
 * The grid after a commit, applied to the rows as they are now. Only rows that were submitted
 * change: those the server settled leave, and the ones it refused stay with their reason and
 * wait for a re-check. A row that was not part of the request (e.g. an extraction that finished
 * while it ran) is left exactly as it is.
 */
export function rowsAfterUhpImportCommit<T extends UhpImportReviewRow>(
  current: ReadonlyArray<T>,
  submitted: ReadonlyArray<{ clientKey: string }>,
  outcome: Pick<UhpImportCommitOutcome<{ clientKey: string }>, 'remaining' | 'conflictsByKey'>
): Array<T> {
  const sent = new Set(submitted.map((row) => row.clientKey));
  const kept = new Set(outcome.remaining.map((row) => row.clientKey));
  return current.flatMap((row) => {
    if (!sent.has(row.clientKey)) return [row];
    if (!kept.has(row.clientKey)) return [];
    return [applyUhpImportConflictToRow(row, outcome.conflictsByKey.get(row.clientKey) ?? null)];
  });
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

export const UHP_IMPORT_MAY_HAVE_SAVED = 'Contacts may have been saved';

/**
 * The result panel heading, from confirmed facts only (plan §13.7, rule 7). "Saved" counts
 * clients the server confirmed this batch holds: created, updated, and saved by an earlier
 * attempt. `mayHaveSaved`: an attempt this session had an unknown outcome, so when nothing is
 * confirmed the heading says contacts may have been saved, never that none were.
 */
export function uhpImportResultHeading(
  counts: UhpImportCommitCounts,
  options: { mayHaveSaved?: boolean } = {}
): {
  tone: UhpImportOutcomeTone;
  title: string;
} {
  const saved = counts.created + counts.updated + counts.alreadyImported;
  if (saved && counts.conflicts) return { tone: 'partial', title: 'Import partly saved' };
  if (saved) return { tone: 'saved', title: 'Import saved' };
  if (options.mayHaveSaved) {
    return { tone: counts.conflicts ? 'attention' : 'none', title: UHP_IMPORT_MAY_HAVE_SAVED };
  }
  if (counts.conflicts) return { tone: 'attention', title: 'Nothing saved yet' };
  return { tone: 'none', title: 'No clients changed' };
}

/**
 * The latest tracker refresh this session asked for (plan §13.8). A message may say the list
 * was refreshed only once the latest refresh has succeeded.
 */
export type UhpImportTrackerRefresh = 'idle' | 'pending' | 'done' | 'failed';

/** What to tell the user about the tracker list after an unknown outcome. */
export function uhpImportTrackerRefreshText(refresh: UhpImportTrackerRefresh): string {
  if (refresh === 'done') return 'The tracker list has been refreshed; check it';
  if (refresh === 'failed') {
    return 'The tracker list could not be refreshed; reload the page and check it';
  }
  return 'The tracker list is refreshing; check it once it updates';
}

export const UHP_IMPORT_COMMIT_UNCERTAIN =
  'No answer came back, so some contacts may have been saved. Try again; no contact will be saved twice.';

/**
 * What a failed Confirm says. An unknown outcome may have saved rows; a refusal after an earlier
 * unknown outcome must not read as if nothing was ever saved.
 */
export function uhpImportCommitFailureMessage(
  error: string,
  options: { uncertain: boolean; mayHaveSaved: boolean }
): string {
  if (options.uncertain) return UHP_IMPORT_COMMIT_UNCERTAIN;
  if (options.mayHaveSaved) return `${error} An earlier attempt may have saved some contacts.`;
  return error;
}

/** Details the result panel lists beneath the counts. Names live in memory only. */
export type UhpImportResultNotes = {
  /** Update rows with nothing to fill: no screenshot attached. */
  unchanged: Array<string>;
  /** The same, but after an attempt whose outcome was unknown, which may have filled them. */
  unchangedAfterRetry: Array<string>;
  /** Rows an earlier attempt saved whose client has since been archived: no screenshot. */
  archived: Array<string>;
  /** Updated rows where a different phone or email on file was kept, not overwritten. */
  keptExisting: Array<{ name: string; fields: Array<UhpFillBlankField> }>;
  /** New clients saved without their Initial outreach activity. */
  outreachNotLogged: number;
};

export const EMPTY_UHP_IMPORT_NOTES: UhpImportResultNotes = {
  unchanged: [],
  unchangedAfterRetry: [],
  archived: [],
  keptExisting: [],
  outreachNotLogged: 0,
};

export function collectUhpImportNotes(
  rows: ReadonlyArray<{ clientKey: string; name: string }>,
  result: UhpImportCommitResult,
  options: { logInitialOutreach: boolean; afterUncertainAttempt: boolean }
): UhpImportResultNotes {
  const nameByKey = new Map(rows.map((row) => [row.clientKey, row.name.trim() || 'Contact']));
  const nameOf = (ref: { clientKey: string }) => nameByKey.get(ref.clientKey) ?? 'Contact';
  const unchanged = result.unchanged.map(nameOf);
  return {
    unchanged: options.afterUncertainAttempt ? [] : unchanged,
    unchangedAfterRetry: options.afterUncertainAttempt ? unchanged : [],
    archived: [],
    keptExisting: result.updated
      .filter((entry) => entry.keptExisting.length > 0)
      .map((entry) => ({ name: nameOf(entry), fields: entry.keptExisting })),
    outreachNotLogged:
      options.logInitialOutreach && !result.outreachLogged ? result.created.length : 0,
  };
}

export function mergeUhpImportNotes(
  left: UhpImportResultNotes,
  right: Partial<UhpImportResultNotes>
): UhpImportResultNotes {
  return {
    unchanged: [...left.unchanged, ...(right.unchanged ?? [])],
    unchangedAfterRetry: [...left.unchangedAfterRetry, ...(right.unchangedAfterRetry ?? [])],
    archived: [...left.archived, ...(right.archived ?? [])],
    keptExisting: [...left.keptExisting, ...(right.keptExisting ?? [])],
    outreachNotLogged: left.outreachNotLogged + (right.outreachNotLogged ?? 0),
  };
}

export type UhpImportMutation = 'commit' | 'undo';

/**
 * One in-flight mutation per dialog session. Confirm (including the screenshot attach that
 * follows it) and Undo both write the same batch, so neither may start while the other runs.
 * Synchronous, so a double click cannot slip past a not-yet-rendered disabled state.
 */
export function createUhpImportMutationLock() {
  let held: UhpImportMutation | null = null;
  return {
    acquire(kind: UhpImportMutation): boolean {
      if (held) return false;
      held = kind;
      return true;
    },
    release(kind: UhpImportMutation): void {
      if (held === kind) held = null;
    },
    current(): UhpImportMutation | null {
      return held;
    },
  };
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
// Spreadsheets
// ---------------------------------------------------------------------------

/**
 * The browser's check before uploading: the same name and MIME rule as the server, then size.
 * The server checks the content.
 */
export function validateUhpSpreadsheet(file: {
  name: string;
  type: string;
  size: number;
}): string | null {
  if (!isUhpImportCsvFile(file.name, file.type)) return UHP_IMPORT_SHEET_ERRORS.wrongType;
  if (file.size === 0) return UHP_IMPORT_SHEET_ERRORS.empty;
  if (file.size > UHP_IMPORT_SHEET_MAX_BYTES) return UHP_IMPORT_SHEET_ERRORS.tooLarge;
  return null;
}

function isSheetRow(value: unknown): value is UhpImportSheetRow {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.phone === 'string' &&
    typeof value.email === 'string'
  );
}

const isNullableString = (value: unknown) => value === null || typeof value === 'string';

function isSheetColumns(value: unknown): value is UhpImportSheetData['columns'] {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    isNullableString(value.phone) &&
    isNullableString(value.email)
  );
}

/** Reads `{ data }` from parse-sheet; null when the shape is not what the route returns. */
export function readUhpImportSheetResult(payload: unknown): UhpImportSheetData | null {
  if (!(isRecord(payload) && isRecord(payload.data))) return null;
  const { rows, columns, ignoredColumns, skippedBlankRows } = payload.data;
  if (!(Array.isArray(rows) && rows.length <= UHP_IMPORT_MAX_ROWS && rows.every(isSheetRow))) {
    return null;
  }
  const ignoredOk =
    Array.isArray(ignoredColumns) && ignoredColumns.every((entry) => typeof entry === 'string');
  if (!(isSheetColumns(columns) && ignoredOk && typeof skippedBlankRows === 'number')) {
    return null;
  }
  return { rows, columns, ignoredColumns, skippedBlankRows };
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
