// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as sheetModule from '../../apps/web/src/lib/uhp-import-sheet.server';
import {
  type SheetCell,
  type ZipEntry,
  buildXlsx,
  buildXlsxParts,
  buildZip,
  csvBytes,
  inlineRows,
  sheetXml,
  zipWith,
} from '../helpers/uhp-sheet-fixtures';

vi.mock('server-only', () => ({}));

/**
 * Unit tests for the UHP spreadsheet parser (plan.md section 13.2 and 13.5). Workbooks are built
 * in the test with `exceljs`; hostile zips come from the tiny zip writer in the helper.
 *
 * Everything goes through one entry point, so the cases read as behaviour, not call chains. The
 * adapter below is the only place that knows the module's export name and result shape.
 */

type ParsedSheet = {
  rows: Array<{ name: string; phone: string; email: string }>;
  columns: { name: string; phone: string | null; email: string | null };
  ignoredColumns: Array<string>;
  skippedBlankRows: number;
};
type Outcome = { ok: true; data: ParsedSheet } | { ok: false; message: string };

async function parse(kind: 'csv' | 'xlsx', bytes: Buffer): Promise<Outcome> {
  const parser = (sheetModule as unknown as Record<string, unknown>)
    .parseUhpSpreadsheet as (input: { kind: 'csv' | 'xlsx'; bytes: Buffer }) => Promise<unknown>;
  try {
    const result = (await parser({ kind, bytes })) as
      | { ok: true; data: ParsedSheet }
      | { ok: false; error: string }
      | ParsedSheet;
    if ('ok' in result) {
      return result.ok ? { ok: true, data: result.data } : { ok: false, message: result.error };
    }
    return { ok: true, data: result };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

async function parseXlsx(rows: Array<Array<SheetCell>>): Promise<ParsedSheet> {
  const outcome = await parse('xlsx', await buildXlsx(rows));
  if (!outcome.ok) throw new Error(`expected a parse, got: ${outcome.message}`);
  return outcome.data;
}

async function parseCsvText(text: string, options: { bom?: boolean } = {}): Promise<ParsedSheet> {
  const outcome = await parse('csv', csvBytes(text, options));
  if (!outcome.ok) throw new Error(`expected a parse, got: ${outcome.message}`);
  return outcome.data;
}

async function expectRejected(kind: 'csv' | 'xlsx', bytes: Buffer, message: RegExp) {
  const outcome = await parse(kind, bytes);
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.message).toMatch(message);
}

const COULD_NOT_READ = /could not read this file/i;

describe('header mapping', () => {
  it('maps every alias, case-insensitively, for CSV and XLSX', async () => {
    const nameAliases = ['name', 'Full Name', 'CONTACT NAME', 'client', 'Client Name'];
    const phoneAliases = [
      'phone',
      'Mobile',
      'number',
      'Phone Number',
      'contact number',
      'MOBILE NUMBER',
    ];
    const emailAliases = ['email', 'E-Mail', 'Email Address'];
    for (const header of nameAliases) {
      const parsed = await parseCsvText(`${header}\nAda Lovelace\n`);
      expect(parsed.columns.name).toBe(header);
      expect(parsed.rows).toEqual([{ name: 'Ada Lovelace', phone: '', email: '' }]);
    }
    for (const header of phoneAliases) {
      const parsed = await parseCsvText(`Name,${header}\nAda,0400 000 000\n`);
      expect(parsed.columns.phone).toBe(header);
      expect(parsed.rows[0]?.phone).toBe('0400 000 000');
    }
    for (const header of emailAliases) {
      const parsed = await parseXlsx([
        ['Name', header],
        ['Ada', 'ada@example.com'],
      ]);
      expect(parsed.columns.email).toBe(header);
      expect(parsed.rows[0]?.email).toBe('ada@example.com');
    }
  });

  it('trims headers and collapses whitespace, underscores, dashes and dots', async () => {
    const parsed = await parseCsvText(
      '  Full__Name ,Phone.Number,E-mail_Address\nAda,0400 000 000,ada@example.com\n'
    );
    expect(parsed.rows).toEqual([{ name: 'Ada', phone: '0400 000 000', email: 'ada@example.com' }]);
    expect(parsed.columns).toEqual({
      name: expect.stringContaining('Full'),
      phone: expect.stringContaining('Phone'),
      email: expect.stringContaining('mail'),
    });
    const spaced = await parseCsvText('contact   name,mobile - number\nBo,0411 111 111\n');
    expect(spaced.rows[0]).toMatchObject({ name: 'Bo', phone: '0411 111 111' });
  });

  it('joins first name and last name (or surname) when there is no name column', async () => {
    const lastName = await parseCsvText(
      'First Name,Last Name,Email\nAda,Lovelace,ada@example.com\n'
    );
    expect(lastName.rows).toEqual([{ name: 'Ada Lovelace', phone: '', email: 'ada@example.com' }]);
    const surname = await parseXlsx([
      ['first_name', 'Surname'],
      ['Grace', 'Hopper'],
    ]);
    expect(surname.rows[0]?.name).toBe('Grace Hopper');
    // A name column wins over the first/last pair.
    const both = await parseCsvText('Name,First Name,Last Name\nFull Name Wins,A,B\n');
    expect(both.rows[0]?.name).toBe('Full Name Wins');
  });

  it('takes the first column that matches a field and reports the rest as ignored', async () => {
    const parsed = await parseCsvText(
      'Notes,Name,Client,Mobile,Phone,Region,Email\nn1,First Wins,Second,0400 000 001,0400 000 002,NSW,a@example.com\n'
    );
    expect(parsed.rows[0]).toEqual({
      name: 'First Wins',
      phone: '0400 000 001',
      email: 'a@example.com',
    });
    expect(parsed.columns).toEqual({ name: 'Name', phone: 'Mobile', email: 'Email' });
    // Every other non-empty header, including the duplicate aliases, in sheet order.
    expect(parsed.ignoredColumns).toEqual(['Notes', 'Client', 'Phone', 'Region']);
  });

  it('returns null for a phone or email column the file does not have', async () => {
    const parsed = await parseCsvText('Name\nAda\n');
    expect(parsed.columns).toEqual({ name: 'Name', phone: null, email: null });
    expect(parsed.ignoredColumns).toEqual([]);
  });

  it('caps ignored columns at 20 entries of 100 characters, and skips empty headers', async () => {
    const extra = Array.from({ length: 30 }, (_, index) => `Extra ${index + 1}`);
    const long = 'L'.repeat(150);
    const header = ['Name', '', ...extra.slice(0, 10), long, ...extra.slice(10)];
    const row = header.map((_, index) => (index === 0 ? 'Ada' : 'x'));
    const parsed = await parseXlsx([header, row]);
    expect(parsed.ignoredColumns).toHaveLength(20);
    expect(parsed.ignoredColumns.every((entry) => entry.length <= 100)).toBe(true);
    expect(parsed.ignoredColumns).not.toContain('');
    expect(parsed.ignoredColumns[10]).toBe('L'.repeat(100));
  });

  it('uses the first non-blank row as the header row', async () => {
    const parsed = await parseXlsx([
      [null, null],
      [],
      ['Name', 'Email'],
      ['Ada', 'ada@example.com'],
    ]);
    expect(parsed.rows).toEqual([{ name: 'Ada', phone: '', email: 'ada@example.com' }]);
  });

  it('reads the first worksheet only', async () => {
    const bytes = await buildXlsx([['Name'], ['From Sheet One']], {
      extraSheets: [[['Name'], ['From Sheet Two']]],
    });
    const outcome = await parse('xlsx', bytes);
    expect(outcome.ok && outcome.data.rows.map((row) => row.name)).toEqual(['From Sheet One']);
  });
});

describe('a missing name column', () => {
  it('is rejected with the header hint, for CSV and XLSX', async () => {
    await expectRejected(
      'csv',
      csvBytes('Phone,Email\n0400 000 000,a@example.com\n'),
      /No name column found/
    );
    await expectRejected(
      'xlsx',
      await buildXlsx([
        ['Phone', 'Email'],
        ['0400 000 000', 'a@example.com'],
      ]),
      /No name column found\. Use a header such as Name, Phone, Email\./
    );
  });

  it('is rejected when only a first name column is present', async () => {
    await expectRejected(
      'csv',
      csvBytes('First Name,Email\nAda,a@example.com\n'),
      /No name column found/
    );
  });
});

describe('data rows', () => {
  it('skips rows whose mapped cells are all blank and counts them', async () => {
    const parsed = await parseCsvText(
      'Name,Phone,Email,Notes\nAda,,,\n,,,only a note\n\n\nBo,0411 111 111,,\n'
    );
    expect(parsed.rows.map((row) => row.name)).toEqual(['Ada', 'Bo']);
    // plan 13.6: a row with other data but no name, phone or email counts. Fully blank CSV
    // lines are dropped by parseCsv and are not counted.
    expect(parsed.skippedBlankRows).toBe(1);
  });

  it('keeps a row that has no name, so the grid can ask for it', async () => {
    const parsed = await parseCsvText('Name,Email\n,nameless@example.com\nAda,\n');
    expect(parsed.rows).toEqual([
      { name: '', phone: '', email: 'nameless@example.com' },
      { name: 'Ada', phone: '', email: '' },
    ]);
  });

  const contacts = (count: number) =>
    Array.from({ length: count }, (_, index) => [
      `Contact ${index + 1}`,
      `04${String(index).padStart(8, '0')}`,
    ]);

  it('accepts exactly 50 contacts and rejects 51, for CSV and XLSX', async () => {
    const csv = (count: number) =>
      `Name,Phone\n${contacts(count)
        .map((cells) => cells.join(','))
        .join('\n')}\n`;
    const fifty = await parseCsvText(csv(50));
    expect(fifty.rows).toHaveLength(50);
    await expectRejected('csv', csvBytes(csv(51)), /more than 50 contacts/);

    const xlsxRows = (count: number) => [['Name', 'Phone'], ...contacts(count)];
    expect((await parseXlsx(xlsxRows(50))).rows).toHaveLength(50);
    await expectRejected(
      'xlsx',
      await buildXlsx(xlsxRows(51)),
      /This file has more than 50 contacts\. Split it and import each part\./
    );
  });

  it('does not count blank rows against the 50-contact limit', async () => {
    const rows = [['Name'], ...Array.from({ length: 50 }, (_, index) => [`C${index}`]), [''], ['']];
    const parsed = await parseXlsx(rows);
    expect(parsed.rows).toHaveLength(50);
  });

  it('rejects a file with no non-blank rows', async () => {
    await expectRejected('csv', csvBytes('Name,Phone\n,\n \n'), /No contacts found in this file\./);
    await expectRejected('xlsx', await buildXlsx([['Name', 'Phone']]), /No contacts found/);
  });

  it('truncates a very long value to 1,000 characters', async () => {
    const parsed = await parseCsvText(`Name\n${'N'.repeat(5000)}\n`);
    expect(parsed.rows[0]?.name).toHaveLength(1000);
  });
});

describe('cell to text (XLSX)', () => {
  it('trims strings', async () => {
    const parsed = await parseXlsx([
      ['Name', 'Email'],
      ['  Ada Lovelace  ', '\tada@example.com '],
    ]);
    expect(parsed.rows[0]).toMatchObject({ name: 'Ada Lovelace', email: 'ada@example.com' });
  });

  it('gives a formula cell its cached result and never the formula text', async () => {
    const parsed = await parseXlsx([
      ['Name', 'Email', 'Phone'],
      [
        { formula: 'CONCATENATE("SECRET",B9)', result: 'Cached Name' },
        { formula: 'HYPERLINK("http://evil.example/leak","click")', result: 'cached@example.com' },
        { formula: 'A1+1' },
      ],
    ]);
    expect(parsed.rows[0]).toEqual({ name: 'Cached Name', email: 'cached@example.com', phone: '' });
    expect(JSON.stringify(parsed)).not.toMatch(/CONCATENATE|HYPERLINK|SECRET|evil\.example|A1\+1/);
  });

  it('joins rich text runs', async () => {
    const parsed = await parseXlsx([
      ['Name'],
      [{ richText: [{ text: 'Ada ' }, { font: { bold: true }, text: 'Lovelace' }] }],
    ]);
    expect(parsed.rows[0]?.name).toBe('Ada Lovelace');
  });

  it('uses a hyperlink cell text and never its link', async () => {
    const parsed = await parseXlsx([
      ['Name', 'Email'],
      [
        { text: 'Ada Lovelace', hyperlink: 'https://tracker.example/profile/ada' },
        { text: 'ada@example.com', hyperlink: 'mailto:ada@example.com' },
      ],
    ]);
    expect(parsed.rows[0]).toMatchObject({ name: 'Ada Lovelace', email: 'ada@example.com' });
    expect(JSON.stringify(parsed)).not.toContain('tracker.example');
    expect(JSON.stringify(parsed)).not.toContain('mailto:');
  });

  it('keeps the digits of a numeric phone, with and without a number format', async () => {
    const parsed = await parseXlsx([
      ['Name', 'Phone'],
      ['Plain', 61412345678],
      ['Formatted', { value: 412345678, numFmt: '0000000000' }],
      // Only a plain run of zeros pads (plan 13.6); other formats fall back to the number.
      ['Spaced', { value: 412345678, numFmt: '0000 000 000' }],
    ]);
    expect(parsed.rows.map((row) => row.phone)).toEqual(['61412345678', '0412345678', '412345678']);
    // Never an exponent, even for a long safe integer.
    const long = await parseXlsx([
      ['Name', 'Phone'],
      ['Long', 9007199254740991],
    ]);
    expect(long.rows[0]?.phone).toBe('9007199254740991');
  });

  it('gives a date cell its serial number as text (no format detection), and leaves booleans and errors blank', async () => {
    const parsed = await parseXlsx([
      ['Name', 'Phone', 'Email'],
      ['Ada', new Date(Date.UTC(2026, 11, 9)), true],
      ['Bo', { error: '#N/A' }, false],
    ]);
    // 2026-12-09 is serial 46365 (plan 13.7 rule 4).
    expect(parsed.rows[0]).toEqual({ name: 'Ada', phone: '46365', email: '' });
    expect(parsed.rows[1]).toEqual({ name: 'Bo', phone: '', email: '' });
  });

  it('keeps a leading plus and other text as typed, without stripping', async () => {
    const parsed = await parseXlsx([
      ['Name', 'Phone'],
      ['Ada', '+61 400 000 000'],
      ['=Bo', '@cmd'],
    ]);
    expect(parsed.rows[0]?.phone).toBe('+61 400 000 000');
    // Stored as text: neutralising formulas is an export-side concern (plan.md 13.2).
    expect(parsed.rows[1]).toEqual({ name: '=Bo', phone: '@cmd', email: '' });
  });
});

describe('CSV decoding', () => {
  it('strips a leading UTF-8 BOM so the first header still maps', async () => {
    const parsed = await parseCsvText('Name,Email\nAda,ada@example.com\n', { bom: true });
    expect(parsed.columns.name).toBe('Name');
    expect(parsed.rows).toEqual([{ name: 'Ada', phone: '', email: 'ada@example.com' }]);
  });

  it('keeps multibyte text and quoted cells', async () => {
    const parsed = await parseCsvText('Name,Email\n"Łukasz, Jr. ""LJ""",ł@example.com\n');
    expect(parsed.rows[0]).toMatchObject({ name: 'Łukasz, Jr. "LJ"', email: 'ł@example.com' });
  });

  it('handles CRLF line endings', async () => {
    const parsed = await parseCsvText('Name,Phone\r\nAda,0400 000 000\r\nBo,0411 111 111\r\n');
    expect(parsed.rows.map((row) => row.name)).toEqual(['Ada', 'Bo']);
  });

  it('rejects invalid UTF-8', async () => {
    const latin1 = Buffer.concat([
      Buffer.from('Name\nJos'),
      Buffer.from([0xe9]),
      Buffer.from('\n'),
    ]);
    const outcome = await parse('csv', latin1);
    expect(outcome.ok).toBe(false);
    await expectRejected('csv', Buffer.from([0xff, 0xfe, 0x4e, 0x00]), /./);
  });
});

describe('XLSX preflight', () => {
  const xml = (text: string) => Buffer.from(text);

  it('accepts a workbook exceljs wrote', async () => {
    expect((await parseXlsx([['Name'], ['Ada']])).rows).toHaveLength(1);
  });

  it('rejects a non-zip file named .xlsx', async () => {
    await expectRejected('xlsx', Buffer.from('Name,Phone\nAda,0400\n'), COULD_NOT_READ);
    await expectRejected('xlsx', randomBytes(64), COULD_NOT_READ);
    await expectRejected('xlsx', Buffer.alloc(0), COULD_NOT_READ);
  });

  it('rejects a truncated zip', async () => {
    const whole = await buildXlsx([['Name'], ['Ada']]);
    await expectRejected('xlsx', whole.subarray(0, Math.floor(whole.length / 2)), COULD_NOT_READ);
  });

  it('rejects a zip bomb: a highly compressible entry over the 20 MB inflate budget', async () => {
    const bomb = zipWith([
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(25 * 1024 * 1024, 0x20) },
    ]);
    // Small on disk, large when inflated: the file itself is under the 5 MB size limit.
    expect(bomb.length).toBeLessThan(1024 * 1024);
    await expectRejected('xlsx', bomb, COULD_NOT_READ);
  });

  it('never trusts the declared sizes: a bomb that declares 1 byte is still rejected', async () => {
    const liar = zipWith([
      {
        name: 'xl/worksheets/sheet1.xml',
        data: Buffer.alloc(25 * 1024 * 1024, 0x20),
        declaredUncompressedSize: 1,
      },
    ]);
    await expectRejected('xlsx', liar, COULD_NOT_READ);
  });

  it('counts the budget across entries, not per entry', async () => {
    const chunk = Buffer.alloc(8 * 1024 * 1024, 0x20);
    const spread = zipWith([
      { name: 'xl/worksheets/sheet1.xml', data: chunk },
      { name: 'xl/worksheets/sheet2.xml', data: chunk },
      { name: 'xl/worksheets/sheet3.xml', data: chunk },
    ]);
    await expectRejected('xlsx', spread, COULD_NOT_READ);
  });

  it('rejects more than 200 entries', async () => {
    const entries: Array<ZipEntry> = Array.from({ length: 201 }, (_, index) => ({
      name: `xl/extra/part-${index}.bin`,
      data: Buffer.from('x'),
      method: 0,
    }));
    await expectRejected('xlsx', buildZip(entries), COULD_NOT_READ);
  });

  it('parses a complete workbook that sits exactly at the 200-entry limit', async () => {
    const fillers: Array<ZipEntry> = Array.from({ length: 196 }, (_, index) => ({
      name: `docProps/filler-${index}.bin`,
      data: Buffer.from('x'),
      method: 0,
    }));
    const bytes = buildXlsxParts({
      sheetInner: inlineRows([['Name'], ['Ada']]),
      extraEntries: fillers,
    });
    const outcome = await parse('xlsx', bytes);
    expect(outcome.ok && outcome.data.rows).toEqual([{ name: 'Ada', phone: '', email: '' }]);
  });

  it('rejects an XML part with a DOCTYPE, in any case', async () => {
    for (const declaration of ['<!DOCTYPE foo>', '<!doctype foo>', '<!DocType foo [ ]>']) {
      await expectRejected(
        'xlsx',
        zipWith([{ name: 'xl/worksheets/sheet1.xml', data: xml(`${declaration}<worksheet/>`) }]),
        COULD_NOT_READ
      );
    }
  });

  it('rejects an ENTITY declaration, and checks .rels parts and nested parts too', async () => {
    const entity = xml('<?xml version="1.0"?><!ENTITY xxe SYSTEM "file:///etc/passwd">');
    await expectRejected(
      'xlsx',
      zipWith([{ name: 'xl/sharedStrings.xml', data: entity }]),
      COULD_NOT_READ
    );
    await expectRejected('xlsx', zipWith([{ name: '_rels/.rels', data: entity }]), COULD_NOT_READ);
    await expectRejected(
      'xlsx',
      zipWith([{ name: 'xl/worksheets/_rels/sheet1.xml.rels', data: xml('<!eNtItY a "b">') }]),
      COULD_NOT_READ
    );
    // The declaration may sit anywhere in a large part, not only at the start.
    await expectRejected(
      'xlsx',
      zipWith([
        {
          name: 'xl/worksheets/sheet1.xml',
          data: Buffer.concat([Buffer.alloc(100_000, 0x20), xml('<!DOCTYPE x>')]),
        },
      ]),
      COULD_NOT_READ
    );
  });

  it('rejects a stored (uncompressed) part with a DOCTYPE as well', async () => {
    await expectRejected(
      'xlsx',
      zipWith([{ name: 'xl/workbook.xml', data: xml('<!DOCTYPE x>'), method: 0 }]),
      COULD_NOT_READ
    );
  });

  it('rejects a compression method other than stored or deflate', async () => {
    for (const method of [9, 12, 14, 93, 99]) {
      await expectRejected(
        'xlsx',
        zipWith([{ name: 'xl/worksheets/sheet1.xml', data: xml('<worksheet/>'), method }]),
        COULD_NOT_READ
      );
    }
  });

  it('rejects an encrypted entry', async () => {
    await expectRejected(
      'xlsx',
      zipWith([{ name: 'xl/worksheets/sheet1.xml', data: xml('<worksheet/>'), flags: 0x0001 }]),
      COULD_NOT_READ
    );
  });

  it('rejects a zip64 archive', async () => {
    await expectRejected(
      'xlsx',
      zipWith([{ name: 'xl/worksheets/sheet1.xml', data: xml('<worksheet/>'), zip64: true }]),
      COULD_NOT_READ
    );
  });

  it('rejects an entry whose data does not inflate', async () => {
    const good = zipWith([{ name: 'xl/worksheets/sheet1.xml', data: xml('<worksheet/>') }]);
    const broken = Buffer.from(good);
    // Corrupt the deflate payload of the last local entry (after its 30-byte header and name).
    const marker =
      broken.indexOf(Buffer.from('xl/worksheets/sheet1.xml')) + 'xl/worksheets/sheet1.xml'.length;
    broken.fill(0xff, marker, marker + 4);
    await expectRejected('xlsx', broken, COULD_NOT_READ);
  });
});

