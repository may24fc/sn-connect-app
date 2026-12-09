import 'server-only';

import { inflateRawSync } from 'node:zlib';
import { parseCsv } from '@/lib/finance/csv';
import {
  UHP_IMPORT_SHEET_ERRORS,
  UHP_IMPORT_SHEET_MAX_INFLATED_BYTES,
  UHP_IMPORT_SHEET_MAX_ZIP_ENTRIES,
  type UhpImportSheetKind,
  type UhpImportSheetResult,
  cleanUhpImportText,
  readUhpImportSheetRows,
  uhpImportCellText,
} from '@/lib/uhp-import';
import ExcelJS from 'exceljs';

/**
 * Spreadsheet parsing for the Outreach Tracker import (plan §13.2, §13.6). XLSX bytes reach
 * `exceljs` only after a preflight that bounds everything `xlsx.load` allocates: the zip is
 * walked exactly as JSZip reads it, every entry is actually inflated against one budget, XML
 * parts are screened, and worksheet structures that `exceljs` expands cell by cell are capped.
 *
 * Errors are thrown as `UhpSheetError` with a fixed, user-facing message that never echoes
 * file content.
 */

export class UhpSheetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UhpSheetError';
  }
}

const unreadable = () => new UhpSheetError(UHP_IMPORT_SHEET_ERRORS.unreadable);
const tooComplex = () => new UhpSheetError(UHP_IMPORT_SHEET_ERRORS.tooComplex);

const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const EOCD_SIZE = 22;
const ZIP64_LOCATOR_SIZE = 20;
const MAX_ZIP_COMMENT = 0xffff;
const ENCRYPTED_FLAGS = 0x0001 | 0x0040;

/** XLSX starts with a local file header; CSV must not. */
export function hasZipSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

/** Fatal UTF-8 decoding, leading BOM stripped; null when the bytes are not valid UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

/** The content must agree with the extension (plan §13.2). */
export function uhpSheetContentMatches(kind: UhpImportSheetKind, bytes: Uint8Array): boolean {
  if (kind === 'xlsx') return hasZipSignature(bytes);
  return !hasZipSignature(bytes) && decodeUtf8(bytes) !== null;
}

// ---------------------------------------------------------------------------
// Zip walk
// ---------------------------------------------------------------------------

type ZipEntry = {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  data: number;
};

function readU16(bytes: Buffer, offset: number): number {
  if (offset + 2 > bytes.length) throw unreadable();
  return bytes.readUInt16LE(offset);
}

function readU32(bytes: Buffer, offset: number): number {
  if (offset + 4 > bytes.length) throw unreadable();
  return bytes.readUInt32LE(offset);
}

/** The last end-of-central-directory signature, as JSZip finds it. */
function findEocd(bytes: Buffer): number {
  if (bytes.length < EOCD_SIZE) throw unreadable();
  const stop = Math.max(0, bytes.length - EOCD_SIZE - MAX_ZIP_COMMENT);
  for (let offset = bytes.length - EOCD_SIZE; offset >= stop; offset -= 1) {
    if (bytes.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) return offset;
  }
  throw unreadable();
}

type CentralDirectory = { offset: number; count: number; end: number };

function readEocd(bytes: Buffer): CentralDirectory {
  const eocd = findEocd(bytes);
  const disk = readU16(bytes, eocd + 4);
  const cdDisk = readU16(bytes, eocd + 6);
  const onDisk = readU16(bytes, eocd + 8);
  const count = readU16(bytes, eocd + 10);
  const size = readU32(bytes, eocd + 12);
  const offset = readU32(bytes, eocd + 16);
  const comment = readU16(bytes, eocd + 20);
  const zip64Locator =
    eocd >= ZIP64_LOCATOR_SIZE &&
    bytes.readUInt32LE(eocd - ZIP64_LOCATOR_SIZE) === ZIP64_LOCATOR_SIGNATURE;
  if ([onDisk, count].includes(0xffff) || [size, offset].includes(0xffffffff) || zip64Locator) {
    throw unreadable();
  }
  // Single disk; the record and its comment end exactly at EOF; the directory ends at the record.
  if (disk !== 0 || cdDisk !== 0 || onDisk !== count) throw unreadable();
  if (eocd + EOCD_SIZE + comment !== bytes.length || offset + size !== eocd) throw unreadable();
  if (count === 0 || count > UHP_IMPORT_SHEET_MAX_ZIP_ENTRIES) throw unreadable();
  return { offset, count, end: eocd };
}

