// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as sheetModule from '../../apps/web/src/lib/uhp-import-sheet.server';
import {
  type SheetCell,
  type ZipEntry,
  buildXlsx,
  buildZip,
  csvBytes,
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

  it('writes a date as YYYY-MM-DD, and leaves booleans and errors blank', async () => {
    const parsed = await parseXlsx([
      ['Name', 'Phone', 'Email'],
      ['Ada', new Date(Date.UTC(2026, 11, 9)), true],
      ['Bo', { error: '#N/A' }, false],
    ]);
    expect(parsed.rows[0]).toEqual({ name: 'Ada', phone: '2026-12-09', email: '' });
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

  it('does not reject an archive at the 200-entry limit on count alone', async () => {
    const entries: Array<ZipEntry> = Array.from({ length: 200 }, (_, index) => ({
      name: `xl/extra/part-${index}.bin`,
      data: Buffer.from('x'),
      method: 0,
    }));
    const outcome = await parse('xlsx', buildZip(entries));
    // Not a real workbook, so it can still fail later, but the entry count is not the reason.
    if (!outcome.ok) expect(outcome.message).toMatch(COULD_NOT_READ);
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

const TOO_COMPLEX = /too complex to read\. Save it as CSV and try again\./i;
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

  it('uses the last end-of-central-directory signature, so a decoy earlier in a part does not help', async () => {
    // A fake record hidden in a part's data, followed by the genuine one.
    const decoy = Buffer.concat([Buffer.from('PK\x05\x06'), Buffer.alloc(18)]);
    const outcome = await parse(
      'xlsx',
      zipWith([{ name: 'xl/media/decoy.bin', data: decoy, method: 0 }, sheet])
    );
    // Accepted or rejected for other reasons, but never because the decoy was taken as the record.
    if (!outcome.ok) expect(outcome.message).toMatch(COULD_NOT_READ);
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

describe('worksheet structure caps', () => {
  // Each is a tiny file that, loaded by exceljs unchecked, would expand hugely.
  const bad: Array<{ label: string; inner: string }> = [
    {
      label: '<col max="2000000000">',
      inner: '<cols><col min="1" max="2000000000" width="10"/></cols><sheetData/>',
    },
    {
      label: '<col max> just past 16384',
      inner: '<cols><col min="1" max="16385" width="10"/></cols><sheetData/>',
    },
    {
      label: '<col min> greater than max',
      inner: '<cols><col min="5" max="3" width="10"/></cols><sheetData/>',
    },
    {
      label: 'a mergeCell of A1:XFD1048576',
      inner: '<sheetData/><mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells>',
    },
    {
      label: 'mergeCells totalling over 10,000 cells in many small ranges',
      inner: `<sheetData/><mergeCells count="101">${Array.from(
        { length: 101 },
        (_, index) => `<mergeCell ref="A${index * 2 + 1}:CV${index * 2 + 1}"/>`
      ).join('')}</mergeCells>`,
    },
    {
      label: 'a dataValidation sqref over 10,000 cells',
      inner:
        '<sheetData/><dataValidations count="1"><dataValidation type="list" sqref="A1:XFD1048576"><formula1>"a,b"</formula1></dataValidation></dataValidations>',
    },
    {
      label: 'dataValidation sqrefs that add up past 10,000 cells',
      inner:
        '<sheetData/><dataValidations count="2"><dataValidation type="list" sqref="A1:CV60 A70:CV130"><formula1>"a"</formula1></dataValidation><dataValidation type="list" sqref="A200:A210"><formula1>"b"</formula1></dataValidation></dataValidations>',
    },
    {
      label: 'a row past 1048576',
      inner:
        '<sheetData><row r="1048577"><c r="A1048577" t="inlineStr"><is><t>x</t></is></c></row></sheetData>',
    },
    {
      label: 'a cell column past XFD',
      inner:
        '<sheetData><row r="1"><c r="XFE1" t="inlineStr"><is><t>x</t></is></c></row></sheetData>',
    },
    {
      label: 'a cell reference past XFD1048576',
      inner:
        '<sheetData><row r="1"><c r="XFE1048577" t="inlineStr"><is><t>x</t></is></c></row></sheetData>',
    },
  ];

  for (const { label, inner } of bad) {
    it(`rejects ${label}, in the first worksheet and in a second one`, async () => {
      const hostile = sheetXml(inner);
      expect(hostile.length).toBeLessThan(4000);
      await expectRejected('xlsx', zipWith([{ name: SHEET_ONE, data: hostile }]), TOO_COMPLEX);
      // The caps cover every worksheet, not only the first: sheet 1 is benign here.
      await expectRejected(
        'xlsx',
        zipWith([
          { name: SHEET_ONE, data: BENIGN_SHEET },
          { name: SHEET_TWO, data: hostile },
        ]),
        TOO_COMPLEX
      );
    });
  }

  // Merge and validation areas, and the merge count, are totals for the whole workbook: a cap per
  // sheet times 200 sheets would still let exceljs expand millions of cells.
  const merge = (ref: string) => `<mergeCell ref="${ref}"/>`;
  const mergeSheet = (...refs: Array<string>) =>
    sheetXml(
      `<sheetData/><mergeCells count="${refs.length}">${refs.map(merge).join('')}</mergeCells>`
    );
  const validationSheet = (sqref: string) =>
    sheetXml(
      `<sheetData/><dataValidations count="1"><dataValidation type="list" sqref="${sqref}"><formula1>"a"</formula1></dataValidation></dataValidations>`
    );

  it('sums merged area across worksheets: 6,000 + 5,000 cells is over the 10,000 total', async () => {
    await expectRejected(
      'xlsx',
      zipWith([
        { name: SHEET_ONE, data: mergeSheet('A1:CV60') },
        { name: SHEET_TWO, data: mergeSheet('A1:CV50') },
      ]),
      TOO_COMPLEX
    );
  });

  it('sums data validation sqref area across worksheets', async () => {
    await expectRejected(
      'xlsx',
      zipWith([
        { name: SHEET_ONE, data: validationSheet('A1:CV60') },
        { name: SHEET_TWO, data: validationSheet('A1:CV50') },
      ]),
      TOO_COMPLEX
    );
  });

  it('sums the merge count across worksheets: 600 + 600 merges is over the 1,000 total', async () => {
    const many = (start: number) =>
      mergeSheet(
        ...Array.from({ length: 600 }, (_, index) => `A${start + index}:B${start + index}`)
      );
    await expectRejected(
      'xlsx',
      zipWith([
        { name: SHEET_ONE, data: many(1) },
        { name: SHEET_TWO, data: many(1) },
      ]),
      TOO_COMPLEX
    );
    // One sheet alone, over 1,000 merges, is rejected too.
    await expectRejected(
      'xlsx',
      zipWith([
        {
          name: SHEET_ONE,
          data: mergeSheet(
            ...Array.from({ length: 1001 }, (_, index) => `A${index + 1}:B${index + 1}`)
          ),
        },
      ]),
      TOO_COMPLEX
    );
  });

  it('accepts totals exactly at the caps when split across two worksheets', async () => {
    const outcome = await parse(
      'xlsx',
      zipWith([
        { name: SHEET_ONE, data: mergeSheet('A1:CV50') },
        { name: SHEET_TWO, data: mergeSheet('A1:CV50') },
      ])
    );
    // Not a real workbook, so it can fail later, but never as "too complex".
    if (!outcome.ok) expect(outcome.message).not.toMatch(TOO_COMPLEX);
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
    expect(parsed.rows[0]).toEqual({ name: 'Cached Name', phone: '', email: '2026-12-09' });
    expect(parsed.rows[1]).toEqual({ name: 'CachedResult', phone: '412345678', email: '' });
    expect(JSON.stringify(parsed)).not.toMatch(/DIV|A9|B9|C9/);
  });
});