describe('failure messages do not echo file content', () => {
  it('names neither a cell value nor a header', async () => {
    const outcome = await parse(
      'xlsx',
      zipWith([
        {
          name: 'xl/worksheets/sheet1.xml',
          data: Buffer.from('<!DOCTYPE SENTINEL_CELL_VALUE_9F3A>'),
        },
      ])
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.message).not.toContain('SENTINEL_CELL_VALUE_9F3A');
    const noName = await parse('csv', csvBytes('SENTINEL_HEADER_7C1B,Phone\nx,y\n'));
    expect(noName.ok).toBe(false);
    if (!noName.ok) expect(noName.message).not.toContain('SENTINEL_HEADER_7C1B');
  });
});

// ---- plan.md 13.6: design-check changes ---------------------------------------------------------

const SHEET_ONE = 'xl/worksheets/sheet1.xml';
const SHEET_TWO = 'xl/worksheets/sheet2.xml';
const BENIGN_SHEET = sheetXml(
  '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c></row></sheetData>'
);

describe('zip structure agrees with JSZip', () => {
  const sheet = { name: SHEET_ONE, data: BENIGN_SHEET };

  it('rejects data appended after the end-of-central-directory record', async () => {
    await expectRejected(
      'xlsx',
      zipWith([sheet], { appendAfterEnd: Buffer.from('PK\x03\x04appended-payload') }),
      COULD_NOT_READ
    );
    // Even a single stray byte.
    await expectRejected(
      'xlsx',
      zipWith([sheet], { appendAfterEnd: Buffer.from([0]) }),
      COULD_NOT_READ
    );
  });

  it('rejects an end record whose comment length does not end at EOF', async () => {
    await expectRejected('xlsx', zipWith([sheet], { declaredCommentLength: 40 }), COULD_NOT_READ);
  });

  it('rejects a central directory whose offset plus size does not equal the end record offset', async () => {
    await expectRejected('xlsx', zipWith([sheet], { cdOffsetDelta: 1 }), COULD_NOT_READ);
    await expectRejected('xlsx', zipWith([sheet], { cdOffsetDelta: -1 }), COULD_NOT_READ);
    await expectRejected('xlsx', zipWith([sheet], { cdSizeDelta: 1 }), COULD_NOT_READ);
    await expectRejected('xlsx', zipWith([sheet], { cdSizeDelta: -2 }), COULD_NOT_READ);
  });

  it('rejects a local header whose name differs from its central entry', async () => {
    await expectRejected(
      'xlsx',
      zipWith([{ ...sheet, localName: 'xl/worksheets/other.xml' }]),
      COULD_NOT_READ
    );
    // Same length, different bytes: the check compares the name, not just its length.
    await expectRejected(
      'xlsx',
      zipWith([{ ...sheet, localName: 'xl/worksheets/sheet9.xml' }]),
      COULD_NOT_READ
    );
  });

  it('rejects a local header whose method or flags differ from its central entry', async () => {
    await expectRejected('xlsx', zipWith([{ ...sheet, localMethod: 0 }]), COULD_NOT_READ);
    await expectRejected('xlsx', zipWith([{ ...sheet, localFlags: 0x0800 }]), COULD_NOT_READ);
  });

  it('rejects an inflated size that differs from the declared size', async () => {
    const data = Buffer.from('<worksheet>padding padding padding</worksheet>');
    for (const declared of [1, data.length - 1, data.length + 1, data.length * 100]) {
      await expectRejected(
        'xlsx',
        zipWith([{ name: SHEET_ONE, data, declaredUncompressedSize: declared }]),
        COULD_NOT_READ
      );
    }
  });

  it('rejects zip64 markers: 0xFFFF in the end record, a zip64 locator, and 0xFFFFFFFF sizes', async () => {
    await expectRejected('xlsx', zipWith([sheet], { eocdEntryCount: 0xffff }), COULD_NOT_READ);
    await expectRejected('xlsx', zipWith([sheet], { zip64Locator: true }), COULD_NOT_READ);
    await expectRejected('xlsx', zipWith([{ ...sheet, zip64: true }]), COULD_NOT_READ);
  });

  it('uses the last end-of-central-directory signature: a decoy in a part does not stop a complete workbook parsing', async () => {
    // A fake record hidden in a stored part's data, before the genuine one.
    const decoy = Buffer.concat([Buffer.from('PK\x05\x06'), Buffer.alloc(18)]);
    const bytes = buildXlsxParts({
      sheetInner: inlineRows([['Name'], ['Ada']]),
      extraEntries: [{ name: 'xl/media/decoy.bin', data: decoy, method: 0 }],
    });
    const outcome = await parse('xlsx', bytes);
    expect(outcome.ok && outcome.data.rows).toEqual([{ name: 'Ada', phone: '', email: '' }]);
  });
});

