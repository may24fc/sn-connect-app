import { lowConfidenceUhpFields, readUhpExtractionConfidence } from '@/lib/uhp-import-client';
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
    email: contact.email?.trim() ?? '',
    // The route also returns per-field confidence, which the shared type does not declare.
    lowConfidence: lowConfidenceUhpFields(contact, readUhpExtractionConfidence(contact)),
    choice: 'create',
    targetClientId: null,
    match: null,
    checkState: 'pending',
    version: 0,
    choiceBasis: null,
    conflict: null,
    decisionNeeded: null,
  };
}
