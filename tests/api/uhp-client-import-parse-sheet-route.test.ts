// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
// `_lib` keeps its real `canWriteUhp`; only the auth lookup is replaced.
vi.mock('../../apps/web/src/app/api/uhp/_lib', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../apps/web/src/app/api/uhp/_lib')>()),
  requireUhpModule: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(),
  createSupabaseAdminClient: vi.fn(),
}));
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/api/rate-limit', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/api/rate-limit')>('@/lib/api/rate-limit');
  return { ...actual, enforceRateLimit: vi.fn(async () => null) };
});
vi.mock('@/lib/storage/upload-staging.server', () => ({
  resolveStagedFormData: vi.fn(async (formData: FormData) => formData),
}));

import { RATE_LIMITS, enforceRateLimit, tooManyRequestsResponse } from '@/lib/api/rate-limit';
import { logActivity } from '@/lib/audit';
import { resolveStagedFormData } from '@/lib/storage/upload-staging.server';
import { requireUhpModule } from '../../apps/web/src/app/api/uhp/_lib';
import { POST } from '../../apps/web/src/app/api/uhp/clients/import/parse-sheet/route';
import { buildXlsx, csvBytes, zipWith } from '../helpers/uhp-sheet-fixtures';

/**
 * Route tests for `POST /api/uhp/clients/import/parse-sheet` (plan.md section 13.2 and 13.5).
 * The request's `formData()` returns a prebuilt form: re-parsing a real multipart body is slow or
 * hangs on some runners (the PR0 CI timeout), and the handler only needs the parsed form. The real
 * parser runs, so the happy paths and the content checks are not stubbed.
 */

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const SIZE_LIMIT = 5 * 1024 * 1024;

type Persona = {
  role: string | null;
  workspaceAccessLevel: 'read' | 'write' | null;
  grantedModules: Array<string>;
};
const WRITER: Persona = { role: 'admin', workspaceAccessLevel: null, grantedModules: [] };
const READ_ONLY: Persona = {
  role: 'workspace_user',
  workspaceAccessLevel: 'read',
  grantedModules: ['client_tracker'],
};

function signIn(persona: Persona = WRITER) {
  vi.mocked(requireUhpModule).mockResolvedValue({
    ok: true,
    context: { admin: {}, supabase: {}, userId: 'user-1', ...persona },
  } as never);
}

const readFormData = vi.fn();

type UploadFile = { name: string; type: string; bytes: Buffer };

/** A `File` whose `arrayBuffer` is observable, so a test can prove nothing was read. */
function makeFile({ name, type, bytes }: UploadFile) {
  const file = new File([new Uint8Array(bytes)], name, { type });
  const arrayBuffer = vi.fn(async () => new Uint8Array(bytes).buffer);
  Object.defineProperty(file, 'arrayBuffer', { value: arrayBuffer });
  return { file, arrayBuffer };
}

function request(form: FormData | Error) {
  const req = new NextRequest('http://localhost/api/uhp/clients/import/parse-sheet', {
    method: 'POST',
  });
  Object.defineProperty(req, 'formData', {
    value: async () => {
      readFormData();
      if (form instanceof Error) throw form;
      return form;
    },
  });
  return req;
}

function upload(...files: Array<UploadFile>) {
  const form = new FormData();
  const made = files.map(makeFile);
  for (const { file } of made) form.append('file', file);
  return { req: request(form), made };
}

const csvFile = (text: string, name = 'contacts.csv', type = 'text/csv'): UploadFile => ({
  name,
  type,
  bytes: csvBytes(text),
});

async function call(...files: Array<UploadFile>) {
  return POST(upload(...files).req);
}

async function expectBadRequest(response: Response, message?: RegExp) {
  expect(response.status).toBe(400);
  const body = (await response.json()) as { error: string };
  expect(typeof body.error).toBe('string');
  if (message) expect(body.error).toMatch(message);
}

const USE_CSV_OR_XLSX = /Use a CSV or XLSX file/;

let consoleSpies: Array<ReturnType<typeof vi.spyOn>> = [];
function loggedText(): string {
  return consoleSpies
    .flatMap((spy) => spy.mock.calls)
    .map((args) =>
      args
        .map((arg) =>
          arg instanceof Error
            ? `${arg.name} ${arg.message} ${arg.stack ?? ''}`
            : typeof arg === 'string'
              ? arg
              : JSON.stringify(arg)
        )
        .join(' ')
    )
    .join('\n');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(enforceRateLimit).mockResolvedValue(null);
  vi.mocked(resolveStagedFormData).mockReset();
  vi.mocked(resolveStagedFormData).mockImplementation(async (formData: FormData) => formData);
  signIn();
  consoleSpies = [
    vi.spyOn(console, 'error').mockImplementation(() => {}),
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'log').mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const spy of consoleSpies) spy.mockRestore();
});