function hasZip64Extra(bytes: Buffer, start: number, length: number): boolean {
  let offset = start;
  const end = start + length;
  while (offset + 4 <= end) {
    if (readU16(bytes, offset) === 0x0001) return true;
    offset += 4 + readU16(bytes, offset + 2);
  }
  return false;
}

type CentralEntry = {
  name: Buffer;
  flags: number;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
};

function readCentralEntry(bytes: Buffer, offset: number): { entry: CentralEntry; next: number } {
  if (readU32(bytes, offset) !== ZIP_CENTRAL_SIGNATURE) throw unreadable();
  const flags = readU16(bytes, offset + 8);
  const method = readU16(bytes, offset + 10);
  const compressedSize = readU32(bytes, offset + 20);
  const size = readU32(bytes, offset + 24);
  const nameLength = readU16(bytes, offset + 28);
  const extraLength = readU16(bytes, offset + 30);
  const commentLength = readU16(bytes, offset + 32);
  const disk = readU16(bytes, offset + 34);
  const localOffset = readU32(bytes, offset + 42);
  const nameStart = offset + 46;
  const next = nameStart + nameLength + extraLength + commentLength;
  if (next > bytes.length) throw unreadable();
  if ([compressedSize, size, localOffset].includes(0xffffffff) || disk !== 0) throw unreadable();
  if (hasZip64Extra(bytes, nameStart + nameLength, extraLength)) throw unreadable();
  if (flags & ENCRYPTED_FLAGS || (method !== 0 && method !== 8)) throw unreadable();
  const name = bytes.subarray(nameStart, nameStart + nameLength);
  return { entry: { name, flags, method, compressedSize, size, localOffset }, next };
}

/** The local header must match its central entry; returns where the entry's data starts. */
function localDataStart(bytes: Buffer, entry: CentralEntry, cdOffset: number): number {
  const offset = entry.localOffset;
  if (readU32(bytes, offset) !== ZIP_LOCAL_SIGNATURE) throw unreadable();
  const flags = readU16(bytes, offset + 6);
  const method = readU16(bytes, offset + 8);
  const nameLength = readU16(bytes, offset + 26);
  const extraLength = readU16(bytes, offset + 28);
  const nameStart = offset + 30;
  const name = bytes.subarray(nameStart, nameStart + nameLength);
  if (flags !== entry.flags || method !== entry.method || !name.equals(entry.name)) {
    throw unreadable();
  }
  const data = nameStart + nameLength + extraLength;
  if (data + entry.compressedSize > cdOffset) throw unreadable();
  return data;
}

/** Walks the central directory exactly as JSZip does. */
function readZipEntries(bytes: Buffer): Array<ZipEntry> {
  const directory = readEocd(bytes);
  const entries: Array<ZipEntry> = [];
  let offset = directory.offset;
  for (let index = 0; index < directory.count; index += 1) {
    const { entry, next } = readCentralEntry(bytes, offset);
    entries.push({
      name: entry.name.toString('utf8'),
      method: entry.method,
      compressedSize: entry.compressedSize,
      size: entry.size,
      data: localDataStart(bytes, entry, directory.offset),
    });
    offset = next;
  }
  // The listed entries fill the directory exactly.
  if (offset !== directory.end) throw unreadable();
  return entries;
}

/**
 * Inflates an entry from its local data start, never trusting the declared size: output is
 * capped at the remaining budget, and must then equal the declared size exactly.
 */