describe('inflate budget (10 MB)', () => {
  it('rejects a single entry that inflates past 10 MB', async () => {
    const bytes = zipWith([{ name: SHEET_ONE, data: Buffer.alloc(11 * 1024 * 1024, 0x20) }]);
    expect(bytes.length).toBeLessThan(1024 * 1024);
    await expectRejected('xlsx', bytes, COULD_NOT_READ);
  });

  it('rejects several entries that are each small but together exceed 10 MB', async () => {
    const part = Buffer.alloc(3 * 1024 * 1024 + 512 * 1024, 0x20);
    await expectRejected(
      'xlsx',
      zipWith([
        { name: SHEET_ONE, data: part },
        { name: SHEET_TWO, data: part },
        { name: 'xl/worksheets/sheet3.xml', data: part },
      ]),
      COULD_NOT_READ
    );
  });
});

describe('XML part encoding', () => {
  it('rejects an XML part with a UTF-16 byte-order mark', async () => {
    const utf16le = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('<worksheet/>', 'utf16le'),
    ]);
    const utf16be = Buffer.concat([
      Buffer.from([0xfe, 0xff]),
      Buffer.from([0x00, 0x3c, 0x00, 0x77]),
    ]);
    for (const data of [utf16le, utf16be]) {
      await expectRejected('xlsx', zipWith([{ name: SHEET_ONE, data }]), COULD_NOT_READ);
      await expectRejected(
        'xlsx',
        zipWith([{ name: 'xl/sharedStrings.xml', data }]),
        COULD_NOT_READ
      );
    }
  });

  it('rejects UTF-16 text that hides a DOCTYPE from a byte match', async () => {
    const hidden = Buffer.from('<!DOCTYPE x><worksheet/>', 'utf16le');
    await expectRejected('xlsx', zipWith([{ name: SHEET_ONE, data: hidden }]), COULD_NOT_READ);
  });

  it('rejects an XML or .rels part containing a NUL byte', async () => {
    const withNul = Buffer.concat([
      Buffer.from('<worksheet>'),
      Buffer.from([0]),
      Buffer.from('</worksheet>'),
    ]);
    await expectRejected('xlsx', zipWith([{ name: SHEET_ONE, data: withNul }]), COULD_NOT_READ);
    await expectRejected('xlsx', zipWith([{ name: '_rels/.rels', data: withNul }]), COULD_NOT_READ);
    await expectRejected(
      'xlsx',
      zipWith([{ name: 'xl/workbook.xml', data: withNul, method: 0 }]),
      COULD_NOT_READ
    );
  });
});

