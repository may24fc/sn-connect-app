import { deflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';

/**
 * Fixture builders for the UHP spreadsheet import tests. Workbooks are built with `exceljs`; the
 * hostile zips (zip bomb, too many entries, DOCTYPE, bad method, encryption, zip64) come from a
 * tiny zip writer, because `exceljs` can only write well-formed files.
 */

// -- XLSX via exceljs --------------------------------------------------------------------------

export type SheetCell = ExcelJS.CellValue | { value: ExcelJS.CellValue; numFmt: string };

function isFormatted(cell: SheetCell): cell is { value: ExcelJS.CellValue; numFmt: string } {
  return (
    typeof cell === 'object' &&
    cell !== null &&
    'numFmt' in cell &&
    'value' in cell &&
    typeof (cell as { numFmt: unknown }).numFmt === 'string'
  );
}

/** One worksheet from rows of cells. A `{ value, numFmt }` cell carries a display format. */
export async function buildXlsx(
  rows: Array<Array<SheetCell>>,
  options: { extraSheets?: Array<Array<Array<SheetCell>>> } = {}
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  for (const sheetRows of [rows, ...(options.extraSheets ?? [])]) {
    const sheet = workbook.addWorksheet(`Sheet${workbook.worksheets.length + 1}`);
    sheetRows.forEach((cells, rowIndex) => {
      cells.forEach((cell, columnIndex) => {
        const target = sheet.getCell(rowIndex + 1, columnIndex + 1);
        if (isFormatted(cell)) {
          target.value = cell.value;
          target.numFmt = cell.numFmt;
        } else {
          target.value = cell;
        }
      });
    });
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

// -- CSV ---------------------------------------------------------------------------------------

export function csvBytes(text: string, options: { bom?: boolean } = {}): Buffer {
  const body = Buffer.from(text, 'utf8');
  return options.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
}

// -- Tiny zip writer ---------------------------------------------------------------------------

export type ZipEntry = {
  name: string;
  /** The real uncompressed content. */
  data: Buffer;
  /** 0 = stored, 8 = deflate; any other value is written as-is with `data` as the payload. */
  method?: number;
  /** General-purpose flag bits; bit 0 = encrypted, bit 3 = data descriptor. */
  flags?: number;
  /** Written to the central directory instead of the real uncompressed size. */
  declaredUncompressedSize?: number;
  /** Sets the zip64 marker (0xFFFFFFFF) in the central directory sizes. */
  zip64?: boolean;
  /** The local header says something different from the central entry. */
  localName?: string;
  localMethod?: number;
  localFlags?: number;
  localCrc?: number;
  localCompressedSize?: number;
  localUncompressedSize?: number;
  /** An extra field (header id, data) written to the local and the central header. */
  extra?: { id: number; data: Buffer };
  /** A complete local record placed before this entry that the central directory does not list. */
  hiddenBefore?: { name: string; data: Buffer };
};

export type ZipOptions = {
  /** Bytes after the end-of-central-directory record (data JSZip would ignore). */
  appendAfterEnd?: Buffer;
  /** Bytes before the first local header (offsets still point at the real records). */
  leading?: Buffer;
  /** Added to the recorded central directory offset / size. */
  cdOffsetDelta?: number;
  cdSizeDelta?: number;
  /** Comment length the record declares; the bytes are not written, so it overruns the file. */
  declaredCommentLength?: number;
  /** A 0xFFFF entry count in the record, or a zip64 end-of-central-directory locator before it. */
  eocdEntryCount?: number;
  zip64Locator?: boolean;
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function extraBytes(extra: ZipEntry['extra']): Buffer {
  if (!extra) return Buffer.alloc(0);
  const head = Buffer.alloc(4);
  head.writeUInt16LE(extra.id, 0);
  head.writeUInt16LE(extra.data.length, 2);
  return Buffer.concat([head, extra.data]);
}

/** One local record: header, name, extra field and payload. */
function localRecord(entry: ZipEntry): { bytes: Buffer; payloadSize: number } {
  const method = entry.method ?? 8;
  const payload = method === 8 ? deflateRawSync(entry.data) : entry.data;
  const name = Buffer.from(entry.localName ?? entry.name, 'utf8');
  const extra = extraBytes(entry.extra);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(entry.localFlags ?? entry.flags ?? 0, 6);
  header.writeUInt16LE(entry.localMethod ?? method, 8);
  header.writeUInt32LE(entry.localCrc ?? crc32(entry.data), 14);
  header.writeUInt32LE(
    entry.zip64 ? 0xffffffff : (entry.localCompressedSize ?? payload.length),
    18
  );
  header.writeUInt32LE(
    entry.zip64
      ? 0xffffffff
      : (entry.localUncompressedSize ?? entry.declaredUncompressedSize ?? entry.data.length),
    22
  );
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(extra.length, 28);
  return { bytes: Buffer.concat([header, name, extra, payload]), payloadSize: payload.length };
}

function centralRecord(entry: ZipEntry, payloadSize: number, offset: number): Buffer {
  const name = Buffer.from(entry.name, 'utf8');
  const extra = extraBytes(entry.extra);
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(entry.flags ?? 0, 8);
  header.writeUInt16LE(entry.method ?? 8, 10);
  header.writeUInt32LE(crc32(entry.data), 16);
  header.writeUInt32LE(entry.zip64 ? 0xffffffff : payloadSize, 20);
  header.writeUInt32LE(
    entry.zip64 ? 0xffffffff : (entry.declaredUncompressedSize ?? entry.data.length),
    24
  );
  header.writeUInt16LE(name.length, 28);
  header.writeUInt16LE(extra.length, 30);
  header.writeUInt32LE(offset, 42);
  return Buffer.concat([header, name, extra]);
}

function endRecord(
  entryCount: number,
  centralSize: number,
  centralOffset: number,
  options: ZipOptions
) {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(options.eocdEntryCount ?? entryCount, 8);
  end.writeUInt16LE(options.eocdEntryCount ?? entryCount, 10);
  end.writeUInt32LE(centralSize + (options.cdSizeDelta ?? 0), 12);
  end.writeUInt32LE(centralOffset + (options.cdOffsetDelta ?? 0), 16);
  end.writeUInt16LE(options.declaredCommentLength ?? 0, 20);
  const locator = Buffer.alloc(options.zip64Locator ? 20 : 0);
  if (options.zip64Locator) locator.writeUInt32LE(0x07064b50, 0);
  return Buffer.concat([locator, end]);
}

export function buildZip(entries: Array<ZipEntry>, options: ZipOptions = {}): Buffer {
  const parts: Array<Buffer> = [options.leading ?? Buffer.alloc(0)];
  const centrals: Array<Buffer> = [];
  let offset = options.leading?.length ?? 0;
  for (const entry of entries) {
    if (entry.hiddenBefore) {
      const hidden = localRecord({ ...entry.hiddenBefore, extra: undefined }).bytes;
      parts.push(hidden);
      offset += hidden.length;
    }
    const { bytes, payloadSize } = localRecord(entry);
    centrals.push(centralRecord(entry, payloadSize, offset));
    parts.push(bytes);
    offset += bytes.length;
  }
  const centralBytes = Buffer.concat(centrals);
  return Buffer.concat([
    ...parts,
    centralBytes,
    endRecord(entries.length, centralBytes.length, offset, options),
    options.appendAfterEnd ?? Buffer.alloc(0),
  ]);
}

const MINIMAL_PARTS: Array<ZipEntry> = [
  { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
  { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') },
];

/** A zip with the minimum parts plus the given extras. Preflight runs before `exceljs` reads it. */
export function zipWith(extra: Array<ZipEntry>, options: ZipOptions = {}): Buffer {
  return buildZip([...MINIMAL_PARTS, ...extra], options);
}

/** A worksheet part with the given inner XML (`<cols>`, `<mergeCells>`, `<sheetData>` ...). */
export function sheetXml(inner: string): Buffer {
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${inner}</worksheet>`
  );
}

// -- Hand-built workbooks ----------------------------------------------------------------------

const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';

export type XlsxPartOptions = {
  /** Inner XML of the worksheet's `<worksheet>` element (use `sheetXml` to wrap it yourself). */
  sheetInner?: string;
  /** Full workbook.xml; replaces the generated one (for repeated or odd `<sheet>` elements). */
  workbookXml?: string;
  /** Full worksheet XML; wins over `sheetInner` (for prefixed or single-quoted documents). */
  sheetDocument?: string;
  sharedStrings?: string;
  styles?: string;
  /** Extra `<definedName>` elements, and extra `<sheet>` elements after the first. */
  definedNames?: string;
  /** Zip entries added after the standard parts (or before them with `extraFirst`). */
  extraEntries?: Array<ZipEntry>;
  extraFirst?: boolean;
  /** The worksheet part name; defaults to `xl/worksheets/sheet1.xml`. */
  sheetPath?: string;
  /** Targets as written in the rels file; defaults to the sheet path relative to `xl/`. */
  sheetTarget?: string;
  zipOptions?: ZipOptions;
};

/** A minimal, valid XLSX: content types, workbook, rels, one worksheet and optional extras. */
export function buildXlsxParts(options: XlsxPartOptions = {}): Buffer {
  const sheetPath = options.sheetPath ?? 'xl/worksheets/sheet1.xml';
  const target = options.sheetTarget ?? sheetPath.replace(/^xl\//, '');
  const workbook =
    options.workbookXml ??
    `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>${
      options.definedNames ? `<definedNames>${options.definedNames}</definedNames>` : ''
    }</workbook>`;
  const rels = [
    `<Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="${target}"/>`,
    options.sharedStrings
      ? `<Relationship Id="rId2" Type="${REL_NS}/sharedStrings" Target="sharedStrings.xml"/>`
      : '',
    options.styles ? `<Relationship Id="rId3" Type="${REL_NS}/styles" Target="styles.xml"/>` : '',
  ].join('');
  const standard: Array<ZipEntry> = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`
      ),
    },
    { name: 'xl/workbook.xml', data: Buffer.from(workbook) },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        `<?xml version="1.0"?><Relationships xmlns="${PKG_REL_NS}">${rels}</Relationships>`
      ),
    },
    {
      name: sheetPath,
      data: Buffer.from(
        options.sheetDocument ?? sheetXml(options.sheetInner ?? '<sheetData/>').toString()
      ),
    },
  ];
  if (options.sharedStrings) {
    standard.push({ name: 'xl/sharedStrings.xml', data: Buffer.from(options.sharedStrings) });
  }
  if (options.styles) standard.push({ name: 'xl/styles.xml', data: Buffer.from(options.styles) });
  const extra = options.extraEntries ?? [];
  return buildZip(
    options.extraFirst ? [...extra, ...standard] : [...standard, ...extra],
    options.zipOptions
  );
}

/** Cells as inline strings: `rows[0]` is the header row. Empty strings become empty cells. */
export function inlineRows(rows: Array<Array<string>>): string {
  const letter = (index: number) => String.fromCharCode(65 + index);
  return `<sheetData>${rows
    .map(
      (cells, rowIndex) =>
        `<row r="${rowIndex + 1}">${cells
          .map((value, columnIndex) =>
            value === ''
              ? ''
              : `<c r="${letter(columnIndex)}${rowIndex + 1}" t="inlineStr"><is><t>${value}</t></is></c>`
          )
          .join('')}</row>`
    )
    .join('')}</sheetData>`;
}
