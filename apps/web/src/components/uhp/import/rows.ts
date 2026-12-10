import type { UhpImportSheetRow } from '@/lib/uhp-import';
import {
  type UhpImportReviewRow,
  cleanUhpImportEmail,
  lowConfidenceUhpFields,
  readUhpExtractionConfidence,
} from '@/lib/uhp-import-client';
import type { ExtractedUhpContact } from '@/lib/uhp-screenshots';
import type { UhpImportFile, UhpImportRow } from './types';

/** A new review row from one extraction. Its later transitions live in the client lib. */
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
    email: cleanUhpImportEmail(contact.email ?? ''),
    // The route also returns per-field confidence, which the shared type does not declare.
    lowConfidence: lowConfidenceUhpFields(contact, readUhpExtractionConfidence(contact)),
    ...UNCHECKED,
  };
}

/** A new row's review state: the next settled wave checks it for duplicates. */
const UNCHECKED: Omit<
  UhpImportReviewRow,
  'clientKey' | 'name' | 'phone' | 'email' | 'lowConfidence'
> = {
  choice: 'create',
  targetClientId: null,
  match: null,
  checkState: 'pending',
  version: 0,
  choiceBasis: null,
  conflict: null,
  decisionNeeded: null,
};

/** Review rows from a parsed spreadsheet: no screenshot and no confidence hints. */
export function newUhpImportSheetRows(rows: ReadonlyArray<UhpImportSheetRow>): Array<UhpImportRow> {
  return rows.map((row, order) => ({
    clientKey: crypto.randomUUID(),
    fileId: null,
    order,
    previewUrl: null,
    name: row.name,
    phone: row.phone,
    email: cleanUhpImportEmail(row.email),
    lowConfidence: [],
    ...UNCHECKED,
  }));
}
