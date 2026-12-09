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

// ---------------------------------------------------------------------------
// Spreadsheet import (plan §13.2 and §13.6). Pure: the browser imports this file.
// ---------------------------------------------------------------------------

export const UHP_IMPORT_SHEET_MAX_BYTES = 5 * 1024 * 1024;
export const UHP_IMPORT_SHEET_MAX_ZIP_ENTRIES = 200;
export const UHP_IMPORT_SHEET_MAX_INFLATED_BYTES = 10 * 1024 * 1024;
/** Each returned value is cut to this length to bound the response. */
export const UHP_IMPORT_SHEET_MAX_VALUE_LENGTH = 1000;
const MAX_IGNORED_COLUMNS = 20;
const MAX_IGNORED_COLUMN_LENGTH = 100;

export const UHP_IMPORT_SHEET_ERRORS = {
  wrongType: 'Use a CSV or XLSX file.',
  empty: 'The file is empty.',
  tooLarge: 'The file must be 5 MB or smaller.',
  unreadable: 'Could not read this file. Check that it is a CSV or XLSX file and try again.',
  tooComplex: 'This workbook is too complex to read. Save it as CSV and try again.',
  noNameColumn: 'No name column found. Use a header such as Name, Phone, Email.',
  tooManyRows: `This file has more than ${UHP_IMPORT_MAX_ROWS} contacts. Split it and import each part.`,
  noContacts: 'No contacts found in this file.',
} as const;

export type UhpImportSheetKind = 'csv' | 'xlsx';

const SHEET_MIME_TYPES: Record<UhpImportSheetKind, ReadonlyArray<string>> = {
  csv: ['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain', ''],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ''],
};

/** The extension (case-insensitive) picks the parser: `.csv` or `.xlsx` only. */
export function uhpImportSheetKind(fileName: string): UhpImportSheetKind | null {
  const match = /\.(csv|xlsx)$/i.exec(fileName);
  return match ? (match[1]?.toLowerCase() as UhpImportSheetKind) : null;
}

/** The browser-reported MIME type must fit the extension; empty is allowed for both. */
export function isUhpImportSheetMimeAllowed(kind: UhpImportSheetKind, mimeType: string): boolean {
  return SHEET_MIME_TYPES[kind].includes(mimeType.trim().toLowerCase());
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this strips.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;
const BIDI_CONTROLS = /[‪-‮⁦-⁩]/g;

/**
 * Cell text as stored: control characters become a space, bidi controls are dropped, runs of
 * spaces collapse, and the ends are trimmed. Nothing else is stripped (`+ = - @` stay).
 */
export function cleanUhpImportText(value: string): string {
  return value
    .replace(CONTROL_CHARACTERS, ' ')
    .replace(BIDI_CONTROLS, '')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, UHP_IMPORT_SHEET_MAX_VALUE_LENGTH);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * `exceljs` never applies number formats. A format of only zeros pads to its length, so a
 * mobile stored as a number keeps its leading 0; anything else is `String(n)`, never an exponent.
 */
export function uhpImportNumberText(value: number, numFmt?: string | null): string {
  if (!Number.isFinite(value)) return '';
  const text = String(value);
  if (/e/i.test(text)) return '';
  if (numFmt && /^0+$/.test(numFmt) && Number.isSafeInteger(value) && value >= 0) {
    return text.padStart(numFmt.length, '0');
  }
  return text;
}

function dateText(value: Date): string {
  return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
}

function richText(value: unknown): string | null {
  if (!(isObject(value) && Array.isArray(value.richText))) return null;
  return value.richText
    .map((run: unknown) => (isObject(run) && typeof run.text === 'string' ? run.text : ''))
    .join('');
}

function objectCellText(value: Record<string, unknown>, numFmt?: string | null): string {
  const rich = richText(value);
  if (rich !== null) return rich;
  // A formula gives its cached result only, read by the same rules; never the formula text.
  if ('formula' in value || 'sharedFormula' in value) {
    return 'result' in value ? rawCellText(value.result, numFmt) : '';
  }
  // A hyperlink gives its text, never the link.
  if ('hyperlink' in value) return rawCellText(value.text, numFmt);
  // Errors (`{ error }`) and anything unknown are blank.
  return '';
}

function rawCellText(value: unknown, numFmt?: string | null): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return uhpImportNumberText(value, numFmt);
  if (value instanceof Date) return dateText(value);
  if (isObject(value)) return objectCellText(value, numFmt);
  // Booleans, null and undefined are blank.
  return '';
}

/** An `exceljs` cell value as text (plan §13.6). Never evaluates anything. */
export function uhpImportCellText(value: unknown, numFmt?: string | null): string {
  return cleanUhpImportText(rawCellText(value, numFmt));
}

type SheetField = 'name' | 'phone' | 'email' | 'firstName' | 'lastName';

const HEADER_ALIASES: Record<SheetField, ReadonlyArray<string>> = {
  name: ['name', 'full name', 'contact name', 'client', 'client name'],
  phone: ['phone', 'mobile', 'number', 'phone number', 'contact number', 'mobile number'],
  email: ['email', 'e mail', 'email address'],
  firstName: ['first name'],
  lastName: ['last name', 'surname'],
};

