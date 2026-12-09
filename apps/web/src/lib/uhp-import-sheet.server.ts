import 'server-only';

import { isUtf8 } from 'node:buffer';
import { inflateRawSync } from 'node:zlib';
import {
  UHP_IMPORT_SHEET_ERRORS,
  UHP_IMPORT_SHEET_MAX_CELL_TEXT,
  UHP_IMPORT_SHEET_MAX_INFLATED_BYTES,
  UHP_IMPORT_SHEET_MAX_ROW_CELLS,
  UHP_IMPORT_SHEET_MAX_ZIP_ENTRIES,
  type UhpImportSheetKind,
  type UhpImportSheetLayout,
  type UhpImportSheetResult,
  type UhpImportSheetRow,
  cleanUhpImportText,
  decideUhpImportRow,
  finishUhpImportSheet,
  mapUhpImportSheetHeader,
  readUhpImportSheetRows,
  uhpImportHeaderTooWide,
  uhpImportMappedColumns,
  uhpImportNumberText,
  uhpImportRowFromCells,
} from '@/lib/uhp-import';

/**
 * Spreadsheet parsing for the Outreach Tracker import (plan §13.7). One reader sees the bytes:
 * no third-party parser touches the upload. XLSX goes through a strict zip walk and a small
 * SpreadsheetML reader that keeps only what the import needs; CSV is read incrementally. Every
 * allocation is bounded by a fixed limit or by the 51-row read, never by what the file declares.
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
const tooComplex = () => new UhpSheetError(UHP_IMPORT_SHEET_ERRORS.tooComplex);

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

/** The content must agree with the extension (plan §13.2). Checks UTF-8 without decoding. */
export function uhpSheetContentMatches(kind: UhpImportSheetKind, bytes: Uint8Array): boolean {
  if (kind === 'xlsx') return hasZipSignature(bytes);
  return !hasZipSignature(bytes) && isUtf8(bytes);
}

// ===========================================================================
// Zip: the central directory is authoritative; local headers must agree with it exactly.
// ===========================================================================

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const EOCD_SIZE = 22;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const MAX_ZIP_COMMENT = 0xffff;
/** Only the deflate option bits (1, 2) and the UTF-8 name bit (11) are allowed. */
const ALLOWED_FLAGS = 0x0002 | 0x0004 | 0x0800;
/** Zip64, Unicode path and Unicode comment extra fields. */
const FORBIDDEN_EXTRA_IDS = new Set([0x0001, 0x7075, 0x6375]);

type ZipEntry = {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  /** Set once the local header is checked: where the entry's data starts. */
  data: number;
};

function u16(bytes: Buffer, offset: number): number {
  if (offset < 0 || offset + 2 > bytes.length) throw unreadable();
  return bytes.readUInt16LE(offset);
}

function u32(bytes: Buffer, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.length) throw unreadable();
  return bytes.readUInt32LE(offset);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** The last end-of-central-directory signature. */
