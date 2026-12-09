// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import * as sheetModule from '../../apps/web/src/lib/uhp-import-sheet.server';

vi.mock('server-only', () => ({}));

/**
 * Unit tests for the UHP CSV import parser (plan.md 13.2, 13.5 and 13.8: PR3 ships CSV only).
 * Everything goes through one entry point; the adapter below is the only place that knows the
 * module's export name and result shape.
 */

type ParsedSheet = {
  rows: Array<{ name: string; phone: string; email: string }>;
  columns: { name: string; phone: string | null; email: string | null };
  ignoredColumns: Array<string>;
  skippedBlankRows: number;
};
type Outcome = { ok: true; data: ParsedSheet } | { ok: false; message: string };

const csvBytes = (text: string, options: { bom?: boolean } = {}): Buffer => {
  const body = Buffer.from(text, 'utf8');
  return options.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
};

async function parse(bytes: Buffer): Promise<Outcome> {
  const parser = (sheetModule as unknown as Record<string, unknown>)
    .parseUhpSpreadsheet as (input: {
    bytes: Buffer;
  }) => Promise<unknown>;
  try {
    const result = (await parser({ bytes })) as
      | { ok: true; data: ParsedSheet }
      | { ok: false; error: string };
    return result.ok ? { ok: true, data: result.data } : { ok: false, message: result.error };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

async function parseCsvText(text: string, options: { bom?: boolean } = {}): Promise<ParsedSheet> {
  const outcome = await parse(csvBytes(text, options));
  if (!outcome.ok) throw new Error(`expected a parse, got: ${outcome.message}`);
  return outcome.data;
}

async function expectRejected(bytes: Buffer, message: RegExp) {
  const outcome = await parse(bytes);
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.message).toMatch(message);
}

describe('header mapping', () => {
  it('maps every alias, case-insensitively', async () => {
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
      const parsed = await parseCsvText(`Name,${header}\nAda,ada@example.com\n`);
      expect(parsed.columns.email).toBe(header);
      expect(parsed.rows[0]?.email).toBe('ada@example.com');
    }
  });

  it('trims headers and collapses whitespace, underscores, dashes and dots', async () => {
    const parsed = await parseCsvText(
      '  Full__Name ,Phone.Number,E-mail_Address\nAda,0400 000 000,ada@example.com\n'
    );
    expect(parsed.rows).toEqual([{ name: 'Ada', phone: '0400 000 000', email: 'ada@example.com' }]);
    const spaced = await parseCsvText('contact   name,mobile - number\nBo,0411 111 111\n');
    expect(spaced.rows[0]).toMatchObject({ name: 'Bo', phone: '0411 111 111' });
  });

  it('joins first name and last name (or surname) when there is no name column', async () => {
    const lastName = await parseCsvText(
      'First Name,Last Name,Email\nAda,Lovelace,ada@example.com\n'
    );
    expect(lastName.rows).toEqual([{ name: 'Ada Lovelace', phone: '', email: 'ada@example.com' }]);
    const surname = await parseCsvText('first_name,Surname\nGrace,Hopper\n');
    expect(surname.rows[0]?.name).toBe('Grace Hopper');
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
    expect(parsed.ignoredColumns).toEqual(['Notes', 'Client', 'Phone', 'Region']);
  });

  it('returns null for a phone or email column the file does not have', async () => {
    const parsed = await parseCsvText('Name\nAda\n');
    expect(parsed.columns).toEqual({ name: 'Name', phone: null, email: null });
    expect(parsed.ignoredColumns).toEqual([]);
  });

  it('caps ignored columns at 20 entries of 100 characters, and skips empty headers', async () => {
    const extra = Array.from({ length: 30 }, (_, index) => `Extra ${index + 1}`);
    const header = ['Name', '', ...extra.slice(0, 10), 'L'.repeat(150), ...extra.slice(10)];
    const row = header.map((_, index) => (index === 0 ? 'Ada' : 'x'));
    const parsed = await parseCsvText(`${header.join(',')}\n${row.join(',')}\n`);
    expect(parsed.ignoredColumns).toHaveLength(20);
    expect(parsed.ignoredColumns.every((entry) => entry.length <= 100)).toBe(true);
    expect(parsed.ignoredColumns).not.toContain('');
    expect(parsed.ignoredColumns[10]).toBe('L'.repeat(100));
  });

  it('uses the first non-blank row as the header row', async () => {
    const parsed = await parseCsvText('\n\n,\nName,Email\nAda,ada@example.com\n');
    expect(parsed.rows).toEqual([{ name: 'Ada', phone: '', email: 'ada@example.com' }]);
  });
});