describe('a workbook at the caps', () => {
  it('parses successfully with 10,000 merged and 10,000 validated cells across two sheets, 16384 columns and a cell at XFD1048576', async () => {
    const ExcelJS = (await import('exceljs')).default;
    const workbook = new ExcelJS.Workbook();
    for (const title of ['People', 'Second']) {
      const sheet = workbook.addWorksheet(title);
      sheet.getCell('A1').value = 'Name';
      sheet.getCell('B1').value = 'Phone';
      sheet.getCell('A2').value = `Ada ${title}`;
      sheet.getCell('B2').value = '0400 000 000';
      // Workbook totals are 10,000 cells each for merges and validations: 5,000 per sheet.
      sheet.mergeCells('E5:CZ54');
      sheet.dataValidations.add('E110:CZ159', {
        type: 'list',
        allowBlank: true,
        formulae: ['"a,b"'],
      });
      sheet.getColumn(16384).width = 12;
      sheet.getCell('XFD1048576').value = 'edge';
    }
    const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
    const outcome = await parse('xlsx', bytes);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.data.rows).toEqual([{ name: 'Ada People', phone: '0400 000 000', email: '' }]);
    }
  });
});

describe('cell to text: control characters and bidi (plan 13.6)', () => {
  it('replaces control characters with a space and collapses runs of spaces (CSV)', async () => {
    const dirty = 'Ada\tLovelace\r\nJr\u0000x\u007fy\u0085z\u0001\u001f  end';
    const parsed = await parseCsvText(`Name,Email\n"${dirty}","a\u0007@example.com"\n`);
    expect(parsed.rows[0]?.name).toBe('Ada Lovelace Jr x y z end');
    expect(parsed.rows[0]?.email).toBe('a @example.com');
    // No control character survives anywhere in the response.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
    expect(JSON.stringify(parsed)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it('replaces tab and line breaks in an XLSX cell', async () => {
    const parsed = await parseXlsx([['Name'], ['Ada\tLovelace\r\nJr\nIII']]);
    expect(parsed.rows[0]?.name).toBe('Ada Lovelace Jr III');
  });

  it('drops the bidi controls U+202A-202E and U+2066-2069 without leaving a space', async () => {
    const bidi = ['‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩'];
    const parsed = await parseCsvText(`Name\n"A${bidi.join('B')}C"\n`);
    // Nine controls joined by eight B's, all controls dropped.
    expect(parsed.rows[0]?.name).toBe(`A${'B'.repeat(8)}C`);
    const xlsx = await parseXlsx([['Name'], [`gpj.${'‮'}exe`]]);
    expect(xlsx.rows[0]?.name).toBe('gpj.exe');
  });

  it('keeps + = - @ at the start of a value as text', async () => {
    const parsed = await parseCsvText(
      'Name,Phone,Email\n=SUM(A1),+61 400 000 000,@home\n-Bo,+61400000000,-x@example.com\n'
    );
    expect(parsed.rows[0]).toEqual({ name: '=SUM(A1)', phone: '+61 400 000 000', email: '@home' });
    expect(parsed.rows[1]).toEqual({ name: '-Bo', phone: '+61400000000', email: '-x@example.com' });
    const xlsx = await parseXlsx([
      ['Name', 'Phone'],
      ['=x', '+61 400 000 000'],
    ]);
    expect(xlsx.rows[0]).toEqual({ name: '=x', phone: '+61 400 000 000', email: '' });
  });
});

describe('cell to text: numbers and formula results (plan 13.6)', () => {
  it('left-pads a numeric phone to the length of a plain run-of-zeros format', async () => {
    const parsed = await parseXlsx([
      ['Name', 'Phone'],
      ['Mobile', { value: 412345678, numFmt: '0000000000' }],
      ['Short', { value: 7, numFmt: '000' }],
      ['Already full', { value: 1234567890, numFmt: '0000000000' }],
      ['No format', 412345678],
      ['Other format', { value: 412345678, numFmt: '#,##0' }],
    ]);
    expect(parsed.rows.map((row) => row.phone)).toEqual([
      '0412345678',
      '007',
      '1234567890',
      '412345678',
      '412345678',
    ]);
  });

  it('applies the same rules to a formula cached result that is a number, a date, an error or text with controls (exceljs cannot write a rich-text result)', async () => {
    const parsed = await parseXlsx([
      ['Name', 'Phone', 'Email'],
      [
        { formula: 'A9', result: 'Cached\tName' },
        { formula: 'B9', result: { error: '#DIV/0!' } },
        { formula: 'C9', result: new Date(Date.UTC(2026, 11, 9)) },
      ],
      [
        { formula: 'A9', result: '  Cached\u202eResult\n' },
        { formula: 'B9', result: 412345678 },
        { formula: 'C9' },
      ],
    ]);
    expect(parsed.rows[0]).toEqual({ name: 'Cached Name', phone: '', email: '46365' });
    expect(parsed.rows[1]).toEqual({ name: 'CachedResult', phone: '412345678', email: '' });
    expect(JSON.stringify(parsed)).not.toMatch(/DIV|A9|B9|C9/);
  });
});

// ---- plan.md 13.7: our own bounded reader ------------------------------------------------------

const ADA = { name: 'Ada', phone: '0400 000 000', email: '' };
const NAME_PHONE = inlineRows([
  ['Name', 'Phone'],
  ['Ada', '0400 000 000'],
]);
const ANY_REJECTION = /could not read this file|too complex to read/i;
const SLOW_MS = 4000;

/** Parses and asserts the result is correct and came back quickly. */
async function expectParsesQuickly(bytes: Buffer, rows: Array<Record<string, string>> = [ADA]) {
  const started = Date.now();
  const outcome = await parse('xlsx', bytes);
  expect(Date.now() - started).toBeLessThan(SLOW_MS);
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.data.rows).toEqual(rows);
}

async function expectRejection(bytes: Buffer) {
  const outcome = await parse('xlsx', bytes);
  expect(outcome.ok, 'the file must not parse').toBe(false);
  if (!outcome.ok) expect(outcome.message).toMatch(ANY_REJECTION);
}

const sheetDoc = (inner: string) =>
  `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${inner}</worksheet>`;
const inline = (ref: string, text: string) =>
  `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const ROW_ADA = `<sheetData><row r="1">${inline('A1', 'Name')}${inline('B1', 'Phone')}</row><row r="2">${inline('A2', 'Ada')}${inline('B2', '0400 000 000')}</row></sheetData>`;

describe('XLSX parts the reader never expands (plan 13.7)', () => {
  const HUGE_REF = 'A1:XFD1048576';
  it('accepts huge merges, validations, columns and defined names, and returns the rows', async () => {
    const inner =
      `<cols><col min="1" max="2000000000" width="10"/></cols>${ROW_ADA}` +
      `<mergeCells count="1"><mergeCell ref="${HUGE_REF}"/></mergeCells>` +
      `<dataValidations count="1"><dataValidation type="list" sqref="${HUGE_REF}"><formula1>"a"</formula1></dataValidation></dataValidations>`;
    await expectParsesQuickly(
      buildXlsxParts({
        sheetDocument: sheetDoc(inner),
        definedNames: `<definedName name="Everything">Sheet1!$A$1:$XFD$1048576</definedName><definedName name="_xlnm.Print_Area" localSheetId="0">Sheet1!$A:$XFD</definedName>`,
      })
    );
  });

  it('accepts many merges and a large sqref list, in a second worksheet too', async () => {
    const merges = Array.from(
      { length: 5000 },
      (_, i) => `<mergeCell ref="A${i + 1}:XFD${i + 1}"/>`
    ).join('');
    const sqref = Array.from({ length: 5000 }, (_, i) => `B${i + 1}:XFD${i + 1}`).join(' ');
    const heavy = sheetDoc(
      `${ROW_ADA}<mergeCells count="5000">${merges}</mergeCells><dataValidations count="1"><dataValidation type="list" sqref="${sqref}"><formula1>"a"</formula1></dataValidation></dataValidations>`
    );
    await expectParsesQuickly(
      buildXlsxParts({
        sheetDocument: heavy,
        extraEntries: [{ name: 'xl/worksheets/sheet2.xml', data: Buffer.from(heavy) }],
      })
    );
  });
});

describe('accepted XLSX features (harmless; each must parse with the right rows)', () => {
  const sharedStrings = (count: number, values: Record<number, string> = {}) =>
    `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${count}" uniqueCount="${count}">${Array.from(
      { length: count },
      (_, index) => `<si><t>${values[index] ?? 'x'}</t></si>`
    ).join('')}</sst>`;

  const accepted: Array<{
    label: string;
    bytes: () => Buffer;
    rows?: Array<Record<string, string>>;
  }> = [
    {
      label: 'single-quoted attributes everywhere',
      bytes: () =>
        buildXlsxParts({
          sheetDocument: `<?xml version='1.0'?><worksheet xmlns='http://schemas.openxmlformats.org/spreadsheetml/2006/main'><sheetData><row r='1'><c r='A1' t='inlineStr'><is><t>Name</t></is></c><c r='B1' t='inlineStr'><is><t>Phone</t></is></c></row><row r='2'><c r='A2' t='inlineStr'><is><t>Ada</t></is></c><c r='B2' t='inlineStr'><is><t>0400 000 000</t></is></c></row></sheetData></worksheet>`,
        }),
    },
    {
      label: 'a single-quoted attribute with a 2 MB value',
      bytes: () =>
        buildXlsxParts({
          sheetDocument: sheetDoc(
            `<sheetData><row r="1">${inline('A1', 'Name')}${inline('B1', 'Phone')}</row><row r="2" junk='${'x'.repeat(2_000_000)}'>${inline('A2', 'Ada')}${inline('B2', '0400 000 000')}</row></sheetData>`
          ),
        }),
    },
    {
      label: 'x:-prefixed elements in the worksheet and the workbook',
      bytes: () =>
        buildXlsxParts({
          workbookXml: `<?xml version="1.0"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="S" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>`,
          sheetDocument: `<?xml version="1.0"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>Name</x:t></x:is></x:c><x:c r="B1" t="inlineStr"><x:is><x:t>Phone</x:t></x:is></x:c></x:row><x:row r="2"><x:c r="A2" t="inlineStr"><x:is><x:t>Ada</x:t></x:is></x:c><x:c r="B2" t="inlineStr"><x:is><x:t>0400 000 000</x:t></x:is></x:c></x:row></x:sheetData></x:worksheet>`,
        }),
    },
    {
      label: 'predefined entities and numeric character references',
      bytes: () =>
        buildXlsxParts({
          sheetInner: inlineRows([
            ['Name'],
            ['A&amp;B &lt;&#65;&#x42;&gt; &quot;q&quot; &apos;s&apos; &#x1F600;'],
          ]),
        }),
      rows: [{ name: `A&B <AB> "q" 's' \u{1F600}`, phone: '', email: '' }],
    },
    {
      label: 'CDATA, comments and processing instructions',
      bytes: () =>
        buildXlsxParts({
          sheetDocument: sheetDoc(
            `<!-- a comment --><?proc data?><sheetData><row r="1">${inline('A1', 'Name')}</row><row r="2"><c r="A2" t="inlineStr"><is><t><![CDATA[Ada <&> ]]>Lovelace</t></is></c></row></sheetData>`
          ),
        }),
      rows: [{ name: 'Ada <&> Lovelace', phone: '', email: '' }],
    },
    {
      label:
        'the first worksheet chosen through workbook rels, with sheet2.xml listed first in the zip',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          sheetPath: 'xl/worksheets/sheet1.xml',
          extraEntries: [
            {
              name: 'xl/worksheets/sheet2.xml',
              data: Buffer.from(sheetXml(inlineRows([['Name'], ['Wrong Sheet']]))),
            },
          ],
          extraFirst: true,
        }),
    },
    {
      label: 'a worksheet part with a name that is not sheetN.xml',
      bytes: () =>
        buildXlsxParts({ sheetInner: NAME_PHONE, sheetPath: 'xl/worksheets/data-export.xml' }),
    },
    {
      label: 'a shared string index far beyond the rows read (99,999 strings)',
      bytes: () => {
        const rows = `<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>99998</v></c></row></sheetData>`;
        return buildXlsxParts({
          sheetInner: rows,
          sharedStrings: sharedStrings(99_999, {
            0: 'Name',
            1: 'Phone',
            2: 'Ada',
            99998: '0400 000 000',
          }),
        });
      },
    },
    {
      label: 'a literal 20-digit numeric value keeps every digit',
      bytes: () =>
        buildXlsxParts({
          sheetInner: `<sheetData><row r="1">${inline('A1', 'Name')}${inline('B1', 'Phone')}</row><row r="2">${inline('A2', 'Ada')}<c r="B2"><v>12345678901234567890</v></c></row></sheetData>`,
        }),
      rows: [{ name: 'Ada', phone: '12345678901234567890', email: '' }],
    },
    {
      label: 'a formula cell: the cached value, never the formula',
      bytes: () =>
        buildXlsxParts({
          sheetInner: `<sheetData><row r="1">${inline('A1', 'Name')}</row><row r="2"><c r="A2" t="str"><f>CONCATENATE("SECRET","x")</f><v>Ada</v></c></row></sheetData>`,
        }),
      rows: [{ name: 'Ada', phone: '', email: '' }],
    },
    {
      label: 'a workbook with 200 entries',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          extraEntries: Array.from({ length: 196 }, (_, index) => ({
            name: `docProps/f${index}.bin`,
            data: Buffer.from('x'),
            method: 0,
          })),
        }),
    },
  ];

  it.each(accepted)('parses $label', async ({ bytes, rows }) => {
    await expectParsesQuickly(bytes(), rows);
  });

  it('never returns formula text for an accepted formula cell', async () => {
    const outcome = await parse(
      'xlsx',
      buildXlsxParts({
        sheetInner: `<sheetData><row r="1">${inline('A1', 'Name')}</row><row r="2"><c r="A2" t="str"><f>CONCATENATE("SECRET","x")</f><v>Ada</v></c></row></sheetData>`,
      })
    );
    expect(JSON.stringify(outcome)).not.toContain('SECRET');
  });
});

describe('malformed or hostile XLSX is rejected (table)', () => {
  const good = () => buildXlsxParts({ sheetInner: NAME_PHONE });
  /** The byte offsets of a good workbook: first local header, first data, central directory, end. */
  const layout = () => {
    const bytes = good();
    const centralOffset = bytes.readUInt32LE(bytes.length - 22 + 16);
    return { bytes, centralOffset };
  };
  const nameOf = 'xl/worksheets/sheet1.xml';
  const sheetEntry = (extra: Partial<ZipEntry> = {}): ZipEntry => ({
    name: nameOf,
    data: Buffer.from(sheetXml(NAME_PHONE)),
    ...extra,
  });
  // A workbook whose worksheet entry carries the given zip-level quirks.
  function buildZipFrom(extra: Partial<ZipEntry>): Buffer {
    return buildZip([
      {
        name: '[Content_Types].xml',
        data: Buffer.from(
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'
        ),
      },
      { name: 'xl/workbook.xml', data: workbookOf('rId1') },
      { name: 'xl/_rels/workbook.xml.rels', data: relsOf('worksheets/sheet1.xml') },
      sheetEntry(extra),
    ]);
  }
  const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const workbookOf = (id: string) =>
    Buffer.from(
      `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_NS}"><sheets><sheet name="S" sheetId="1" r:id="${id}"/></sheets></workbook>`
    );
  const relsOf = (target: string) =>
    Buffer.from(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="${target}"/></Relationships>`
    );

  /** A workbook whose rels file lists `extraCount` unused relationships and the given raw extras. */
  function buildZipWithRels(extraCount: number, rawExtra = ''): Buffer {
    const filler = Array.from(
      { length: extraCount },
      (_, index) =>
        `<Relationship Id="x${index}" Type="${REL_NS}/image" Target="media/i${index}.png"/>`
    ).join('');
    return buildZip([
      {
        name: '[Content_Types].xml',
        data: Buffer.from(
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'
        ),
      },
      { name: 'xl/workbook.xml', data: workbookOf('rId1') },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: Buffer.from(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/>${filler}${rawExtra}</Relationships>`
        ),
      },
      sheetEntry(),
    ]);
  }
  /** A workbook with the given `<sheet>` elements; rId1 and rId2 both point at real sheet parts. */
  function buildZipWithSheets(sheets: string): Buffer {
    return buildZip([
      {
        name: '[Content_Types].xml',
        data: Buffer.from(
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'
        ),
      },
      {
        name: 'xl/workbook.xml',
        data: Buffer.from(
          `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_NS}"><sheets>${sheets}</sheets></workbook>`
        ),
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: Buffer.from(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL_NS}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`
        ),
      },
      sheetEntry(),
      sheetEntry({ name: 'xl/worksheets/sheet2.xml' }),
    ]);
  }

  const rejected: Array<{ label: string; bytes: () => Buffer }> = [
    // -- one per round-1 Blocker class
    {
      label: 'a Unicode path extra field (0x7075) on the worksheet entry',
      bytes: () =>
        buildZipFrom({
          extra: {
            id: 0x7075,
            data: Buffer.concat([
              Buffer.from([1, 0, 0, 0, 0]),
              Buffer.from('xl/worksheets/other.xml'),
            ]),
          },
        }),
    },
    {
      label: 'a Unicode comment extra field (0x6375)',
      bytes: () =>
        buildZipFrom({ extra: { id: 0x6375, data: Buffer.from([1, 0, 0, 0, 0, 0x78]) } }),
    },
    {
      label: 'a repeated <sheet> declaration',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          workbookXml: `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_NS}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        }),
    },
    // -- truncation
    { label: 'a zip cut mid local header', bytes: () => layout().bytes.subarray(0, 15) },
    {
      label: 'a zip cut mid data',
      bytes: () => layout().bytes.subarray(0, Math.floor(layout().centralOffset / 2)),
    },
    {
      label: 'a zip cut mid central directory',
      bytes: () => layout().bytes.subarray(0, layout().centralOffset + 20),
    },
    {
      label: 'a zip cut inside the end record',
      bytes: () => layout().bytes.subarray(0, layout().bytes.length - 10),
    },
    {
      label: 'a zip missing its last byte',
      bytes: () => layout().bytes.subarray(0, layout().bytes.length - 1),
    },
    // -- local header disagrees with the central entry, one field each
    {
      label: 'a local header with a different name',
      bytes: () => buildZipFrom({ localName: 'xl/worksheets/sheet9.xml' }),
    },
    {
      label: 'a local header with a different method',
      bytes: () => buildZipFrom({ localMethod: 0 }),
    },
    {
      label: 'a local header with a different CRC',
      bytes: () => buildZipFrom({ localCrc: 0x12345678 }),
    },
    {
      label: 'a local header with a different compressed size',
      bytes: () => buildZipFrom({ localCompressedSize: 3 }),
    },
    {
      label: 'a local header with a different uncompressed size',
      bytes: () => buildZipFrom({ localUncompressedSize: 3 }),
    },
    // -- zip-level hazards
    { label: 'zip64 sizes', bytes: () => buildZipFrom({ zip64: true }) },
    {
      label: 'a zip64 end record count',
      bytes: () =>
        buildXlsxParts({ sheetInner: NAME_PHONE, zipOptions: { eocdEntryCount: 0xffff } }),
    },
    {
      label: 'a zip64 locator',
      bytes: () => buildXlsxParts({ sheetInner: NAME_PHONE, zipOptions: { zip64Locator: true } }),
    },
    { label: 'an encrypted entry', bytes: () => buildZipFrom({ flags: 0x0001 }) },
    { label: 'a data descriptor entry (flag bit 3)', bytes: () => buildZipFrom({ flags: 0x0008 }) },
    {
      label: 'a duplicate entry name',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          extraEntries: [
            sheetEntry({ data: Buffer.from(sheetXml(inlineRows([['Name'], ['Other']]))) }),
          ],
        }),
    },
    {
      label: 'names that are equal when case-folded',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          extraEntries: [sheetEntry({ name: 'XL/Worksheets/Sheet1.xml' })],
        }),
    },
    {
      label: 'a hidden local entry between entries',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          extraEntries: [
            {
              name: 'docProps/a.bin',
              data: Buffer.from('a'),
              method: 0,
              hiddenBefore: {
                name: 'xl/worksheets/sheet1.xml',
                data: Buffer.from(sheetXml(inlineRows([['Name'], ['Hidden']]))),
              },
            },
          ],
        }),
    },
    {
      label: 'bytes before the first local entry',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          zipOptions: { leading: Buffer.from('JUNKJUNK') },
        }),
    },
    {
      label: 'bytes after the end record',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          zipOptions: { appendAfterEnd: Buffer.from('tail') },
        }),
    },
    // -- paths
    {
      label: 'a ".." path in the worksheet rel target',
      bytes: () => buildXlsxParts({ sheetInner: NAME_PHONE, sheetTarget: '../../etc/sheet1.xml' }),
    },
    {
      label: 'an absolute path in the worksheet rel target',
      bytes: () =>
        buildXlsxParts({ sheetInner: NAME_PHONE, sheetTarget: '/xl/worksheets/sheet1.xml' }),
    },
    {
      label: 'a rel target that matches no entry',
      bytes: () =>
        buildXlsxParts({ sheetInner: NAME_PHONE, sheetTarget: 'worksheets/missing.xml' }),
    },
    {
      label: 'a ".." entry name',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          extraEntries: [{ name: '../evil.xml', data: Buffer.from('<a/>') }],
        }),
    },
    {
      label: 'an absolute entry name',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          extraEntries: [{ name: '/abs/evil.xml', data: Buffer.from('<a/>') }],
        }),
    },
    {
      label: 'a backslash entry name',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          extraEntries: [{ name: 'xl\\evil.xml', data: Buffer.from('<a/>') }],
        }),
    },
    {
      label: 'a row with more than 16,384 cells',
      bytes: () =>
        buildXlsxParts({
          sheetInner: `<sheetData><row r="1">${inline('A1', 'Name')}</row><row r="2">${'<c t="inlineStr"><is><t>x</t></is></c>'.repeat(16_385)}</row></sheetData>`,
        }),
    },
    {
      label: 'a non-ASCII entry name',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          extraEntries: [{ name: 'xl/caf\u00e9.bin', data: Buffer.from('x'), method: 0 }],
        }),
    },
    {
      label: 'XML nested 65 levels deep',
      bytes: () =>
        buildXlsxParts({
          sheetDocument: sheetDoc(`${'<a>'.repeat(65)}${'</a>'.repeat(65)}${ROW_ADA}`),
        }),
    },
    {
      label: 'an element with 101 attributes',
      bytes: () =>
        buildXlsxParts({
          sheetDocument: sheetDoc(
            `<row ${Array.from({ length: 101 }, (_, index) => `a${index}="1"`).join(' ')}/>${ROW_ADA}`
          ),
        }),
    },
    {
      label: 'more than 1,000 relationships',
      bytes: () => buildZipWithRels(1001),
    },
    {
      label: 'a duplicate sheet name',
      bytes: () =>
        buildZipWithSheets(
          '<sheet name="S" sheetId="1" r:id="rId1"/><sheet name="S" sheetId="2" r:id="rId2"/>'
        ),
    },
    {
      label: 'a duplicate sheetId',
      bytes: () =>
        buildZipWithSheets(
          '<sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="1" r:id="rId2"/>'
        ),
    },
    {
      label: 'a duplicate r:id',
      bytes: () =>
        buildZipWithSheets(
          '<sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="2" r:id="rId1"/>'
        ),
    },
    {
      label: 'a duplicate relationship Id',
      bytes: () =>
        buildZipWithRels(
          0,
          `<Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/>`
        ),
    },
    // -- methods and budgets
    { label: 'an unknown compression method', bytes: () => buildZipFrom({ method: 9 }) },
    {
      label: 'a declared total over 10 MB',
      bytes: () => buildZipFrom({ declaredUncompressedSize: 11 * 1024 * 1024 }),
    },
    {
      label: 'more than 10 MB actually inflated',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          extraEntries: [{ name: 'xl/media/bomb.xml', data: Buffer.alloc(11 * 1024 * 1024, 0x20) }],
        }),
    },
    {
      label: 'more than 200 entries',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          extraEntries: Array.from({ length: 200 }, (_, index) => ({
            name: `docProps/f${index}.bin`,
            data: Buffer.from('x'),
            method: 0,
          })),
        }),
    },
    // -- XML
    {
      label: 'a DOCTYPE in the worksheet',
      bytes: () => buildXlsxParts({ sheetDocument: `<!DOCTYPE x>${sheetDoc(ROW_ADA)}` }),
    },
    {
      label: 'a lowercase doctype in the workbook',
      bytes: () =>
        buildXlsxParts({
          sheetInner: NAME_PHONE,
          workbookXml: `<!doctype x>${workbookOf('rId1')}`,
        }),
    },
    {
      label: 'an ENTITY declaration',
      bytes: () =>
        buildXlsxParts({
          sheetDocument: `<?xml version="1.0"?><!ENTITY xxe SYSTEM "file:///etc/passwd">${sheetDoc(ROW_ADA)}`,
        }),
    },
    {
      label: 'an unclosed element',
      bytes: () => buildXlsxParts({ sheetDocument: '<worksheet><sheetData><row r="1">' }),
    },
    {
      label: 'mismatched tags',
      bytes: () =>
        buildXlsxParts({ sheetDocument: '<worksheet><sheetData></worksheet></sheetData>' }),
    },
    {
      label: 'an unquoted attribute',
      bytes: () => buildXlsxParts({ sheetDocument: sheetDoc('<sheetData><row r=1/></sheetData>') }),
    },
    {
      label: 'an unknown entity',
      bytes: () => buildXlsxParts({ sheetInner: inlineRows([['Name'], ['A&foo;B']]) }),
    },
    {
      label: 'a numeric reference to NUL',
      bytes: () => buildXlsxParts({ sheetInner: inlineRows([['Name'], ['A&#0;B']]) }),
    },
    {
      label: 'a numeric reference to a surrogate',
      bytes: () => buildXlsxParts({ sheetInner: inlineRows([['Name'], ['A&#xD800;B']]) }),
    },
    {
      label: 'a numeric reference past U+10FFFF',
      bytes: () => buildXlsxParts({ sheetInner: inlineRows([['Name'], ['A&#x110000;B']]) }),
    },
    {
      label: 'a UTF-16 worksheet',
      bytes: () =>
        buildZipFrom({
          data: Buffer.concat([
            Buffer.from([0xff, 0xfe]),
            Buffer.from(sheetXml(NAME_PHONE).toString(), 'utf16le'),
          ]),
        }),
    },
    // -- value and structure limits
    {
      label: 'a header row with more than 200 columns',
      bytes: () =>
        buildXlsxParts({
          sheetInner: inlineRows([
            ['Name', ...Array.from({ length: 200 }, (_, index) => `Col${index}`)],
            ['Ada'],
          ]),
        }),
    },
    {
      label: 'an inline cell over 10,000 characters',
      bytes: () => buildXlsxParts({ sheetInner: inlineRows([['Name'], ['a'.repeat(10_001)]]) }),
    },
    {
      label: 'a shared string over 10,000 characters',
      bytes: () =>
        buildXlsxParts({
          sheetInner: `<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row></sheetData>`,
          sharedStrings: `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Name</t></si><si><t>${'a'.repeat(10_001)}</t></si></sst>`,
        }),
    },
    {
      label: 'more than 100,000 <si> shared strings',
      bytes: () =>
        buildXlsxParts({
          sheetInner: `<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row></sheetData>`,
          sharedStrings: `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Name</t></si><si><t>Ada</t></si>${'<si><t/></si>'.repeat(100_000)}</sst>`,
        }),
    },
  ];

  it.each(rejected)('rejects $label', async ({ bytes }) => {
    await expectRejection(bytes());
  });
});

