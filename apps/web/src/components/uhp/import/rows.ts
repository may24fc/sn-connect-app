import {
  type UhpImportMatchInfo,
  type UhpImportRowChoice,
  lowConfidenceUhpFields,
  readUhpExtractionConfidence,
  reconcileUhpImportChoice,
  reconcileUhpImportTarget,
} from '@/lib/uhp-import-client';
import type { ExtractedUhpContact } from '@/lib/uhp-screenshots';
import type { UhpImportFieldEdit } from './UhpImportReviewGrid';
import type { UhpImportFile, UhpImportRow } from './types';

/** State transitions for one review row. Pure, so the dialog only wires them to setState. */

export function newUhpImportRow(
  entry: Pick<UhpImportFile, 'id' | 'order'>,
  contact: ExtractedUhpContact,
  previewUrl: string
): UhpImportRow {
  return {
    clientKey: crypto.randomUUID(),
    fileId: entry.id,
    order: entry.order,
    previewUrl,
    // The extractor's `channel` is ignored (plan decision 1).
    name: contact.name?.trim() ?? '',
    phone: contact.phone?.trim() ?? '',
    email: contact.email?.trim() ?? '',
    // The route also returns per-field confidence, which the shared type does not declare.
    lowConfidence: lowConfidenceUhpFields(contact, readUhpExtractionConfidence(contact)),
    choice: 'create',
    targetClientId: null,
    match: null,
    checkState: 'pending',
    version: 0,
    touched: false,
    conflict: null,
  };
}

/**
 * Applies a duplicate-check answer. `versions` holds each row's version when the request
 * was sent: rows added since are left alone, and rows edited since stay `stale`.
 */
export function applyUhpImportCheck(
  row: UhpImportRow,
  versions: ReadonlyMap<string, number>,
  results: ReadonlyMap<string, UhpImportMatchInfo>
): UhpImportRow {
  if (!versions.has(row.clientKey)) return row;
  const result = results.get(row.clientKey);
  const match = result
    ? {
        strength: result.strength,
        matches: result.matches,
        batchDuplicateOf: result.batchDuplicateOf,
      }
    : null;
  const current = Boolean(result) && versions.get(row.clientKey) === row.version;
  return {
    ...row,
    match,
    choice: reconcileUhpImportChoice(row.choice, row.touched, match),
    targetClientId: reconcileUhpImportTarget(row.targetClientId, match),
    checkState: current ? 'checked' : 'stale',
  };
}

/** A failed or impossible check leaves the rows it covered waiting for Re-check. */
export function markUhpImportUnchecked(
  row: UhpImportRow,
  versions: ReadonlyMap<string, number>
): UhpImportRow {
  return versions.has(row.clientKey) && row.checkState === 'pending'
    ? { ...row, checkState: 'stale' }
    : row;
}

export function editUhpImportRow(row: UhpImportRow, edit: UhpImportFieldEdit): UhpImportRow {
  const edited = Object.keys(edit);
  return {
    ...row,
    ...edit,
    version: row.version + 1,
    checkState: row.checkState === 'pending' ? 'pending' : 'stale',
    // The user has now looked at the edited field.
    lowConfidence: row.lowConfidence.filter((field) => !edited.includes(field)),
    conflict: null,
  };
}

export function chooseUhpImportAction(row: UhpImportRow, choice: UhpImportRowChoice): UhpImportRow {
  return {
    ...row,
    choice,
    touched: true,
    conflict: null,
    targetClientId: reconcileUhpImportTarget(row.targetClientId, row.match),
  };
}