describe('POST /api/uhp/clients/import/parse-sheet: access', () => {
  it('returns 401 when there is no session, before touching the upload', async () => {
    vi.mocked(requireUhpModule).mockResolvedValue({
      ok: false,
      status: 401,
      error: 'Unauthorized',
    } as never);
    const response = await call(csvFile('Name\nAda\n'));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(enforceRateLimit).not.toHaveBeenCalled();
    expect(readFormData).not.toHaveBeenCalled();
  });

  it('returns 403 without the client_tracker module', async () => {
    vi.mocked(requireUhpModule).mockResolvedValue({
      ok: false,
      status: 403,
      error: 'Forbidden',
    } as never);
    const response = await call(csvFile('Name\nAda\n'));
    expect(response.status).toBe(403);
    expect(requireUhpModule).toHaveBeenCalledWith('client_tracker');
    expect(readFormData).not.toHaveBeenCalled();
  });

  it('returns 403 for a read-only workspace user, before the rate limit and the upload', async () => {
    signIn(READ_ONLY);
    const response = await call(csvFile('Name\nAda\n'));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Forbidden' });
    expect(enforceRateLimit).not.toHaveBeenCalled();
    expect(readFormData).not.toHaveBeenCalled();
    expect(resolveStagedFormData).not.toHaveBeenCalled();
  });

  it('charges the bulk-imports limit to the user, and returns its 429 without reading the file', async () => {
    vi.mocked(enforceRateLimit).mockResolvedValueOnce(tooManyRequestsResponse(7 * 60));
    const response = await call(csvFile('Name\nAda\n'));
    expect(response.status).toBe(429);
    expect(enforceRateLimit).toHaveBeenCalledWith(RATE_LIMITS.bulkImports, 'user-1');
    expect(readFormData).not.toHaveBeenCalled();
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/try again in 7 minutes/i);
  });

  it('rate-limits writers on every call and persists nothing', async () => {
    await call(csvFile('Name\nAda\n'));
    expect(enforceRateLimit).toHaveBeenCalledTimes(1);
    expect(logActivity).not.toHaveBeenCalled();
  });
});

describe('POST /api/uhp/clients/import/parse-sheet: the upload', () => {
  it('returns 400 "Invalid upload" when the form cannot be read', async () => {
    const response = await POST(request(new Error('boom')));
    await expectBadRequest(response, /^Invalid upload$/);
  });

  it('returns 400 "Invalid upload" when resolving a staged upload fails', async () => {
    vi.mocked(resolveStagedFormData).mockRejectedValueOnce(new Error('staged file missing'));
    await expectBadRequest(await call(csvFile('Name\nAda\n')), /^Invalid upload$/);
  });

  it('reads the staged form through resolveStagedFormData', async () => {
    await call(csvFile('Name\nAda\n'));
    expect(resolveStagedFormData).toHaveBeenCalledTimes(1);
  });

  it('rejects a request with no file', async () => {
    await expectBadRequest(await POST(request(new FormData())));
  });

  it('rejects two files before any Storage read', async () => {
    await expectBadRequest(await call(csvFile('Name\nAda\n'), csvFile('Name\nBo\n', 'b.csv')));
    expect(resolveStagedFormData).not.toHaveBeenCalled();
  });

  it('rejects a second multipart field of any kind before any Storage read', async () => {
    const form = new FormData();
    form.append('file', makeFile(csvFile('Name\nAda\n')).file);
    form.append('note', 'extra');
    await expectBadRequest(await POST(request(form)));
    const staged = new FormData();
    staged.append(
      '__staged__:file',
      JSON.stringify({ path: 'user-1/b.csv', name: 'b.csv', type: 'text/csv' })
    );
    staged.append(
      '__staged__:other',
      JSON.stringify({ path: 'user-1/c.csv', name: 'c.csv', type: 'text/csv' })
    );
    await expectBadRequest(await POST(request(staged)));
    expect(resolveStagedFormData).not.toHaveBeenCalled();
  });

  it('rejects a file under another field name before any Storage read', async () => {
    const form = new FormData();
    form.append('upload', makeFile(csvFile('Name\nAda\n')).file);
    await expectBadRequest(await POST(request(form)));
    expect(resolveStagedFormData).not.toHaveBeenCalled();
  });

  it('accepts one staged entry and resolves it once', async () => {
    const staged = new FormData();
    staged.append(
      '__staged__:file',
      JSON.stringify({ path: 'user-1/b.csv', name: 'b.csv', type: 'text/csv' })
    );
    vi.mocked(resolveStagedFormData).mockImplementationOnce(async () => {
      const resolved = new FormData();
      resolved.append('file', makeFile(csvFile('Name\nAda\n')).file);
      return resolved;
    });
    const response = await POST(request(staged));
    expect(response.status).toBe(200);
    expect(resolveStagedFormData).toHaveBeenCalledTimes(1);
  });

  it('rejects a text field posted as the file', async () => {
    const form = new FormData();
    form.append('file', 'Name\nAda\n');
    await expectBadRequest(await POST(request(form)));
  });
});

