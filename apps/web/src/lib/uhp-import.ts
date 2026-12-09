import { type UhpClientContact, uhpEmailKey, uhpNameKey, uhpPhoneKey } from '@/lib/uhp';

/** Pure helpers for the Outreach Tracker bulk import. No server imports. */

export const UHP_IMPORT_MAX_ROWS = 50;
export const UHP_IMPORT_DEFAULT_SOURCE = '24FC';
export const UHP_IMPORT_UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;
const UHP_IMPORT_MAX_MATCHES = 5;

export type UhpImportMatchStrength = 'strong' | 'name';

export type UhpImportRowInput = {
  clientKey: string;
  name: string;
  email?: string | null | undefined;
  phone?: string | null | undefined;
};

export type UhpImportRowClassification = {
  clientKey: string;
  strength: UhpImportMatchStrength | null;
  matches: Array<UhpClientContact>;
  batchDuplicateOf: string | null;
};

type ContactKeys = { name: string; email: string | null; phone: string | null };

function contactKeys(contact: {
  name: string;
  email?: string | null | undefined;
  phone?: string | null | undefined;
}): ContactKeys {
  return {
    name: uhpNameKey(contact.name),
    email: uhpEmailKey(contact.email),
    phone: uhpPhoneKey(contact.phone),
  };
}

function sharesStrongKey(left: ContactKeys, right: ContactKeys): boolean {
  return (
    (left.email !== null && left.email === right.email) ||
    (left.phone !== null && left.phone === right.phone)
  );
}

function sharesAnyKey(left: ContactKeys, right: ContactKeys): boolean {
  return left.name === right.name || sharesStrongKey(left, right);
}

/** True when two rows share a name, email or phone key. */
export function uhpImportRowsShareKey(left: UhpImportRowInput, right: UhpImportRowInput): boolean {
  return sharesAnyKey(contactKeys(left), contactKeys(right));
}

/**
 * Matches each row against existing clients and against earlier rows in the same batch.
 * Strong (email or phone) matches are listed before name-only matches, then capped.
 */
export function classifyUhpImportRows(
  rows: Array<UhpImportRowInput>,
  existing: Array<UhpClientContact>
): Array<UhpImportRowClassification> {
  const existingKeys = existing.map((client) => ({ client, keys: contactKeys(client) }));
  const rowKeys = rows.map(contactKeys);

  return rows.map((row, index) => {
    const keys = rowKeys[index] as ContactKeys;
    const strong: Array<UhpClientContact> = [];
    const nameOnly: Array<UhpClientContact> = [];
    for (const candidate of existingKeys) {
      if (sharesStrongKey(keys, candidate.keys)) strong.push(candidate.client);
      else if (keys.name === candidate.keys.name) nameOnly.push(candidate.client);
    }

    let batchDuplicateOf: string | null = null;
    for (let earlier = 0; earlier < index; earlier += 1) {
      if (sharesAnyKey(keys, rowKeys[earlier] as ContactKeys)) {
        batchDuplicateOf = (rows[earlier] as UhpImportRowInput).clientKey;
        break;
      }
    }

    return {
      clientKey: row.clientKey,
      strength: strong.length ? 'strong' : nameOnly.length ? 'name' : null,
      matches: [...strong, ...nameOnly].slice(0, UHP_IMPORT_MAX_MATCHES),
      batchDuplicateOf,
    };
  });
}

export type UhpFillBlankField = 'phone' | 'email';

export type UhpFillBlankPatch = {
  patch: { phone?: string; email?: string };
  filledFields: Array<UhpFillBlankField>;
  keptExisting: Array<UhpFillBlankField>;
};

const FIELD_KEY: Record<UhpFillBlankField, (value: string) => string> = {
  // A phone with too few digits has no key; compare its trimmed text instead.
  phone: (value) => uhpPhoneKey(value) ?? value.trim(),
  email: (value) => uhpEmailKey(value) ?? '',
};

/**
 * "Update existing" never overwrites: it fills only fields that are blank on the existing
 * client, and reports fields where both sides are set but differ.
 */
export function buildUhpFillBlankPatch(
  existing: { phone: string | null; email: string | null },
  incoming: { phone?: string | null | undefined; email?: string | null | undefined }
): UhpFillBlankPatch {
  const result: UhpFillBlankPatch = { patch: {}, filledFields: [], keptExisting: [] };
  for (const field of ['phone', 'email'] as const) {
    // Blank means null, undefined or whitespace only.
    const current = existing[field]?.trim();
    const next = incoming[field]?.trim();
    if (!next) continue;
    if (!current) {
      result.patch[field] = next;
      result.filledFields.push(field);
    } else if (FIELD_KEY[field](current) !== FIELD_KEY[field](next)) {
      result.keptExisting.push(field);
    }
  }
  return result;
}