describe('a missing name column', () => {
  it('is rejected with the header hint', async () => {
    await expectRejected(
      csvBytes('Phone,Email\n0400 000 000,a@example.com\n'),
      /No name column found\. Use a header such as Name, Phone, Email\./
    );
  });

  it('is rejected when only a first name column is present', async () => {
    await expectRejected(csvBytes('First Name,Email\nAda,a@example.com\n'), /No name column found/);
  });
});

describe('data rows', () => {
  it('counts a row with other data but no name, phone or email; fully blank lines are not counted', async () => {
    const parsed = await parseCsvText(
      'Name,Phone,Email,Notes\nAda,,,\n,,,only a note\n\n\nBo,0411 111 111,,\n'
    );
    expect(parsed.rows.map((row) => row.name)).toEqual(['Ada', 'Bo']);
    expect(parsed.skippedBlankRows).toBe(1);
  });

  it('keeps a row that has no name, so the grid can ask for it', async () => {
    const parsed = await parseCsvText('Name,Email\n,nameless@example.com\nAda,\n');
    expect(parsed.rows).toEqual([
      { name: '', phone: '', email: 'nameless@example.com' },
      { name: 'Ada', phone: '', email: '' },
    ]);
  });

  const csvOf = (count: number) =>
    `Name,Phone\n${Array.from({ length: count }, (_, index) => `Contact ${index + 1},04${String(index).padStart(8, '0')}`).join('\n')}\n`;

  it('accepts exactly 50 contacts and rejects 51', async () => {
    expect((await parseCsvText(csvOf(50))).rows).toHaveLength(50);
    await expectRejected(
      csvBytes(csvOf(51)),
      /This file has more than 50 contacts\. Split it and import each part\./
    );
  });

  it('does not count blank lines against the 50-contact limit', async () => {
    const lines = Array.from({ length: 50 }, (_, index) => `C${index}\n\n`).join('');
    expect((await parseCsvText(`Name\n${lines}`)).rows).toHaveLength(50);
  });

  it('rejects a file with no contacts', async () => {
    await expectRejected(csvBytes('Name,Phone\n,\n \n'), /No contacts found in this file\./);
    await expectRejected(csvBytes('Name,Phone\n'), /No contacts found/);
  });

  it('truncates a very long value to 1,000 characters', async () => {
    const parsed = await parseCsvText(`Name\n${'N'.repeat(5000)}\n`);
    expect(parsed.rows[0]?.name).toHaveLength(1000);
  });
});