describe('POST /api/uhp/clients/import/parse-sheet: type checks', () => {
  it.each([
    ['an unsupported extension', 'contacts.txt', 'text/plain', Buffer.from('Name\nAda\n')],
    [
      'the legacy .xls extension',
      'contacts.xls',
      'application/vnd.ms-excel',
      Buffer.from('Name\n'),
    ],
    ['no extension', 'contacts', 'text/csv', Buffer.from('Name\nAda\n')],
    ['a double extension', 'contacts.csv.exe', 'text/csv', Buffer.from('Name\nAda\n')],
    ['a CSV with an image MIME type', 'contacts.csv', 'image/png', Buffer.from('Name\nAda\n')],
    ['a CSV with the XLSX MIME type', 'contacts.csv', XLSX_MIME, Buffer.from('Name\nAda\n')],
    ['an XLSX with a CSV MIME type', 'contacts.xlsx', 'text/csv', Buffer.from('PK\x03\x04')],
    ['an XLSX with a PDF MIME type', 'contacts.xlsx', 'application/pdf', Buffer.from('PK\x03\x04')],
  ])('rejects %s', async (_label, name, type, bytes) => {
    await expectBadRequest(await call({ name, type, bytes }), USE_CSV_OR_XLSX);
  });

  it('rejects an .xlsx whose content is not a zip', async () => {
    await expectBadRequest(
      await call({
        name: 'contacts.xlsx',
        type: XLSX_MIME,
        bytes: Buffer.from('Name,Phone\nAda,1\n'),
      }),
      USE_CSV_OR_XLSX
    );
  });

  it('rejects a .csv whose content is a zip', async () => {
    const zip = await buildXlsx([['Name'], ['Ada']]);
    await expectBadRequest(
      await call({ name: 'contacts.csv', type: 'text/csv', bytes: zip }),
      USE_CSV_OR_XLSX
    );
  });

  it('rejects a .csv that is not valid UTF-8', async () => {
    const latin1 = Buffer.concat([
      Buffer.from('Name\nJos'),
      Buffer.from([0xe9]),
      Buffer.from('\n'),
    ]);
    await expectBadRequest(
      await call({ name: 'contacts.csv', type: 'text/csv', bytes: latin1 }),
      USE_CSV_OR_XLSX
    );
  });

  it.each(['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain', ''])(
    'accepts a CSV with the MIME type "%s"',
    async (type) => {
      const response = await call(csvFile('Name\nAda\n', 'contacts.csv', type));
      expect(response.status).toBe(200);
    }
  );

  it('picks the parser by extension, case-insensitively', async () => {
    expect((await call(csvFile('Name\nAda\n', 'CONTACTS.CSV'))).status).toBe(200);
    const bytes = await buildXlsx([['Name'], ['Ada']]);
    expect((await call({ name: 'Contacts.XLSX', type: XLSX_MIME, bytes })).status).toBe(200);
    expect((await call({ name: 'contacts.xlsx', type: '', bytes })).status).toBe(200);
  });
});

describe('POST /api/uhp/clients/import/parse-sheet: size', () => {
  it('rejects an empty file', async () => {
    await expectBadRequest(await call(csvFile('')));
  });

  it('rejects a file over 5 MB without reading it', async () => {
    const { req, made } = upload({
      name: 'big.csv',
      type: 'text/csv',
      bytes: Buffer.alloc(SIZE_LIMIT + 1, 0x61),
    });
    await expectBadRequest(await POST(req));
    expect(made[0]?.arrayBuffer).not.toHaveBeenCalled();
  });

  it('accepts a file of exactly 5 MB', async () => {
    const header = Buffer.from('Name\nAda\n');
    const filler = Buffer.alloc(SIZE_LIMIT - header.length, 0x0a);
    const response = await call({
      name: 'edge.csv',
      type: 'text/csv',
      bytes: Buffer.concat([header, filler]),
    });
    expect(response.status).toBe(200);
  });
});