describe('a small CSV of tiny rows is stopped early (plan 13.7)', () => {
  it('rejects 5 MB of one-character rows at the 51st contact, without building the matrix', async () => {
    const body = Buffer.from(`Name\n${'a\n'.repeat(2_621_000)}`);
    expect(body.length).toBeGreaterThan(5 * 1024 * 1024 - 1024);
    const started = Date.now();
    expect(body.length).toBeLessThanOrEqual(5 * 1024 * 1024);
    const outcome = await parse('csv', body);
    expect(Date.now() - started).toBeLessThan(SLOW_MS);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.message).toMatch(/more than 50 contacts/);
  });

  it('finishes 5 MB of blank lines, reporting no contacts', async () => {
    const started = Date.now();
    const outcome = await parse('csv', Buffer.from(`Name\n${'\n'.repeat(5 * 1024 * 1024 - 8)}`));
    expect(Date.now() - started).toBeLessThan(SLOW_MS);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.message).toMatch(/No contacts found/);
  });

  it('keeps the first 50 contacts of an exactly-50-row file among many blank rows', async () => {
    const lines = Array.from({ length: 50 }, (_, index) => `C${index}\n\n`).join('');
    const outcome = await parse('csv', Buffer.from(`Name\n${lines}`));
    expect(outcome.ok && outcome.data.rows).toHaveLength(50);
  });
});