function findEocd(bytes: Buffer): number {
  if (bytes.length < EOCD_SIZE) throw unreadable();
  const stop = Math.max(0, bytes.length - EOCD_SIZE - MAX_ZIP_COMMENT);
  for (let offset = bytes.length - EOCD_SIZE; offset >= stop; offset -= 1) {
    if (bytes.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  throw unreadable();
}

type Directory = { offset: number; count: number; end: number };

function readEocd(bytes: Buffer): Directory {
  const eocd = findEocd(bytes);
  const disk = u16(bytes, eocd + 4);
  const cdDisk = u16(bytes, eocd + 6);
  const onDisk = u16(bytes, eocd + 8);
  const count = u16(bytes, eocd + 10);
  const size = u32(bytes, eocd + 12);
  const offset = u32(bytes, eocd + 16);
  const comment = u16(bytes, eocd + 20);
  const zip64Locator = eocd >= 20 && bytes.readUInt32LE(eocd - 20) === ZIP64_LOCATOR_SIGNATURE;
  if (onDisk === 0xffff || count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    throw unreadable();
  }
  // Single disk; the record and its comment end exactly at EOF; the directory ends at it.
  const singleDisk = disk === 0 && cdDisk === 0 && onDisk === count;
  if (zip64Locator || !singleDisk || eocd + EOCD_SIZE + comment !== bytes.length) {
    throw unreadable();
  }
  if (offset + size !== eocd) throw unreadable();
  if (count === 0 || count > UHP_IMPORT_SHEET_MAX_ZIP_ENTRIES) throw unreadable();
  return { offset, count, end: eocd };
}

/** Extra fields must tile their block exactly, and none may be zip64 or a Unicode override. */
function checkExtraFields(bytes: Buffer, start: number, length: number): void {
  let offset = start;
  const end = start + length;
  while (offset < end) {
    if (offset + 4 > end) throw unreadable();
    if (FORBIDDEN_EXTRA_IDS.has(u16(bytes, offset))) throw unreadable();
    offset += 4 + u16(bytes, offset + 2);
  }
  if (offset !== end) throw unreadable();
}

/** Printable ASCII only, relative, `/`-separated, with no `.`, `..` or empty segments. */
function entryName(raw: Buffer): string {
  if (raw.length === 0 || raw.some((byte) => byte < 0x20 || byte > 0x7e)) throw unreadable();
  const name = raw.toString('latin1');
  if (name.startsWith('/') || name.includes('\\')) throw unreadable();
  const path = name.endsWith('/') ? name.slice(0, -1) : name;
  if (path.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    throw unreadable();
  }
  return name;
}

/** Names that are equal after case-folding and `/` normalization collide. */
const collisionKey = (name: string) => name.toLowerCase().replace(/\/+$/, '');

function readCentralEntry(bytes: Buffer, offset: number): { entry: ZipEntry; next: number } {
  if (u32(bytes, offset) !== CENTRAL_SIGNATURE) throw unreadable();
  const flags = u16(bytes, offset + 8);
  const method = u16(bytes, offset + 10);
  const crc = u32(bytes, offset + 16);
  const compressedSize = u32(bytes, offset + 20);
  const size = u32(bytes, offset + 24);
  const nameLength = u16(bytes, offset + 28);
  const extraLength = u16(bytes, offset + 30);
  const commentLength = u16(bytes, offset + 32);
  const localOffset = u32(bytes, offset + 42);
  const nameStart = offset + CENTRAL_HEADER_SIZE;
  const next = nameStart + nameLength + extraLength + commentLength;
  if (next > bytes.length || u16(bytes, offset + 34) !== 0) throw unreadable();
  // Encryption, data descriptors (bit 3) and anything unknown are refused outright.
  if (flags & ~ALLOWED_FLAGS || (method !== 0 && method !== 8)) throw unreadable();
  if ([compressedSize, size, localOffset].includes(0xffffffff)) throw unreadable();
  checkExtraFields(bytes, nameStart + nameLength, extraLength);
  const name = entryName(bytes.subarray(nameStart, nameStart + nameLength));
  const entry = { name, flags, method, crc, compressedSize, size, localOffset, data: -1 };
  return { entry, next };
}

/** The local header must repeat its central entry exactly; returns where its data ends. */
function checkLocalHeader(bytes: Buffer, entry: ZipEntry): number {
  const offset = entry.localOffset;
  if (u32(bytes, offset) !== LOCAL_SIGNATURE) throw unreadable();
  const nameLength = u16(bytes, offset + 26);
  const extraLength = u16(bytes, offset + 28);
  const nameStart = offset + LOCAL_HEADER_SIZE;
  const same =
    u16(bytes, offset + 6) === entry.flags &&
    u16(bytes, offset + 8) === entry.method &&
    u32(bytes, offset + 14) === entry.crc &&
    u32(bytes, offset + 18) === entry.compressedSize &&
    u32(bytes, offset + 22) === entry.size &&
    nameLength === entry.name.length &&
    bytes.toString('latin1', nameStart, nameStart + nameLength) === entry.name;
  if (!same) throw unreadable();
  checkExtraFields(bytes, nameStart + nameLength, extraLength);
  entry.data = nameStart + nameLength + extraLength;
  return entry.data + entry.compressedSize;
}

/**
 * Walks the central directory. Names must be unique after normalization, and the local records
 * must tile the file from offset 0 to the directory, in directory order. The entry count and
 * the declared total size are checked before anything is inflated.
 */
function readZip(bytes: Buffer): Map<string, ZipEntry> {
  const directory = readEocd(bytes);
  const entries = new Map<string, ZipEntry>();
  const keys = new Set<string>();
  let offset = directory.offset;
  let expectedLocal = 0;
  let declared = 0;
  for (let index = 0; index < directory.count; index += 1) {
    const { entry, next } = readCentralEntry(bytes, offset);
    const key = collisionKey(entry.name);
    if (keys.has(key) || entry.localOffset !== expectedLocal) throw unreadable();
    keys.add(key);
    expectedLocal = checkLocalHeader(bytes, entry);
    declared += entry.size;
    entries.set(entry.name, entry);
    offset = next;
  }
  if (offset !== directory.end || expectedLocal !== directory.offset) throw unreadable();
  if (declared > UHP_IMPORT_SHEET_MAX_INFLATED_BYTES) throw unreadable();
  return entries;
}

/** Inflates one entry, capped at its declared size, which it must match exactly, CRC included. */
function inflateEntry(bytes: Buffer, entry: ZipEntry): Buffer {
  const raw = bytes.subarray(entry.data, entry.data + entry.compressedSize);
  let output: Buffer = raw;
  if (entry.method === 8) {
    try {
      output = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) });
    } catch {
      throw unreadable();
    }
  }
  if (output.length !== entry.size || crc32(output) !== entry.crc) throw unreadable();
  return output;
}