describe('POST /api/uhp/clients/import/parse-sheet: contents', () => {
  it('rejects a file with no name column', async () => {
    await expectBadRequest(
      await call(csvFile('Phone,Email\n0400 000 000,a@example.com\n')),
      /No name column found\. Use a header such as Name, Phone, Email\./
    );
  });

  it('rejects a file with no contacts', async () => {
    await expectBadRequest(
      await call(csvFile('Name,Phone\n,\n')),
      /No contacts found in this file\./
    );
  });

  it('accepts 50 contacts and rejects 51', async () => {
    const csv = (count: number) =>
      `Name\n${Array.from({ length: count }, (_, index) => `Contact ${index + 1}`).join('\n')}\n`;
    const ok = await call(csvFile(csv(50)));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { data: { rows: Array<unknown> } }).data.rows).toHaveLength(50);
    await expectBadRequest(
      await call(csvFile(csv(51))),
      /This file has more than 50 contacts\. Split it and import each part\./
    );
  });

  it('rejects a hostile zip named .xlsx with the readable-file message', async () => {
    const bytes = zipWith([{ name: 'xl/workbook.xml', data: Buffer.from('<!DOCTYPE x>') }]);
    await expectBadRequest(
      await call({ name: 'contacts.xlsx', type: XLSX_MIME, bytes }),
      /Could not read this file/
    );
  });
});

describe('POST /api/uhp/clients/import/parse-sheet: happy paths', () => {
  it('parses a CSV', async () => {
    const response = await call(
      csvFile(
        'Full Name,Mobile,E-mail,Region\nAda Lovelace,0400 000 000,ada@example.com,NSW\n,,,Only a region\n\nBo,,,\n'
      )
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        rows: [
          { name: 'Ada Lovelace', phone: '0400 000 000', email: 'ada@example.com' },
          { name: 'Bo', phone: '', email: '' },
        ],
        columns: { name: 'Full Name', phone: 'Mobile', email: 'E-mail' },
        ignoredColumns: ['Region'],
        skippedBlankRows: 1,
      },
    });
  });

  it('parses an XLSX', async () => {
    const bytes = await buildXlsx([
      ['First Name', 'Last Name', 'Phone', 'Notes'],
      ['Grace', 'Hopper', 61412345678, 'vip'],
    ]);
    const response = await call({ name: 'contacts.xlsx', type: XLSX_MIME, bytes });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        rows: [{ name: 'Grace Hopper', phone: '61412345678', email: '' }],
        columns: { name: expect.any(String), phone: 'Phone', email: null },
        ignoredColumns: ['Notes'],
        skippedBlankRows: 0,
      },
    });
  });

  it('strips a BOM from a CSV', async () => {
    const response = await call({
      name: 'bom.csv',
      type: 'text/csv',
      bytes: csvBytes('Name,Email\nAda,ada@example.com\n', { bom: true }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { columns: { name: string } } };
    expect(body.data.columns.name).toBe('Name');
  });

  it('writes nothing: no audit event', async () => {
    await call(csvFile('Name\nAda\n'));
    expect(logActivity).not.toHaveBeenCalled();
  });
});

describe('POST /api/uhp/clients/import/parse-sheet: logging', () => {
  const CELL = 'SENTINEL_CELL_5D2E';
  const HEADER = 'SENTINEL_HEADER_91AB';
  const FILE = 'SENTINEL_FILE_C07F';

  /** Responses and logs both: nothing from the file may appear in either. */
  async function expectNothingLeaks(response: Response) {
    const text = JSON.stringify(await response.json());
    for (const secret of [CELL, HEADER, FILE]) {
      expect(text).not.toContain(secret);
      expect(loggedText()).not.toContain(secret);
    }
  }

  it('logs no cell value, header or file name when a CSV has no name column', async () => {
    const response = await call(csvFile(`${HEADER},Phone\n${CELL},${CELL}\n`, `${FILE}.csv`));
    expect(response.status).toBe(400);
    await expectNothingLeaks(response);
  });

  it('logs no cell value, header or file name when the zip is rejected', async () => {
    const bytes = zipWith([
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(`<!DOCTYPE ${CELL}>${HEADER}`) },
    ]);
    const response = await call({ name: `${FILE}.xlsx`, type: XLSX_MIME, bytes });
    expect(response.status).toBe(400);
    await expectNothingLeaks(response);
  });

  it('logs only a fixed label when the parser itself throws on a well-formed zip', async () => {
    // Passes the preflight (no DOCTYPE, small, deflate) but is not a workbook: exceljs throws, and
    // its message can echo the part's text.
    const bytes = zipWith([
      { name: '[Content_Types].xml', data: Buffer.from(`<Types>${CELL}<broken`) },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(`<worksheet>${HEADER}`) },
    ]);
    const response = await call({ name: `${FILE}.xlsx`, type: XLSX_MIME, bytes });
    expect(response.status).toBe(400);
    await expectBadRequest(response.clone(), /Could not read this file/);
    await expectNothingLeaks(response);
    const logged = loggedText();
    // A failure is logged by label and error name only, never by `error.message`.
    expect(logged).not.toMatch(/at .*\(.*\.(ts|js)/);
  });

  it('logs nothing at all on a successful parse', async () => {
    await call(csvFile(`Name\n${CELL}\n`, `${FILE}.csv`));
    expect(loggedText()).not.toContain(CELL);
    expect(loggedText()).not.toContain(FILE);
  });
});