describe('stopping at the 51st contact (no wall-clock threshold)', () => {
  const header = 'Name\n';
  const fifty = Array.from({ length: 50 }, (_, index) => `C${index}\n`).join('');

  it('gives the 51-row rejection however much malformed data follows the 51st contact', async () => {
    // Were the tail read, an unterminated quote would swallow it into one huge field or fail.
    const tails = [
      `"${'x'.repeat(4 * 1024 * 1024)}`,
      '"'.repeat(1024 * 1024),
      `\u0000${'\r'.repeat(1024 * 1024)}`,
      `${'a,'.repeat(1024 * 1024)}`,
    ];
    for (const tail of tails) {
      await expectRejected(csvBytes(`${header}${fifty}C50\n${tail}`), /more than 50 contacts/);
    }
  });

  it('rejects 5 MB of one-character rows at the 51st contact', async () => {
    const body = csvBytes(`Name\n${'a\n'.repeat(2_621_000)}`);
    expect(body.length).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect(body.length).toBeGreaterThan(5 * 1024 * 1024 - 4096);
    await expectRejected(body, /more than 50 contacts/);
  });

  it('is exact at the boundary: 50 contacts then junk that would be a 51st row only if it is a row', async () => {
    // Blank lines and bare separators after the 50th contact are not contacts.
    const parsed = await parseCsvText(`${header}${fifty}\n\n,\n  \n`);
    expect(parsed.rows).toHaveLength(50);
    // A single non-blank line after the 50th is the 51st contact.
    await expectRejected(csvBytes(`${header}${fifty}one more\n`), /more than 50 contacts/);
  });

  it('reports no contacts for 5 MB of blank lines', async () => {
    await expectRejected(
      csvBytes(`Name\n${'\n'.repeat(5 * 1024 * 1024 - 8)}`),
      /No contacts found/
    );
  });
});

describe('cell to text', () => {
  it('replaces control characters with a space and collapses runs of spaces', async () => {
    const dirty = 'Ada\tLovelace\r\nJr\u0000x\u007fy\u0085z\u0001\u001f  end';
    const parsed = await parseCsvText(`Name,Email\n"${dirty}","a\u0007@example.com"\n`);
    expect(parsed.rows[0]?.name).toBe('Ada Lovelace Jr x y z end');
    expect(parsed.rows[0]?.email).toBe('a @example.com');
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
    expect(JSON.stringify(parsed)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it('drops the bidi controls U+202A-202E and U+2066-2069 without leaving a space', async () => {
    const bidi = ['‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩'];
    const parsed = await parseCsvText(`Name\n"A${bidi.join('B')}C"\n`);
    // Nine controls joined by eight B's, all controls dropped.
    expect(parsed.rows[0]?.name).toBe(`A${'B'.repeat(8)}C`);
    expect((await parseCsvText('Name\ngpj.\u202eexe\n')).rows[0]?.name).toBe('gpj.exe');
  });

  it('keeps + = - @ at the start of a value as text', async () => {
    const parsed = await parseCsvText(
      'Name,Phone,Email\n=SUM(A1),+61 400 000 000,@home\n-Bo,+61400000000,-x@example.com\n'
    );
    expect(parsed.rows[0]).toEqual({ name: '=SUM(A1)', phone: '+61 400 000 000', email: '@home' });
    expect(parsed.rows[1]).toEqual({ name: '-Bo', phone: '+61400000000', email: '-x@example.com' });
  });

  it('keeps leading zeros and digits exactly as written', async () => {
    const parsed = await parseCsvText('Name,Phone\nAda,0412345678\nBo,12345678901234567890\n');
    expect(parsed.rows.map((row) => row.phone)).toEqual(['0412345678', '12345678901234567890']);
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
    expect((await parse(latin1)).ok).toBe(false);
    expect((await parse(Buffer.from([0xff, 0xfe, 0x4e, 0x00]))).ok).toBe(false);
  });

  it('is not a zip: a zip signature is rejected by the content check', () => {
    const matches = (sheetModule as unknown as Record<string, unknown>).uhpSheetContentMatches as (
      bytes: Uint8Array
    ) => boolean;
    expect(matches(csvBytes('Name\nAda\n'))).toBe(true);
    expect(matches(Buffer.from('PK\x03\x04rest'))).toBe(false);
    expect(matches(Buffer.from([0xe9, 0x0a]))).toBe(false);
  });
});

describe('failure messages do not echo file content', () => {
  it('names neither a cell value nor a header', async () => {
    const noName = await parse(csvBytes('SENTINEL_HEADER_7C1B,Phone\nSENTINEL_CELL_9F3A,y\n'));
    expect(noName.ok).toBe(false);
    if (!noName.ok) {
      expect(noName.message).not.toContain('SENTINEL_HEADER_7C1B');
      expect(noName.message).not.toContain('SENTINEL_CELL_9F3A');
    }
  });
});