/** An XML part as text: UTF-8 only, no UTF-16 BOM and no NUL bytes; a UTF-8 BOM is dropped. */
function xmlPart(bytes: Buffer, entry: ZipEntry): string {
  const part = inflateEntry(bytes, entry);
  const utf16Bom =
    part.length >= 2 &&
    ((part[0] === 0xff && part[1] === 0xfe) || (part[0] === 0xfe && part[1] === 0xff));
  if (utf16Bom || part.includes(0) || !isUtf8(part)) throw unreadable();
  return new TextDecoder('utf-8').decode(part);
}

// ===========================================================================
// XML: a strict tokenizer. One attribute path for both quote styles; no DTDs.
// ===========================================================================

type XmlAttributes = ReadonlyMap<string, string>;
type XmlEvent =
  | { kind: 'open'; name: string; parent: string | null; attrs: XmlAttributes }
  | { kind: 'close'; name: string }
  | { kind: 'text'; text: string };

const NO_ATTRIBUTES: XmlAttributes = new Map();
const NAME = /[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?/y;
const WHITESPACE = /[ \t\r\n]*/y;
const ENTITY = /&(lt|gt|amp|quot|apos|#[0-9]{1,7}|#x[0-9A-Fa-f]{1,6});/y;
const PREDEFINED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const MAX_DEPTH = 64;
const MAX_ATTRIBUTES = 100;
/**
 * Raw text per text run or CDATA section. A reference is at most 10 raw characters per decoded
 * one, so this is room for any 10,000-character value. Attribute values are bounded by the part.
 */
const MAX_RAW_TEXT = 120_000;

const localName = (qualified: string) => qualified.slice(qualified.indexOf(':') + 1);

function isXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function entityText(reference: string): string {
  const predefined = PREDEFINED[reference];
  if (predefined !== undefined) return predefined;
  const hex = reference.startsWith('#x');
  const code = Number.parseInt(reference.slice(hex ? 2 : 1), hex ? 16 : 10);
  if (!isXmlChar(code)) throw unreadable();
  return String.fromCodePoint(code);
}

/** The 5 predefined entities and numeric references; any other `&` is malformed. */
function decodeEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  let out = '';
  let last = 0;
  for (let at = raw.indexOf('&'); at >= 0; at = raw.indexOf('&', last)) {
    ENTITY.lastIndex = at;
    const match = ENTITY.exec(raw);
    if (!match) throw unreadable();
    out += raw.slice(last, at) + entityText(match[1] as string);
    last = ENTITY.lastIndex;
  }
  return out + raw.slice(last);
}

/**
 * Elements are reported by local name (so `x:row` is `row`) with their parent's local name.
 * Comments and processing instructions are skipped; CDATA is text; DOCTYPE, ENTITY and any
 * other declaration, unbalanced tags, unquoted or duplicate attributes, a second root, and
 * text outside the root are unreadable. An empty element reports an open and a close.
 */
class XmlScanner {
  private pos = 0;
  private readonly stack: Array<string> = [];
  private rootSeen = false;

  constructor(private readonly xml: string) {}

  *events(): Generator<XmlEvent> {
    const { xml } = this;
    while (this.pos < xml.length) {
      const lt = xml.indexOf('<', this.pos);
      const text = this.text(lt < 0 ? xml.length : lt);
      if (text !== null) yield { kind: 'text', text };
      if (lt < 0) break;
      yield* this.markup();
    }
    if (this.stack.length || !this.rootSeen) throw unreadable();
  }

  private text(end: number): string | null {
    const start = this.pos;
    this.pos = end;
    if (end === start) return null;
    if (end - start > MAX_RAW_TEXT) throw unreadable();
    const raw = this.xml.slice(start, end);
    if (!this.stack.length) {
      if (/^[ \t\r\n]*$/.test(raw)) return null;
      throw unreadable();
    }
    if (raw.includes(']]>')) throw unreadable();
    return decodeEntities(raw);
  }

  private *markup(): Generator<XmlEvent> {
    const { xml, pos } = this;
    if (xml.startsWith('<?', pos)) {
      this.skipPast('?>');
    } else if (xml.startsWith('<!--', pos)) {
      this.skipPast('-->');
    } else if (xml.startsWith('<![CDATA[', pos)) {
      yield this.cdata();
    } else if (xml.startsWith('<!', pos)) {
      // DOCTYPE, ENTITY and every other declaration are refused outright.
      throw unreadable();
    } else if (xml.startsWith('</', pos)) {
      yield this.closeTag();
    } else {
      yield* this.openTag();
    }
  }

  private skipPast(terminator: string): void {
    const end = this.xml.indexOf(terminator, this.pos + 2);
    if (end < 0) throw unreadable();
    this.pos = end + terminator.length;
  }

  private cdata(): XmlEvent {
    const start = this.pos + '<![CDATA['.length;
    const end = this.xml.indexOf(']]>', start);
    if (end < 0 || !this.stack.length || end - start > MAX_RAW_TEXT) throw unreadable();
    this.pos = end + 3;
    return { kind: 'text', text: this.xml.slice(start, end) };
  }

  private name(): string {
    NAME.lastIndex = this.pos;
    const match = NAME.exec(this.xml);
    if (!match) throw unreadable();
    this.pos = NAME.lastIndex;
    return match[0];
  }

  private skipWhitespace(): boolean {
    WHITESPACE.lastIndex = this.pos;
    WHITESPACE.exec(this.xml);
    const moved = WHITESPACE.lastIndex > this.pos;
    this.pos = WHITESPACE.lastIndex;
    return moved;
  }

  private closeTag(): XmlEvent {
    this.pos += 2;
    const name = this.name();
    this.skipWhitespace();
    if (this.xml[this.pos] !== '>' || this.stack.pop() !== name) throw unreadable();
    this.pos += 1;
    return { kind: 'close', name: localName(name) };
  }

  private *openTag(): Generator<XmlEvent> {
    this.pos += 1;
    if (!this.stack.length && this.rootSeen) throw unreadable();
    const name = this.name();
    const top = this.stack[this.stack.length - 1];
    const parent = top === undefined ? null : localName(top);
    const { attrs, empty } = this.attributes();
    this.rootSeen = true;
    yield { kind: 'open', name: localName(name), parent, attrs };
    if (empty) {
      yield { kind: 'close', name: localName(name) };
      return;
    }
    if (this.stack.length >= MAX_DEPTH) throw unreadable();
    this.stack.push(name);
  }

  private attributes(): { attrs: XmlAttributes; empty: boolean } {
    let attrs: Map<string, string> | null = null;
    for (;;) {
      const spaced = this.skipWhitespace();
      if (this.xml.startsWith('/>', this.pos)) {
        this.pos += 2;
        return { attrs: attrs ?? NO_ATTRIBUTES, empty: true };
      }
      if (this.xml[this.pos] === '>') {
        this.pos += 1;
        return { attrs: attrs ?? NO_ATTRIBUTES, empty: false };
      }
      if (!spaced) throw unreadable();
      attrs ??= new Map();
      this.attribute(attrs);
    }
  }

  /** One code path for both quote styles. */
  private attribute(attrs: Map<string, string>): void {
    const name = this.name();
    this.skipWhitespace();
    if (this.xml[this.pos] !== '=') throw unreadable();
    this.pos += 1;
    this.skipWhitespace();
    const quote = this.xml[this.pos];
    if (quote !== '"' && quote !== "'") throw unreadable();
    const end = this.xml.indexOf(quote, this.pos + 1);
    if (end < 0) throw unreadable();
    const raw = this.xml.slice(this.pos + 1, end);
    if (raw.includes('<') || attrs.has(name) || attrs.size >= MAX_ATTRIBUTES) {
      throw unreadable();
    }
    attrs.set(name, decodeEntities(raw));
    this.pos = end + 1;
  }
}

const xmlEvents = (xml: string) => new XmlScanner(xml).events();

/** The one prefixed attribute with this local name (e.g. `r:id`); none or several is unreadable. */
function prefixedAttribute(attrs: XmlAttributes, local: string): string {
  const found: Array<string> = [];
  for (const [name, value] of attrs) {
    if (name.includes(':') && !name.startsWith('xmlns:') && localName(name) === local) {
      found.push(value);
    }
  }
  if (found.length !== 1) throw unreadable();
  return found[0] as string;
}

/** A non-negative integer attribute, or the fallback when it is absent; else unreadable. */
function integerAttribute(attrs: XmlAttributes, name: string, fallback?: number): number {
  const value = attrs.get(name);
  if (value === undefined && fallback !== undefined) return fallback;
  if (value === undefined || !/^\d{1,9}$/.test(value)) throw unreadable();
  return Number(value);
}

/** Appends text while reading; a cell or shared string past 10,000 characters is refused. */
function appendCapped(current: string, text: string): string {
  if (current.length + text.length > UHP_IMPORT_SHEET_MAX_CELL_TEXT) throw tooComplex();
  return current + text;
}

// ===========================================================================
// Package parts: the first sheet through the workbook and its rels, never by zip order.
// ===========================================================================

const WORKBOOK = 'xl/workbook.xml';
const WORKBOOK_RELS = 'xl/_rels/workbook.xml.rels';
const MAX_RELATIONSHIPS = 1000;

type Relationship = { type: string; target: string; external: boolean };

const MAX_SHEETS = 1000;

/**
 * The first `<sheet>`'s relationship id. Every declaration is read so that a repeated name,
 * sheet id or relationship id is refused rather than resolved one way or another.
 */
function firstSheetRelationshipId(xml: string): string {
  const seen = { names: new Set<string>(), ids: new Set<string>(), rels: new Set<string>() };
  let first: string | null = null;
  for (const event of xmlEvents(xml)) {
    if (event.kind !== 'open' || event.name !== 'sheet' || event.parent !== 'sheets') continue;
    const name = event.attrs.get('name') ?? '';
    const id = event.attrs.get('sheetId') ?? '';
    const rel = prefixedAttribute(event.attrs, 'id');
    if (seen.names.has(name.toLowerCase()) || seen.ids.has(id) || seen.rels.has(rel)) {
      throw unreadable();
    }
    if (seen.rels.size >= MAX_SHEETS) throw tooComplex();
    seen.names.add(name.toLowerCase());
    seen.ids.add(id);
    seen.rels.add(rel);
    first ??= rel;
  }
  if (first === null) throw unreadable();
  return first;
}

function readRelationships(xml: string): Map<string, Relationship> {
  const relationships = new Map<string, Relationship>();
  for (const event of xmlEvents(xml)) {
    if (event.kind !== 'open' || event.name !== 'Relationship') continue;
    const id = event.attrs.get('Id');
    const type = event.attrs.get('Type');
    const target = event.attrs.get('Target');
    if (!(id && type && target) || relationships.has(id)) throw unreadable();
    if (relationships.size >= MAX_RELATIONSHIPS) throw tooComplex();
    const external = event.attrs.get('TargetMode') === 'External';
    relationships.set(id, { type, target, external });
  }
  return relationships;
}

/** A rels target resolved against `xl/`; external, absolute, `..`, `.`, `\` or URL-like is unreadable. */
function resolveTarget(relationship: Relationship, entries: Map<string, ZipEntry>): ZipEntry {
  const { target, external } = relationship;
  const unsafe =
    external ||
    target.startsWith('/') ||
    /[\\:%?#]/.test(target) ||
    target.split('/').some((segment) => !segment || segment === '.' || segment === '..');
  const entry = unsafe ? undefined : entries.get(`xl/${target}`);
  if (!entry) throw unreadable();
  return entry;
}

const hasType = (relationship: Relationship, kind: string) =>
  relationship.type.endsWith(`/${kind}`);

/** The one part of this type in the rels, else the default name; several is ambiguous. */
function partOfType(
  relationships: Map<string, Relationship>,
  kind: string,
  fallback: string,
  entries: Map<string, ZipEntry>
): ZipEntry | null {
  const matches = [...relationships.values()].filter((relationship) => hasType(relationship, kind));
  if (matches.length > 1) throw unreadable();
  const [match] = matches;
  if (match) return resolveTarget(match, entries);
  return entries.get(fallback) ?? null;
}

type WorkbookParts = { sheet: ZipEntry; sharedStrings: ZipEntry | null; styles: ZipEntry | null };

function findParts(bytes: Buffer, entries: Map<string, ZipEntry>): WorkbookParts {
  const workbook = entries.get(WORKBOOK);
  const rels = entries.get(WORKBOOK_RELS);
  if (!(workbook && rels)) throw unreadable();
  const relationships = readRelationships(xmlPart(bytes, rels));
  const sheetRelationship = relationships.get(firstSheetRelationshipId(xmlPart(bytes, workbook)));
  if (!(sheetRelationship && hasType(sheetRelationship, 'worksheet'))) throw unreadable();
  return {
    sheet: resolveTarget(sheetRelationship, entries),
    sharedStrings: partOfType(relationships, 'sharedStrings', 'xl/sharedStrings.xml', entries),
    styles: partOfType(relationships, 'styles', 'xl/styles.xml', entries),
  };
}

// ===========================================================================
// Styles: only zero-only number formats, by cell style index.
// ===========================================================================

const MAX_NUMBER_FORMATS = 1000;
const MAX_CELL_FORMATS = 65_536;

type StyleScan = {
  zeroFormats: Map<number, number>;
  padByStyle: Map<number, number>;
  formats: number;
  styles: number;
};

/** A `<numFmt>`: remembers its length when the format code is all zeros. */
function scanNumberFormat(scan: StyleScan, attrs: XmlAttributes): void {
  // Number formats come before cell formats in the schema; out of order is unreadable.
  scan.formats += 1;
  if (scan.styles > 0) throw unreadable();
  if (scan.formats > MAX_NUMBER_FORMATS) throw tooComplex();
  const code = attrs.get('formatCode') ?? '';
  const id = integerAttribute(attrs, 'numFmtId');
  if (/^0+$/.test(code)) scan.zeroFormats.set(id, code.length);
}

/** A `cellXfs` `<xf>`: its index takes the pad length of its number format, if any. */
function scanCellFormat(scan: StyleScan, attrs: XmlAttributes): void {
  if (scan.styles >= MAX_CELL_FORMATS) throw tooComplex();
  const pad = scan.zeroFormats.get(integerAttribute(attrs, 'numFmtId', 0));
  if (pad) scan.padByStyle.set(scan.styles, pad);
  scan.styles += 1;
}

/** Cell style index → zero-pad length, for styles whose format code is all zeros. */
function readZeroPadStyles(xml: string): Map<number, number> {
  const scan: StyleScan = { zeroFormats: new Map(), padByStyle: new Map(), formats: 0, styles: 0 };
  for (const event of xmlEvents(xml)) {
    if (event.kind !== 'open') continue;
    if (event.name === 'numFmt' && event.parent === 'numFmts') scanNumberFormat(scan, event.attrs);
    else if (event.name === 'xf' && event.parent === 'cellXfs') scanCellFormat(scan, event.attrs);
  }
  return scan.padByStyle;
}

// ===========================================================================
// Shared strings: scanned, never materialized beyond the indexes the read rows use.
// ===========================================================================

const MAX_SHARED_STRINGS = 100_000;

type SharedScan = { text: string | null; inText: boolean; phonetic: number; count: number };

/** Updates the scan for one event; returns a finished `<si>`'s text. */
function scanSharedEvent(scan: SharedScan, event: XmlEvent): string | null {
  if (event.kind === 'text') {
    if (scan.inText && scan.text !== null) scan.text = appendCapped(scan.text, event.text);
    return null;
  }
  if (event.kind === 'open') {
    scanSharedOpen(scan, event.name, event.parent);
    return null;
  }
  return scanSharedClose(scan, event.name);
}

function scanSharedOpen(scan: SharedScan, name: string, parent: string | null): void {
  if (name === 'si' && parent === 'sst') {
    scan.count += 1;
    if (scan.count > MAX_SHARED_STRINGS) throw tooComplex();
    scan.text = '';
  } else if (scan.text === null) {
    return;
  } else if (name === 'rPh') {
    scan.phonetic += 1;
  } else if (name === 't' && scan.phonetic === 0) {
    scan.inText = true;
  }
}

/** Returns a finished `<si>`'s text. */
function scanSharedClose(scan: SharedScan, name: string): string | null {
  if (name === 't') scan.inText = false;
  else if (name === 'rPh' && scan.phonetic > 0) scan.phonetic -= 1;
  else if (name === 'si' && scan.text !== null) {
    const done = scan.text;
    scan.text = null;
    return done;
  }
  return null;
}

/** Each `<si>`'s text (runs joined, phonetic `rPh` runs left out), capped per string. */
function* sharedStringTexts(xml: string): Generator<string> {
  const scan: SharedScan = { text: null, inText: false, phonetic: 0, count: 0 };
  for (const event of xmlEvents(xml)) {
    const done = scanSharedEvent(scan, event);
    if (done !== null) yield done;
  }
}

type Strings = { xml: string | null; blank: Uint8Array; count: number };

/** One pass: which shared strings are blank once cleaned. Fixed size: the 100,000 cap. */
function scanSharedStrings(xml: string | null): Strings {
  const blank = new Uint8Array(MAX_SHARED_STRINGS);
  let count = 0;
  if (xml !== null) {
    for (const text of sharedStringTexts(xml)) {
      blank[count] = cleanUhpImportText(text) ? 0 : 1;
      count += 1;
    }
  }
  return { xml, blank, count };
}

/** Another pass that keeps only the wanted indexes, cleaned, and stops after the last one. */
function resolveSharedStrings(xml: string | null, wanted: Set<number>): Map<number, string> {
  const found = new Map<number, string>();
  if (xml === null || wanted.size === 0) return found;
  const last = Math.max(...wanted);
  let index = 0;
  for (const text of sharedStringTexts(xml)) {
    if (wanted.has(index)) found.set(index, cleanUhpImportText(text));
    if (index >= last) break;
    index += 1;
  }
  return found;
}

// ===========================================================================
// Worksheet: one pass, header first, then only mapped cells, stopping at contact 51.
// ===========================================================================

const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;

type CellValue = { kind: 'text'; text: string } | { kind: 'shared'; index: number } | null;
type CellDraft = { col: number; type: string; style: number; v: string; is: string };
type RowDraft = { lastCol: number; cells: number; hasData: boolean; hasMapped: boolean };
type RowCells = Map<number, CellValue>;

function columnOf(ref: string | undefined, fallback: number): number {
  if (ref === undefined) return fallback;
  const match = /^([A-Z]{1,3})(\d{1,7})$/.exec(ref);
  if (!match) throw unreadable();
  let col = 0;
  for (const letter of match[1] as string) col = col * 26 + (letter.charCodeAt(0) - 64);
  return col;
}

function textOf(value: CellValue, texts: Map<number, string>): string {
  if (value === null) return '';
  return value.kind === 'text' ? value.text : (texts.get(value.index) ?? '');
}

/** The shared-string indexes these rows reference. */
function sharedIndexes(rows: ReadonlyArray<RowCells>): Set<number> {
  const wanted = new Set<number>();
  for (const row of rows) {
    for (const value of row.values()) if (value?.kind === 'shared') wanted.add(value.index);
  }
  return wanted;
}

/**
 * Reads the first worksheet once. Until the header is found, non-blank cells of the current
 * row are kept (at most 200 columns); after it, only cells in mapped columns of the at most 50
 * kept rows. Everything else is checked for blankness and dropped.
 */
class SheetReader {
  layout: UhpImportSheetLayout | null = null;
  readonly kept: Array<RowCells> = [];
  skipped = 0;
  private sheetData: 'before' | 'inside' | 'after' = 'before';
  private row: RowDraft | null = null;
  private lastRow = 0;
  private cell: CellDraft | null = null;
  private textTarget: 'v' | 'is' | null = null;
  private inline = false;
  private phonetic = 0;
  private rowCells: RowCells = new Map();
  private mapped = new Set<number>();

  constructor(
    private readonly strings: Strings,
    private readonly padByStyle: Map<number, number>
  ) {}

  read(xml: string): void {
    for (const event of xmlEvents(xml)) {
      if (event.kind === 'open') this.open(event.name, event.parent, event.attrs);
      else if (event.kind === 'close') this.close(event.name);
      else this.addText(event.text);
    }
  }

  private open(name: string, parent: string | null, attrs: XmlAttributes): void {
    if (name === 'sheetData' && parent === 'worksheet') {
      if (this.sheetData !== 'before') throw unreadable();
      this.sheetData = 'inside';
    } else if (name === 'row' && parent === 'sheetData' && this.sheetData === 'inside') {
      this.openRow(attrs);
    } else if (name === 'c' && parent === 'row' && this.row) {
      this.openCell(this.row, attrs);
    } else if (this.cell) {
      this.openInCell(name, parent);
    }
  }

  private openRow(attrs: XmlAttributes): void {
    const number = integerAttribute(attrs, 'r', this.lastRow + 1);
    if (number <= this.lastRow || number > MAX_ROW) throw unreadable();
    this.lastRow = number;
    this.row = { lastCol: 0, cells: 0, hasData: false, hasMapped: false };
    this.rowCells = new Map();
  }

  private openCell(row: RowDraft, attrs: XmlAttributes): void {
    row.cells += 1;
    if (row.cells > UHP_IMPORT_SHEET_MAX_ROW_CELLS) throw tooComplex();
    const col = columnOf(attrs.get('r'), row.lastCol + 1);
    if (col <= row.lastCol || col > MAX_COLUMN) throw unreadable();
    row.lastCol = col;
    const type = attrs.get('t') ?? 'n';
    this.cell = { col, type, style: integerAttribute(attrs, 's', 0), v: '', is: '' };
  }

  private openInCell(name: string, parent: string | null): void {
    if (name === 'v' && parent === 'c') this.textTarget = 'v';
    else if (name === 'is' && parent === 'c') this.inline = true;
    else if (name === 'rPh' && this.inline) this.phonetic += 1;
    else if (name === 't' && this.inline && this.phonetic === 0) this.textTarget = 'is';
  }

  /** Text is kept only inside `<v>` and inline `<t>`; `<f>` and phonetic runs are ignored. */
  private addText(text: string): void {
    const cell = this.cell;
    if (!cell || this.textTarget === null) return;
    if (this.textTarget === 'v') cell.v = appendCapped(cell.v, text);
    else cell.is = appendCapped(cell.is, text);
  }

  private close(name: string): void {
    if (name === 'v' || name === 't') this.textTarget = null;
    else if (name === 'rPh' && this.phonetic > 0) this.phonetic -= 1;
    else if (name === 'is') this.inline = false;
    else if (name === 'c' && this.cell) this.closeCell(this.cell);
    else if (name === 'row' && this.row) this.closeRow(this.row);
    else if (name === 'sheetData' && this.sheetData === 'inside') this.sheetData = 'after';
  }

  /** Formula cells give their cached `<v>` only; `<f>` is never read. */
  private cellValue(cell: CellDraft): CellValue {
    switch (cell.type) {
      case 's':
        return this.sharedValue(cell.v);
      case 'inlineStr':
        return { kind: 'text', text: cleanUhpImportText(cell.is) };
      case 'str':
      case 'd':
        return { kind: 'text', text: cleanUhpImportText(cell.v) };
      case 'b':
      case 'e':
        return null;
      case 'n': {
        const pad = this.padByStyle.get(cell.style) ?? null;
        return { kind: 'text', text: cleanUhpImportText(uhpImportNumberText(cell.v, pad)) };
      }
      default:
        throw unreadable();
    }
  }

  private sharedValue(literal: string): CellValue {
    const value = literal.trim();
    if (!/^\d{1,9}$/.test(value)) throw unreadable();
    const index = Number(value);
    if (index >= this.strings.count) throw unreadable();
    return { kind: 'shared', index };
  }

  private isBlank(value: CellValue): boolean {
    if (value === null) return true;
    if (value.kind === 'text') return value.text === '';
    return this.strings.blank[value.index] === 1;
  }

  private closeCell(cell: CellDraft): void {
    this.cell = null;
    this.textTarget = null;
    this.inline = false;
    this.phonetic = 0;
    const value = this.cellValue(cell);
    const row = this.row;
    if (!row || this.isBlank(value)) return;
    row.hasData = true;
    const index = cell.col - 1;
    if (!this.layout) {
      if (uhpImportHeaderTooWide(index)) {
        throw new UhpSheetError(UHP_IMPORT_SHEET_ERRORS.tooManyColumns);
      }
      this.rowCells.set(index, value);
    } else if (this.mapped.has(index)) {
      row.hasMapped = true;
      this.rowCells.set(index, value);
    }
  }

  private closeRow(row: RowDraft): void {
    this.row = null;
    if (!this.layout) {
      if (row.hasData) this.takeHeader(this.rowCells);
      return;
    }
    const decision = decideUhpImportRow(row.hasData, row.hasMapped, this.kept.length);
    if (decision === 'too_many') throw new UhpSheetError(UHP_IMPORT_SHEET_ERRORS.tooManyRows);
    if (decision === 'skip') this.skipped += 1;
    if (decision === 'keep') this.kept.push(this.rowCells);
  }

  /** The first non-blank row: its shared strings are resolved now, then columns are mapped. */
  private takeHeader(cells: RowCells): void {
    const texts = resolveSharedStrings(this.strings.xml, sharedIndexes([cells]));
    const width = Math.max(...cells.keys()) + 1;
    const headers = Array.from({ length: width }, (_, index) =>
      textOf(cells.get(index) ?? null, texts)
    );
    this.layout = mapUhpImportSheetHeader(headers);
    if (!this.layout) throw new UhpSheetError(UHP_IMPORT_SHEET_ERRORS.noNameColumn);
    this.mapped = new Set(uhpImportMappedColumns(this.layout));
  }
}

function readXlsx(bytes: Buffer): UhpImportSheetResult {
  if (!hasZipSignature(bytes)) throw unreadable();
  const entries = readZip(bytes);
  const parts = findParts(bytes, entries);
  const strings = scanSharedStrings(
    parts.sharedStrings ? xmlPart(bytes, parts.sharedStrings) : null
  );
  const padByStyle = parts.styles ? readZeroPadStyles(xmlPart(bytes, parts.styles)) : new Map();
  const reader = new SheetReader(strings, padByStyle);
  reader.read(xmlPart(bytes, parts.sheet));
  const { layout, kept } = reader;
  const texts = resolveSharedStrings(strings.xml, sharedIndexes(kept));
  const rows: Array<UhpImportSheetRow> = layout
    ? kept.map((cells) =>
        uhpImportRowFromCells(layout, (index) => textOf(cells.get(index) ?? null, texts))
      )
    : [];
  return finishUhpImportSheet(layout, rows, reader.skipped);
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
 * Parses one CSV or XLSX file into review rows. Expected failures come back as
 * `{ ok: false, error }` with a fixed message; anything else throws for the route to log by
 * `error.name` only.
 */
export async function parseUhpSpreadsheet(input: {
  kind: UhpImportSheetKind;
  bytes: Buffer;
}): Promise<UhpImportSheetResult> {
  try {
    return input.kind === 'csv'
      ? readUhpImportSheetRows(csvRows(input.bytes))
      : readXlsx(input.bytes);
  } catch (error) {
    if (error instanceof UhpSheetError) return { ok: false, error: error.message };
    throw error;
  }
}
