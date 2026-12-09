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
  /** General-purpose flag bits; bit 0 marks the entry as encrypted. */
  flags?: number;
  /** Written to the central directory instead of the real uncompressed size. */
  declaredUncompressedSize?: number;
  /** Sets the zip64 marker (0xFFFFFFFF) in the central directory sizes. */
  zip64?: boolean;
  /** The local header says something different from the central entry. */
  localName?: string;
  localMethod?: number;
  localFlags?: number;
};

export type ZipOptions = {
  /** Bytes after the end-of-central-directory record (data JSZip would ignore). */
  appendAfterEnd?: Buffer;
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

export function buildZip(entries: Array<ZipEntry>, options: ZipOptions = {}): Buffer {
  const locals: Array<Buffer> = [];
  const centrals: Array<Buffer> = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 8;
    const name = Buffer.from(entry.name, 'utf8');
    const payload = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const flags = entry.flags ?? 0;
    const crc = crc32(entry.data);
    const compressedSize = entry.zip64 ? 0xffffffff : payload.length;
    const uncompressedSize = entry.zip64
      ? 0xffffffff
      : (entry.declaredUncompressedSize ?? entry.data.length);

    const localName = Buffer.from(entry.localName ?? entry.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.localFlags ?? flags, 6);
    local.writeUInt16LE(entry.localMethod ?? method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(localName.length, 26);
    locals.push(local, localName, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + localName.length + payload.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(options.eocdEntryCount ?? entries.length, 8);
  end.writeUInt16LE(options.eocdEntryCount ?? entries.length, 10);
  end.writeUInt32LE(centralBytes.length + (options.cdSizeDelta ?? 0), 12);
  end.writeUInt32LE(offset + (options.cdOffsetDelta ?? 0), 16);
  end.writeUInt16LE(options.declaredCommentLength ?? 0, 20);
  const locator = Buffer.alloc(options.zip64Locator ? 20 : 0);
  if (options.zip64Locator) locator.writeUInt32LE(0x07064b50, 0);
  return Buffer.concat([
    ...locals,
    centralBytes,
    locator,
    end,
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