function inflateEntry(bytes: Buffer, entry: ZipEntry, budget: number): Buffer {
  const raw = bytes.subarray(entry.data, entry.data + entry.compressedSize);
  let output: Buffer;
  if (entry.method === 0) {
    output = raw;
  } else {
    try {
      output = inflateRawSync(raw, { maxOutputLength: Math.max(1, budget) });
    } catch {
      // Over the budget (RangeError) or not valid deflate data.
      throw unreadable();
    }
  }
  if (output.length > budget || output.length !== entry.size) throw unreadable();
  return output;
}

// ---------------------------------------------------------------------------
// XML screening and structure caps
// ---------------------------------------------------------------------------

const MAX_COLUMN = 16384;
const MAX_ROW = 1048576;
const MAX_EXPANDED_CELLS = 10_000;
const MAX_MERGE_CELLS = 1000;

const isXmlPart = (name: string) => /\.(xml|rels)$/i.test(name);

/** No UTF-16 BOM, no NUL bytes, and no DOCTYPE or ENTITY declaration (defense in depth). */
function screenXmlPart(part: Buffer): void {
  const utf16Bom =
    part.length >= 2 &&
    ((part[0] === 0xff && part[1] === 0xfe) || (part[0] === 0xfe && part[1] === 0xff));
  if (utf16Bom || part.includes(0)) throw unreadable();
  if (/<!\s*(doctype|entity)/i.test(part.toString('latin1'))) throw unreadable();
}

type CellRef = { row: number | null; col: number | null };

function columnNumber(letters: string): number {
  let value = 0;
  for (const letter of letters.toUpperCase()) value = value * 26 + (letter.charCodeAt(0) - 64);
  return value;
}

/** `A1`, `$A$1`, `A` or `5`; null when the token is not an A1-style reference. */
function parseCellRef(token: string): CellRef | null {
  // Unbounded lengths, so an over-long reference is caught as out of bounds, not skipped.
  const match = /^\$?([A-Za-z]+)?\$?(\d+)?$/.exec(token);
  if (!(match && (match[1] || match[2]))) return null;
  return {
    col: match[1] ? columnNumber(match[1]) : null,
    row: match[2] ? Number(match[2]) : null,
  };
}

function inBounds(ref: CellRef): boolean {
  const colOk = ref.col === null || (ref.col >= 1 && ref.col <= MAX_COLUMN);
  const rowOk = ref.row === null || (ref.row >= 1 && ref.row <= MAX_ROW);
  return colOk && rowOk;
}

