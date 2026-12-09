import 'server-only';

import { isUtf8 } from 'node:buffer';
import {
  UHP_IMPORT_SHEET_ERRORS,
  UHP_IMPORT_SHEET_MAX_CELL_TEXT,
  UHP_IMPORT_SHEET_MAX_ROW_CELLS,
  type UhpImportSheetResult,
  cleanUhpImportText,
  readUhpImportSheetRows,
} from '@/lib/uhp-import';

/**
 * CSV parsing for the Outreach Tracker import (plan §13.8: CSV only). The upload is decoded as
 * fatal UTF-8 and tokenized in chunks, one row at a time, so every allocation is bounded by a
 * fixed limit or by the 51-row read, never by the file size alone.
 *
 * Expected failures throw `UhpSheetError`, whose message is fixed and never echoes file content.
 */

export class UhpSheetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UhpSheetError';
  }
}

const unreadable = () => new UhpSheetError(UHP_IMPORT_SHEET_ERRORS.unreadable);

/** A zip local file header: an Excel file renamed to `.csv`, which is refused. */
export function hasZipSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

/** The content must be CSV text: not a zip, and valid UTF-8. Checked without decoding. */
export function uhpSheetContentMatches(bytes: Uint8Array): boolean {
  return !hasZipSignature(bytes) && isUtf8(bytes);
}

// ===========================================================================
// CSV: decoded and tokenized in chunks, one row at a time, stopping at contact 51.
// ===========================================================================

const CSV_CHUNK = 64 * 1024;

/**
 * The quoting rules of `parseCsv` (RFC 4180: `""` inside quotes is a quote; `,`, CR, LF and
 * CRLF end fields and rows outside quotes), fed in pieces. A field past 10,000 characters or
 * a row past 16,384 cells is refused.
 */
const CSV_BREAKS = new Set([',', '\n', '\r']);

class CsvTokenizer {
  private field = '';
  private row: Array<string> = [];
  private quoted = false;
  /** A CR ended the last row; a following LF belongs to it. */
  private afterCarriageReturn = false;
  /** A `"` closed a quoted field at the end of a chunk; a `"` starting the next is an escape. */
  private quoteAtChunkEnd = false;

  *feed(text: string): Generator<Array<string>> {
    for (let index = this.resume(text); index < text.length; index += 1) {
      const char = text[index] as string;
      if (this.lineFeedAfterCarriageReturn(char)) continue;
      if (char === '"') {
        if (this.quote(text, index)) index += 1;
      } else if (this.endsRow(char)) {
        yield this.endRow();
      }
    }
  }

  private lineFeedAfterCarriageReturn(char: string): boolean {
    const after = this.afterCarriageReturn;
    this.afterCarriageReturn = false;
    return after && char === '\n';
  }

  /** Takes one character other than `"`; returns true when it ends the row. */
  private endsRow(char: string): boolean {
    if (this.quoted || !CSV_BREAKS.has(char)) {
      this.append(char);
      return false;
    }
    if (char === ',') {
      this.endField();
      return false;
    }
    this.afterCarriageReturn = char === '\r';
    return true;
  }

  /** Returns where to start in a new chunk, after settling a quote left at the last one's end. */
  private resume(text: string): number {
    if (!(this.quoteAtChunkEnd && text)) return 0;
    this.quoteAtChunkEnd = false;
    if (text[0] !== '"') return 0;
    this.quoted = true;
    this.append('"');
    return 1;
  }

  /** Returns true when the next character was consumed as an escaped quote. */
  private quote(text: string, index: number): boolean {
    if (!this.quoted) {
      this.quoted = true;
      return false;
    }
    if (text[index + 1] === '"') {
      this.append('"');
      return true;
    }
    this.quoted = false;
    this.quoteAtChunkEnd = index + 1 === text.length;
    return false;
  }

  /** A field past 10,000 characters is refused as it is read. */
  private append(char: string): void {
    if (this.field.length >= UHP_IMPORT_SHEET_MAX_CELL_TEXT) throw unreadable();
    this.field += char;
  }

  private endField(): void {
    if (this.row.length + 1 >= UHP_IMPORT_SHEET_MAX_ROW_CELLS) throw unreadable();
    this.row.push(this.field);
    this.field = '';
  }

  private endRow(): Array<string> {
    this.row.push(this.field);
    const row = this.row.map(cleanUhpImportText);
    this.row = [];
    this.field = '';
    return row;
  }

  *end(): Generator<Array<string>> {
    if (this.quoted) throw unreadable();
    if (this.row.length || this.field) yield this.endRow();
  }
}

function decodeChunk(decoder: TextDecoder, chunk?: Uint8Array): string {
  try {
    return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
  } catch {
    throw new UhpSheetError(UHP_IMPORT_SHEET_ERRORS.wrongType);
  }
}

/** Rows of cleaned cells, produced lazily: the consumer stops at contact 51. */
function* csvRows(bytes: Buffer): Generator<Array<string>> {
  if (hasZipSignature(bytes)) throw new UhpSheetError(UHP_IMPORT_SHEET_ERRORS.wrongType);
  // Fatal UTF-8; the decoder drops a leading BOM.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const tokenizer = new CsvTokenizer();
  for (let offset = 0; offset < bytes.length; offset += CSV_CHUNK) {
    yield* tokenizer.feed(decodeChunk(decoder, bytes.subarray(offset, offset + CSV_CHUNK)));
  }
  yield* tokenizer.feed(decodeChunk(decoder));
  yield* tokenizer.end();
}

/**
 * Parses one CSV file into review rows. Expected failures come back as `{ ok: false, error }`
 * with a fixed message; anything else throws for the route to log by `error.name` only.
 */
export async function parseUhpSpreadsheet(input: { bytes: Buffer }): Promise<UhpImportSheetResult> {
  try {
    return readUhpImportSheetRows(csvRows(input.bytes));
  } catch (error) {
    if (error instanceof UhpSheetError) return { ok: false, error: error.message };
    throw error;
  }
}