/** Case-insensitive, trimmed, with whitespace, `_`, `-` and `.` collapsed to one space. */
export function normalizeUhpImportHeader(header: string): string {
  return header
    .toLowerCase()
    .replace(/[\s_.-]+/g, ' ')
    .trim();
}

// Compared without the collapsed separators, so `E-mail_Address` matches `email address`.
const compactHeader = (header: string) => normalizeUhpImportHeader(header).replace(/ /g, '');

const ALIAS_FIELD = new Map<string, SheetField>(
  (Object.keys(HEADER_ALIASES) as Array<SheetField>).flatMap((field) =>
    HEADER_ALIASES[field].map((alias): [string, SheetField] => [compactHeader(alias), field])
  )
);

function headerField(header: string): SheetField | null {
  return ALIAS_FIELD.get(compactHeader(header)) ?? null;
}

export type UhpImportSheetColumns = { name: string; phone: string | null; email: string | null };

/** Column indexes for each field: one name column, or a first name + last name pair. */
export type UhpImportSheetLayout = {
  name: ReadonlyArray<number>;
  phone: number | null;
  email: number | null;
  columns: UhpImportSheetColumns;
  ignoredColumns: Array<string>;
};

function firstMatches(headers: ReadonlyArray<string>): Map<SheetField, number> {
  const found = new Map<SheetField, number>();
  headers.forEach((header, index) => {
    const field = header ? headerField(header) : null;
    if (field && !found.has(field)) found.set(field, index);
  });
  return found;
}

function nameColumns(found: Map<SheetField, number>): Array<number> | null {
  const name = found.get('name');
  if (name !== undefined) return [name];
  const first = found.get('firstName');
  const last = found.get('lastName');
  return first !== undefined && last !== undefined ? [first, last] : null;
}

/**
 * Maps a header row. The first column matching a field wins; every other non-empty header is
 * returned as ignored. Null when there is no name column (nor a first + last name pair).
 */
export function mapUhpImportSheetHeader(
  headers: ReadonlyArray<string>
): UhpImportSheetLayout | null {
  const found = firstMatches(headers);
  const name = nameColumns(found);
  if (!name) return null;
  const phone = found.get('phone') ?? null;
  const email = found.get('email') ?? null;
  const used = new Set<number>([...name, ...(phone === null ? [] : [phone])]);
  if (email !== null) used.add(email);
  const ignoredColumns = headers
    .filter((header, index) => header && !used.has(index))
    .slice(0, MAX_IGNORED_COLUMNS)
    .map((header) => header.slice(0, MAX_IGNORED_COLUMN_LENGTH));
  return {
    name,
    phone,
    email,
    columns: {
      name: name.map((index) => headers[index] ?? '').join(' + '),
      phone: phone === null ? null : (headers[phone] ?? null),
      email: email === null ? null : (headers[email] ?? null),
    },
    ignoredColumns,
  };
}

export type UhpImportSheetRow = { name: string; phone: string; email: string };

export type UhpImportSheetData = {
  rows: Array<UhpImportSheetRow>;
  columns: UhpImportSheetColumns;
  ignoredColumns: Array<string>;
  skippedBlankRows: number;
};

export type UhpImportSheetResult =
  | { ok: true; data: UhpImportSheetData }
  | { ok: false; error: string };

function rowFromCells(layout: UhpImportSheetLayout, cells: ReadonlyArray<string>) {
  const at = (index: number | null) => (index === null ? '' : (cells[index] ?? ''));
  return {
    name: cleanUhpImportText(layout.name.map(at).filter(Boolean).join(' ')),
    phone: at(layout.phone),
    email: at(layout.email),
  };
}

const isBlankCells = (cells: ReadonlyArray<string>) => cells.every((cell) => !cell);

/**
 * Reads cleaned cell text rows (from CSV or the first worksheet). The first non-blank row is
 * the header. Rows that are entirely blank are ignored; rows with other data but no name,
 * phone or email are skipped and counted in `skippedBlankRows` (plan §13.6). Rows with no
 * name are kept so the grid can ask for one. Iteration stops at contact 51.
 */
export function readUhpImportSheetRows(
  source: Iterable<ReadonlyArray<string>>
): UhpImportSheetResult {
  let layout: UhpImportSheetLayout | null = null;
  const rows: Array<UhpImportSheetRow> = [];
  let skippedBlankRows = 0;
  for (const cells of source) {
    if (isBlankCells(cells)) continue;
    if (!layout) {
      layout = mapUhpImportSheetHeader(cells);
      if (!layout) return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.noNameColumn };
      continue;
    }
    const row = rowFromCells(layout, cells);
    if (!(row.name || row.phone || row.email)) {
      skippedBlankRows += 1;
      continue;
    }
    if (rows.length >= UHP_IMPORT_MAX_ROWS) {
      return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.tooManyRows };
    }
    rows.push(row);
  }
  if (!(layout && rows.length)) return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.noContacts };
  return {
    ok: true,
    data: {
      rows,
      columns: layout.columns,
      ignoredColumns: layout.ignoredColumns,
      skippedBlankRows,
    },
  };
}