/** Cells covered by `A1:B2` or `A1`; null when the range cannot be bounded. */
function rangeArea(range: string): number | null {
  const [from, to, extra] = range.split(':');
  if (extra !== undefined || !from) return null;
  const start = parseCellRef(from);
  const end = parseCellRef(to ?? from);
  if (!(start?.row && start.col && end?.row && end.col)) return null;
  return (Math.abs(end.row - start.row) + 1) * (Math.abs(end.col - start.col) + 1);
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`).exec(tag);
  return match ? (match[1] ?? '') : null;
}

/** No reference past XFD1048576 in any `r`, `ref` or `sqref` attribute. */
function checkReferences(xml: string): void {
  for (const match of xml.matchAll(/\s(?:r|ref|sqref)\s*=\s*"([^"]*)"/g)) {
    for (const token of (match[1] ?? '').split(/[\s:]+/)) {
      const ref = token ? parseCellRef(token) : null;
      if (ref && !inBounds(ref)) throw tooComplex();
    }
  }
}

/** `exceljs` creates one Column per index up to `max`. */
function checkColumns(xml: string): void {
  for (const match of xml.matchAll(/<col\b[^>]*>/g)) {
    const min = Number(attribute(match[0], 'min') ?? 1);
    const max = Number(attribute(match[0], 'max') ?? min);
    if (!(Number.isInteger(min) && Number.isInteger(max))) throw tooComplex();
    if (min < 1 || max > MAX_COLUMN || min > max) throw tooComplex();
  }
}

type ExpansionTotals = { mergeArea: number; mergeCount: number; validationArea: number };

function areaOf(ranges: string): number {
  let total = 0;
  for (const range of ranges.split(/\s+/).filter(Boolean)) {
    const area = rangeArea(range);
    if (area === null) throw tooComplex();
    total += area;
  }
  return total;
}

/** Merges and data validations are expanded cell by cell when `exceljs` loads a sheet. */
function addExpansions(xml: string, totals: ExpansionTotals): void {
  for (const match of xml.matchAll(/<mergeCell\b[^>]*>/g)) {
    totals.mergeArea += areaOf(attribute(match[0], 'ref') ?? '');
    totals.mergeCount += 1;
  }
  for (const match of xml.matchAll(/<dataValidation\b[^>]*>/g)) {
    totals.validationArea += areaOf(attribute(match[0], 'sqref') ?? '');
  }
  if (
    totals.mergeArea > MAX_EXPANDED_CELLS ||
    totals.mergeCount > MAX_MERGE_CELLS ||
    totals.validationArea > MAX_EXPANDED_CELLS
  ) {
    throw tooComplex();
  }
}

/**
 * Bounds everything `xlsx.load` allocates, across the whole workbook: total inflated bytes,
 * XML screening, and the worksheet structures it expands (columns, merges, validations,
 * row and cell references). Throws `UhpSheetError`.
 */
export function preflightUhpXlsx(bytes: Buffer): void {
  let budget = UHP_IMPORT_SHEET_MAX_INFLATED_BYTES;
  const totals: ExpansionTotals = { mergeArea: 0, mergeCount: 0, validationArea: 0 };
  for (const entry of readZipEntries(bytes)) {
    const part = inflateEntry(bytes, entry, budget);
    budget -= part.length;
    if (!isXmlPart(entry.name)) continue;
    screenXmlPart(part);
    // Checked in every XML part, so a worksheet at any path is covered.
    const xml = part.toString('utf8');
    checkReferences(xml);
    checkColumns(xml);
    addExpansions(xml, totals);
  }
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** `parseCsv` drops fully blank lines, so those are never counted as skipped (plan §13.6). */
function csvRows(bytes: Uint8Array): Array<Array<string>> {
  const text = decodeUtf8(bytes);
  if (text === null || hasZipSignature(bytes)) {
    throw new UhpSheetError(UHP_IMPORT_SHEET_ERRORS.wrongType);
  }
  try {
    return parseCsv(text).map((row) => row.map(cleanUhpImportText));
  } catch {
    // An unclosed quoted field.
    throw unreadable();
  }
}

function rowCells(row: ExcelJS.Row): Array<string> {
  const cells: Array<string> = [];
  row.eachCell({ includeEmpty: false }, (cell, column) => {
    cells[column - 1] = uhpImportCellText(cell.value, cell.numFmt);
  });
  return Array.from(cells, (cell) => cell ?? '');
}

/** Rows of the first worksheet, produced lazily so reading stops at contact 51. */
function* worksheetRows(sheet: ExcelJS.Worksheet): Generator<Array<string>> {
  for (let number = 1; number <= sheet.rowCount; number += 1) {
    const row = sheet.findRow(number);
    if (row?.hasValues) yield rowCells(row);
  }
}

async function xlsxRows(bytes: Buffer): Promise<Generator<Array<string>>> {
  if (!hasZipSignature(bytes)) throw unreadable();
  preflightUhpXlsx(bytes);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(bytes as unknown as ExcelJS.Buffer);
  } catch {
    throw unreadable();
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) throw unreadable();
  return worksheetRows(sheet);
}

/**
 * Parses one CSV or XLSX file into review rows. Expected failures come back as
 * `{ ok: false, error }` with a fixed message; anything else throws for the route to log by
 * `error.name` only.
 */
export async function parseUhpSpreadsheet(input: {
  kind: UhpImportSheetKind;
  bytes: Buffer;
}): Promise<UhpImportSheetResult> {
  try {
    const rows = input.kind === 'csv' ? csvRows(input.bytes) : await xlsxRows(input.bytes);
    return readUhpImportSheetRows(rows);
  } catch (error) {
    if (error instanceof UhpSheetError) return { ok: false, error: error.message };
    throw error;
  }
}
