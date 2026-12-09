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
// Spreadsheet import, CSV only (plan §13.8). Pure: the browser imports this file.
// ---------------------------------------------------------------------------

export const UHP_IMPORT_SHEET_MAX_BYTES = 5 * 1024 * 1024;
/** Each returned value is cut to this length to bound the response. */
export const UHP_IMPORT_SHEET_MAX_VALUE_LENGTH = 1000;
/** Characters per CSV field while reading; a longer field makes the file unreadable. */
export const UHP_IMPORT_SHEET_MAX_CELL_TEXT = 10_000;
/** The header row may use columns 1-200 only. */
export const UHP_IMPORT_SHEET_MAX_HEADER_COLUMNS = 200;
/** Fields in any one CSV row. */
export const UHP_IMPORT_SHEET_MAX_ROW_CELLS = 16_384;
const MAX_IGNORED_COLUMNS = 20;
const MAX_IGNORED_COLUMN_LENGTH = 100;

export const UHP_IMPORT_SHEET_ERRORS = {
  wrongType: 'Use a CSV file. In your spreadsheet app, save the sheet as CSV and try again.',
  oneFile: 'Upload one CSV file.',
  empty: 'The file is empty.',
  tooLarge: 'The file must be 5 MB or smaller.',
  unreadable: 'Could not read this file. Save the sheet as CSV (UTF-8) and try again.',
  tooManyColumns: `The header row has more than ${UHP_IMPORT_SHEET_MAX_HEADER_COLUMNS} columns. Remove the extra columns and try again.`,
  noNameColumn: 'No name column found. Use a header such as Name, Phone, Email.',
  tooManyRows: `This file has more than ${UHP_IMPORT_MAX_ROWS} contacts. Split it and import each part.`,
  noContacts: 'No contacts found in this file.',
} as const;

/** MIME types browsers report for a `.csv` file (Windows reports the Excel type); empty too. */
const CSV_MIME_TYPES: ReadonlyArray<string> = [
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'text/plain',
  '',
];

/**
 * Only a `.csv` file (extension case-insensitive) whose browser-reported MIME type fits it.
 * Checked on the file in the browser and on the file or its staged reference on the server.
 */
export function isUhpImportCsvFile(fileName: string, mimeType: string): boolean {
  return /\.csv$/i.test(fileName) && CSV_MIME_TYPES.includes(mimeType.trim().toLowerCase());
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this strips.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/g;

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

/** Column indexes (0-based) for each field: one name column, or a first + last name pair. */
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

/** The columns a layout reads (0-based). */
function mappedColumns(
  layout: Pick<UhpImportSheetLayout, 'name' | 'phone' | 'email'>
): Array<number> {
  return [...layout.name, layout.phone, layout.email].filter(
    (index): index is number => index !== null
  );
}

/**
 * Maps a header row of cleaned cells (at most 200, see `UHP_IMPORT_SHEET_MAX_HEADER_COLUMNS`).
 * The first column matching a field wins; every other non-empty header is returned as ignored.
 * Null when there is no name column (nor a first + last name pair).
 */
export function mapUhpImportSheetHeader(
  headers: ReadonlyArray<string>
): UhpImportSheetLayout | null {
  const found = firstMatches(headers);
  const name = nameColumns(found);
  if (!name) return null;
  const phone = found.get('phone') ?? null;
  const email = found.get('email') ?? null;
  const layout = { name, phone, email };
  const used = new Set(mappedColumns(layout));
  const ignoredColumns = headers
    .filter((header, index) => header && !used.has(index))
    .slice(0, MAX_IGNORED_COLUMNS)
    .map((header) => header.slice(0, MAX_IGNORED_COLUMN_LENGTH));
  return {
    ...layout,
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

/** A data row's fields from its cleaned mapped cells; first + last names join with a space. */
function rowFromCells(
  layout: UhpImportSheetLayout,
  cellAt: (index: number) => string
): UhpImportSheetRow {
  const at = (index: number | null) => (index === null ? '' : cellAt(index));
  return {
    name: cleanUhpImportText(layout.name.map(at).filter(Boolean).join(' ')),
    phone: at(layout.phone),
    email: at(layout.email),
  };
}

function lastNonBlank(cells: ReadonlyArray<string>): number {
  for (let index = cells.length - 1; index >= 0; index -= 1) if (cells[index]) return index;
  return -1;
}

type RowsState = {
  layout: UhpImportSheetLayout | null;
  rows: Array<UhpImportSheetRow>;
  skippedBlankRows: number;
};

/** Handles one cleaned row; returns an error to stop the read. */
function takeRow(state: RowsState, cells: ReadonlyArray<string>): string | null {
  const last = lastNonBlank(cells);
  if (last < 0) return null;
  if (!state.layout) {
    if (last >= UHP_IMPORT_SHEET_MAX_HEADER_COLUMNS) return UHP_IMPORT_SHEET_ERRORS.tooManyColumns;
    state.layout = mapUhpImportSheetHeader(cells);
    return state.layout ? null : UHP_IMPORT_SHEET_ERRORS.noNameColumn;
  }
  // A row with other data but no name, phone or email is skipped and counted; a row past the
  // 50th contact ends the read with the row-limit error.
  const row = rowFromCells(state.layout, (index) => cells[index] ?? '');
  if (!(row.name || row.phone || row.email)) {
    state.skippedBlankRows += 1;
    return null;
  }
  if (state.rows.length >= UHP_IMPORT_MAX_ROWS) return UHP_IMPORT_SHEET_ERRORS.tooManyRows;
  state.rows.push(row);
  return null;
}

/** The final result once every row is read. */
function finishSheet(
  layout: UhpImportSheetLayout | null,
  rows: Array<UhpImportSheetRow>,
  skippedBlankRows: number
): UhpImportSheetResult {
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

/**
 * Reads CSV rows of cleaned cells, consumed lazily. The first non-blank row is the header.
 * Rows that are entirely blank are ignored; rows with other data but no name, phone or email
 * are skipped and counted in `skippedBlankRows`. Rows with no name are kept so the grid can
 * ask for one. Reading stops at the 51st contact.
 */
export function readUhpImportSheetRows(
  source: Iterable<ReadonlyArray<string>>
): UhpImportSheetResult {
  const state: RowsState = { layout: null, rows: [], skippedBlankRows: 0 };
  for (const cells of source) {
    const error = takeRow(state, cells);
    if (error) return { ok: false, error };
  }
  return finishSheet(state.layout, state.rows, state.skippedBlankRows);
}
