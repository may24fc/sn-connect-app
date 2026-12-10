import { NextRequest, type NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../apps/web/src/app/api/uhp/_lib', async () => {
  const actual = await vi.importActual<typeof import('../../apps/web/src/app/api/uhp/_lib')>(
    '../../apps/web/src/app/api/uhp/_lib'
  );
  return { ...actual, requireUhpModule: vi.fn() };
});
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/api/rate-limit', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/api/rate-limit')>('@/lib/api/rate-limit');
  return { ...actual, enforceRateLimit: vi.fn(async () => null) };
});

import { enforceRateLimit, tooManyRequestsResponse } from '@/lib/api/rate-limit';
import { logActivity } from '@/lib/audit';
import { uhpClientImportSchema } from '@/lib/schemas/uhp.schema';
import { requireUhpModule } from '../../apps/web/src/app/api/uhp/_lib';
import { DELETE as undo } from '../../apps/web/src/app/api/uhp/clients/import/[batchId]/route';
import { POST as check } from '../../apps/web/src/app/api/uhp/clients/import/check/route';
import { POST as commit } from '../../apps/web/src/app/api/uhp/clients/import/route';

// ---------------------------------------------------------------------------
// In-memory Supabase fake. It evaluates real filters, so tests assert on resulting
// table state instead of on one particular query-builder call chain.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Tables = Record<string, Array<Row>>;
type Failure = {
  table: string;
  op: 'select' | 'insert' | 'update';
  error: Row;
  /** Fails only the writes whose payload matches (e.g. one client's fill). */
  match?: (payload: unknown) => boolean;
};

/** PostgREST returns at most this many rows per response, whatever `limit` asks for. */
const SERVER_MAX_ROWS = 1000;

let idCounter = 0;
function uuid(): string {
  idCounter += 1;
  return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
}

function createFakeAdmin(tables: Tables, failures: Array<Failure> = []) {
  const calls: Array<{ table: string; op: string; payload?: unknown }> = [];
  const removedPaths: Array<string> = [];
  let storageFailure: Row | null = null;

  function makeBuilder(table: string) {
    const rows = () => {
      tables[table] ??= [];
      return tables[table] as Array<Row>;
    };
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: unknown;
    let columns: string | null = null;
    let selectAfterWrite = false;
    let head = false;
    let limit: number | null = null;
    let offset = 0;
    const order: Array<{ column: string; ascending: boolean }> = [];
    const predicates: Array<(row: Row) => boolean> = [];

    const project = (row: Row): Row => {
      if (!columns || columns.trim() === '*') return { ...row };
      const picked: Row = {};
      for (const column of columns.split(',').map((c) => c.trim())) {
        if (column && !column.includes('(')) picked[column] = row[column];
      }
      return picked;
    };
    const isoDate = /^\d{4}-\d{2}-\d{2}T/;
    const compare = (a: unknown, b: unknown) => {
      const left = typeof a === 'string' && isoDate.test(a) ? Date.parse(a) : a;
      const right = typeof b === 'string' && isoDate.test(b) ? Date.parse(b) : b;
      return (left as number) < (right as number)
        ? -1
        : (left as number) > (right as number)
          ? 1
          : 0;
    };

    function execute(): { data: unknown; error: Row | null; count?: number } {
      calls.push({ table, op, payload });
      const failure = failures.find(
        (f) => f.table === table && f.op === op && (!f.match || f.match(payload))
      );
      if (failure) return { data: null, error: failure.error };

      if (op === 'insert') {
        const incoming = (Array.isArray(payload) ? payload : [payload]) as Array<Row>;
        const created: Array<Row> = [];
        for (const item of incoming) {
          const key = item.import_row_key;
          const batch = item.import_batch_id;
          const clash =
            batch != null &&
            key != null &&
            [...rows(), ...created].some(
              (r) => r.import_batch_id === batch && r.import_row_key === key
            );
          if (clash) {
            return {
              data: null,
              error: { code: '23505', message: 'duplicate key value violates unique constraint' },
            };
          }
          const now = new Date().toISOString();
          created.push({
            id: uuid(),
            created_at: now,
            updated_at: now,
            deleted_at: null,
            ...item,
          });
        }
        rows().push(...created);
        return { data: selectAfterWrite ? created.map(project) : null, error: null };
      }

      const matched = rows().filter((row) => predicates.every((p) => p(row)));
      if (op === 'update') {
        // Mirrors the updated_at trigger so "touched" detection behaves like the database.
        for (const row of matched) {
          Object.assign(row, payload as Row, { updated_at: new Date().toISOString() });
        }
        return { data: selectAfterWrite ? matched.map(project) : null, error: null };
      }

      let result = [...matched];
      for (const { column, ascending } of [...order].reverse()) {
        result.sort((a, b) => compare(a[column], b[column]) * (ascending ? 1 : -1));
      }
      result = result.slice(offset, offset + Math.min(limit ?? SERVER_MAX_ROWS, SERVER_MAX_ROWS));
      if (head) return { data: null, error: null, count: matched.length };
      return { data: result.map(project), error: null };
    }

    const builder: Record<string, unknown> = {
      select(cols?: string, opts?: { head?: boolean }) {
        columns = cols ?? '*';
        if (op !== 'select') selectAfterWrite = true;
        if (opts?.head) head = true;
        return builder;
      },
      insert(values: unknown) {
        op = 'insert';
        payload = values;
        return builder;
      },
      update(values: unknown) {
        op = 'update';
        payload = values;
        return builder;
      },
      eq(column: string, value: unknown) {
        predicates.push((row) => row[column] === value);
        return builder;
      },
      neq(column: string, value: unknown) {
        predicates.push((row) => row[column] !== value);
        return builder;
      },
      is(column: string, value: unknown) {
        predicates.push((row) => (value === null ? row[column] == null : row[column] === value));
        return builder;
      },
      not(column: string, operator: string, value: unknown) {
        if (operator !== 'is') throw new Error(`fake: unsupported not(${operator})`);
        predicates.push((row) => (value === null ? row[column] != null : row[column] !== value));
        return builder;
      },
      in(column: string, values: Array<unknown>) {
        predicates.push((row) => values.includes(row[column]));
        return builder;
      },
      gte(column: string, value: unknown) {
        predicates.push((row) => compare(row[column], value) >= 0);
        return builder;
      },
      lte(column: string, value: unknown) {
        predicates.push((row) => compare(row[column], value) <= 0);
        return builder;
      },
      gt(column: string, value: unknown) {
        predicates.push((row) => compare(row[column], value) > 0);
        return builder;
      },
      lt(column: string, value: unknown) {
        predicates.push((row) => compare(row[column], value) < 0);
        return builder;
      },
      order(column: string, opts?: { ascending?: boolean }) {
        order.push({ column, ascending: opts?.ascending ?? true });
        return builder;
      },
      limit(count: number) {
        limit = count;
        return builder;
      },
      range(from: number, to: number) {
        offset = from;
        limit = to - from + 1;
        return builder;
      },
      maybeSingle: async () => {
        const result = execute();
        const list = Array.isArray(result.data) ? result.data : [];
        return { data: list[0] ?? null, error: result.error };
      },
      single: async () => {
        const result = execute();
        const list = Array.isArray(result.data) ? result.data : [];
        return { data: list[0] ?? null, error: result.error };
      },
      // biome-ignore lint/suspicious/noThenProperty: the fake must be awaitable like a Supabase query builder
      then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        try {
          return Promise.resolve(execute()).then(resolve, reject);
        } catch (error) {
          return Promise.reject(error).then(resolve, reject);
        }
      },
    };
    return builder;
  }

  const rpcCalls: Array<{ name: string; args: unknown }> = [];
  let rpcResult: { data: unknown; error: Row | null } = {
    data: { deleted: 0, kept: 0, attachments: [] },
    error: null,
  };

  const admin = {
    from: vi.fn((table: string) => makeBuilder(table)),
    rpc: vi.fn(async (name: string, args: unknown) => {
      rpcCalls.push({ name, args });
      return rpcResult;
    }),
    storage: {
      from: vi.fn(() => ({
        remove: vi.fn(async (paths: Array<string>) => {
          if (storageFailure) return { data: null, error: storageFailure };
          removedPaths.push(...paths);
          return { data: [], error: null };
        }),
      })),
    },
  };
  return {
    admin,
    calls,
    removedPaths,
    rpcCalls,
    setRpcResult(result: { data: unknown; error: Row | null }) {
      rpcResult = result;
    },
    failStorage(error: Row) {
      storageFailure = error;
    },
  };
}

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

const USER_ID = '99999999-9999-4999-8999-999999999999';
const OTHER_USER_ID = '88888888-8888-4888-8888-888888888888';
const BATCH_ID = '77777777-7777-4777-8777-777777777777';
const EXISTING_PHONE_ID = '11111111-1111-4111-8111-111111111111';
const EXISTING_NAME_ID = '22222222-2222-4222-8222-222222222222';
const EXISTING_FILL_ID = '33333333-3333-4333-8333-333333333333';
const EXISTING_FULL_ID = '44444444-4444-4444-8444-444444444444';
const DELETED_ID = '55555555-5555-4555-8555-555555555555';
const MISSING_ID = '66666666-6666-4666-8666-666666666666';

// Strings that must never reach logs or audit metadata.
const PII = [
  'Zelda Fitzgerald',
  'zelda.pii@example.com',
  '0411 222 333',
  'Quentin Brand',
  'quentin.pii@example.com',
  'Existing Phone Person',
  'phone.owner@example.com',
  '0405 536 369',
];

function liveClient(overrides: Row): Row {
  const created = new Date().toISOString();
  return {
    status: 'Prospect',
    client_type: null,
    lead_owner: null,
    source_name: null,
    interest_state: 'unknown',
    email: null,
    phone: null,
    created_by: null,
    created_at: created,
    updated_at: created,
    deleted_at: null,
    import_batch_id: null,
    import_source: null,
    import_row_key: null,
    ...overrides,
  };
}

function seedTables(): Tables {
  return {
    uhp_clients: [
      liveClient({
        id: EXISTING_PHONE_ID,
        name: 'Existing Phone Person',
        email: 'phone.owner@example.com',
        phone: '0405 536 369',
      }),
      liveClient({ id: EXISTING_NAME_ID, name: 'Shared Name', email: null, phone: null }),
      liveClient({
        id: EXISTING_FILL_ID,
        name: 'Fill Target',
        email: 'kept@example.com',
        phone: null,
      }),
      liveClient({
        id: EXISTING_FULL_ID,
        name: 'Complete Contact',
        email: 'complete@example.com',
        phone: '0433 999 000',
      }),
      liveClient({
        id: DELETED_ID,
        name: 'Gone Person',
        email: 'gone@example.com',
        phone: null,
        deleted_at: new Date().toISOString(),
      }),
    ],
    uhp_client_activities: [],
    uhp_client_attachments: [],
    uhp_client_notes: [],
  };
}

type ContextOverrides = { role?: string | null; workspaceAccessLevel?: 'read' | 'write' | null };

function authAs(
  fake: ReturnType<typeof createFakeAdmin>,
  { role = 'employee', workspaceAccessLevel = null }: ContextOverrides = {}
) {
  vi.mocked(requireUhpModule).mockResolvedValue({
    ok: true,
    context: {
      admin: fake.admin,
      supabase: {},
      userId: USER_ID,
      role,
      grantedModules: ['client_tracker'],
      workspaceAccessLevel,
    },
  } as never);
}

function post(handler: typeof check | typeof commit, path: string, body: unknown) {
  return handler(
    new NextRequest(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}
const callCheck = (body: unknown) => post(check, '/api/uhp/clients/import/check', body);
const callCommit = (body: unknown) => post(commit, '/api/uhp/clients/import', body);
const callUndo = (batchId = BATCH_ID) =>
  undo(
    new NextRequest(`http://localhost/api/uhp/clients/import/${batchId}`, { method: 'DELETE' }),
    { params: Promise.resolve({ batchId }) }
  );

type CommitRow = {
  clientKey: string;
  action: 'create' | 'update' | 'skip';
  name: string;
  email?: string | null;
  phone?: string | null;
  targetClientId?: string;
  confirmNameMatch?: boolean;
};
function commitBody(rows: Array<CommitRow>, extra: Record<string, unknown> = {}) {
  return { batchId: BATCH_ID, importSource: 'spreadsheet', defaults: {}, rows, ...extra };
}

let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(enforceRateLimit).mockResolvedValue(null);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  logSpy.mockRestore();
});

function loggedText(): string {
  return JSON.stringify([...errorSpy.mock.calls, ...warnSpy.mock.calls, ...logSpy.mock.calls]);
}

// ---------------------------------------------------------------------------
// Access (all three routes)
// ---------------------------------------------------------------------------

describe('import routes: access', () => {
  const unauthorized = { ok: false, status: 401, error: 'Unauthorized' };
  const forbidden = { ok: false, status: 403, error: 'Forbidden' };
  const validCheck = { rows: [{ clientKey: 'k1', name: 'Anyone' }] };
  const validCommit = commitBody([{ clientKey: 'k1', action: 'create', name: 'Anyone' }]);

  const calls: Array<[string, () => Promise<Response>]> = [
    ['check', () => callCheck(validCheck)],
    ['commit', () => callCommit(validCommit)],
    ['undo', () => callUndo()],
  ];

  it.each(calls)('%s returns 401 when unauthenticated', async (_name, run) => {
    vi.mocked(requireUhpModule).mockResolvedValue(unauthorized as never);
    const response = await run();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
  });

  it.each(calls)('%s returns 403 without the client_tracker module', async (_name, run) => {
    vi.mocked(requireUhpModule).mockResolvedValue(forbidden as never);
    const response = await run();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Forbidden' });
    expect(enforceRateLimit).not.toHaveBeenCalled();
  });

  it.each(calls)('%s returns 403 for a read-only workspace_user', async (_name, run) => {
    const fake = createFakeAdmin(seedTables());
    authAs(fake, { role: 'workspace_user', workspaceAccessLevel: 'read' });
    const response = await run();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Forbidden' });
    expect(fake.calls.filter((c) => c.op !== 'select')).toEqual([]);
    expect(enforceRateLimit).not.toHaveBeenCalled();
  });

  it('allows a write-level workspace_user to run check', async () => {
    const fake = createFakeAdmin(seedTables());
    authAs(fake, { role: 'workspace_user', workspaceAccessLevel: 'write' });
    expect((await callCheck(validCheck)).status).toBe(200);
  });

  it('requires the client_tracker module on every route', async () => {
    const fake = createFakeAdmin(seedTables());
    authAs(fake);
    await callCheck(validCheck);
    await callCommit(validCommit);
    await callUndo();
    expect(vi.mocked(requireUhpModule).mock.calls).toEqual([
      ['client_tracker'],
      ['client_tracker'],
      ['client_tracker'],
    ]);
  });
});

// ---------------------------------------------------------------------------
// POST /api/uhp/clients/import/check
// ---------------------------------------------------------------------------

describe('POST /api/uhp/clients/import/check', () => {
  it('rejects 51 rows, zero rows and a duplicate clientKey', async () => {
    authAs(createFakeAdmin(seedTables()));
    const fiftyOne = Array.from({ length: 51 }, (_, i) => ({ clientKey: `k${i}`, name: `P ${i}` }));
    expect((await callCheck({ rows: fiftyOne })).status).toBe(400);
    expect((await callCheck({ rows: [] })).status).toBe(400);
    expect(
      (
        await callCheck({
          rows: [
            { clientKey: 'dup', name: 'A' },
            { clientKey: 'dup', name: 'B' },
          ],
        })
      ).status
    ).toBe(400);
  });

  it('accepts exactly 50 rows and does not validate the email format', async () => {
    authAs(createFakeAdmin(seedTables()));
    const fifty = Array.from({ length: 50 }, (_, i) => ({
      clientKey: `k${i}`,
      name: `Person ${i}`,
      email: i === 0 ? 'not-an-email (OCR)' : null,
    }));
    expect((await callCheck({ rows: fifty })).status).toBe(200);
  });

  it('returns strength, capped matches and batch duplicates without extra fields', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCheck({
      rows: [
        { clientKey: 'strong', name: 'Whoever', phone: '+61 405 536 369' },
        { clientKey: 'name', name: ' shared  NAME ' },
        { clientKey: 'none', name: 'Brand New' },
        { clientKey: 'twin', name: 'brand new' },
      ],
    });
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data).toEqual([
      {
        clientKey: 'strong',
        strength: 'strong',
        matches: [
          {
            id: EXISTING_PHONE_ID,
            name: 'Existing Phone Person',
            email: 'phone.owner@example.com',
            phone: '0405 536 369',
          },
        ],
        batchDuplicateOf: null,
      },
      {
        clientKey: 'name',
        strength: 'name',
        matches: [{ id: EXISTING_NAME_ID, name: 'Shared Name', email: null, phone: null }],
        batchDuplicateOf: null,
      },
      { clientKey: 'none', strength: null, matches: [], batchDuplicateOf: null },
      { clientKey: 'twin', strength: null, matches: [], batchDuplicateOf: 'none' },
    ]);
  });

  it('ignores soft-deleted clients and never writes', async () => {
    const fake = createFakeAdmin(seedTables());
    authAs(fake);
    const response = await callCheck({
      rows: [{ clientKey: 'k', name: 'Gone Person', email: 'gone@example.com' }],
    });
    expect((await response.json()).data[0]).toMatchObject({ strength: null, matches: [] });
    expect(fake.calls.filter((c) => c.op !== 'select')).toEqual([]);
    expect(logActivity).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// POST /api/uhp/clients/import (commit)
// ---------------------------------------------------------------------------

describe('POST /api/uhp/clients/import: validation and rate limit', () => {
  const valid: CommitRow = { clientKey: 'k1', action: 'create', name: 'Valid Person' };

  it('returns the 429 from the rate limiter before validating the body', async () => {
    authAs(createFakeAdmin(seedTables()));
    vi.mocked(enforceRateLimit).mockResolvedValue(tooManyRequestsResponse(120) as NextResponse);
    const response = await callCommit({ not: 'valid' });
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('120');
    expect(enforceRateLimit).toHaveBeenCalledWith(expect.anything(), USER_ID);
  });

  it('uses the bulk-imports budget keyed by the importer', async () => {
    authAs(createFakeAdmin(seedTables()));
    await callCommit(commitBody([valid]));
    const { RATE_LIMITS } = await import('@/lib/api/rate-limit');
    expect(enforceRateLimit).toHaveBeenCalledWith(RATE_LIMITS.bulkImports, USER_ID);
  });

  it.each([
    [
      '51 rows',
      commitBody(
        Array.from({ length: 51 }, (_, i) => ({
          clientKey: `k${i}`,
          action: 'create' as const,
          name: `P ${i}`,
        }))
      ),
    ],
    [
      'a duplicate clientKey',
      commitBody([valid, { clientKey: 'k1', action: 'create', name: 'Other' }]),
    ],
    [
      'an update without targetClientId',
      commitBody([{ clientKey: 'k1', action: 'update', name: 'Fill Target' }]),
    ],
    ['a targetClientId on a create', commitBody([{ ...valid, targetClientId: EXISTING_FILL_ID }])],
    ['a non-uuid batchId', commitBody([valid], { batchId: 'nope' })],
    ['a bad importSource', commitBody([valid], { importSource: 'pdf' })],
    ['an invalid email', commitBody([{ ...valid, email: 'not-an-email' }])],
    ['an unknown default status', commitBody([valid], { defaults: { status: 'Nope' } })],
  ])('returns 400 for %s', async (_name, body) => {
    const fake = createFakeAdmin(seedTables());
    authAs(fake);
    const response = await callCommit(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'Invalid import' });
    expect(fake.calls.filter((c) => c.op !== 'select')).toEqual([]);
  });
});

describe('POST /api/uhp/clients/import: create', () => {
  it('creates clients with the contract defaults and logs outreach for created rows only', async () => {
    const tables = seedTables();
    const fake = createFakeAdmin(tables);
    authAs(fake);

    const response = await callCommit(
      commitBody([
        {
          clientKey: 'a',
          action: 'create',
          name: 'Zelda Fitzgerald',
          email: 'zelda.pii@example.com',
          phone: '0411 222 333',
        },
        { clientKey: 'b', action: 'create', name: 'Quentin Brand' },
        { clientKey: 'c', action: 'skip', name: 'Skipped Person' },
      ])
    );
    expect(response.status).toBe(201);
    const { data } = await response.json();
    expect(data).toMatchObject({ batchId: BATCH_ID, skipped: 1, outreachLogged: true });
    expect(data.created.map((r: Row) => r.clientKey)).toEqual(['a', 'b']);
    expect(data.conflicts).toEqual([]);
    expect(data.alreadyImported).toEqual([]);

    const created = tables.uhp_clients.filter((r) => r.import_batch_id === BATCH_ID);
    expect(created).toHaveLength(2);
    expect(created.find((r) => r.import_row_key === 'a')).toMatchObject({
      name: 'Zelda Fitzgerald',
      email: 'zelda.pii@example.com',
      phone: '0411 222 333',
      status: 'Prospect',
      client_type: null,
      lead_owner: null,
      source_name: '24FC',
      interest_state: 'unknown',
      created_by: USER_ID,
      updated_by: USER_ID,
      import_batch_id: BATCH_ID,
      import_source: 'spreadsheet',
    });
    expect(tables.uhp_clients.some((r) => r.name === 'Skipped Person')).toBe(false);

    const createdIds = created.map((r) => r.id).sort();
    expect(tables.uhp_client_activities.map((a) => a.client_id).sort()).toEqual(createdIds);
    for (const activity of tables.uhp_client_activities) {
      expect(activity).toMatchObject({
        activity_type: 'Interaction',
        direction: 'outbound',
        channel: null,
        title: 'Initial outreach',
        status: 'Complete',
        created_by: USER_ID,
        updated_by: USER_ID,
      });
    }
  });

  it('inserts all clean create rows in one multi-row insert', async () => {
    const fake = createFakeAdmin(seedTables());
    authAs(fake);
    await callCommit(
      commitBody([
        { clientKey: 'a', action: 'create', name: 'One New' },
        { clientKey: 'b', action: 'create', name: 'Two New' },
      ])
    );
    const clientInserts = fake.calls.filter((c) => c.table === 'uhp_clients' && c.op === 'insert');
    expect(clientInserts).toHaveLength(1);
    expect(clientInserts[0]?.payload).toHaveLength(2);
    const activityInserts = fake.calls.filter(
      (c) => c.table === 'uhp_client_activities' && c.op === 'insert'
    );
    expect(activityInserts).toHaveLength(1);
  });

  it('honours edited defaults and skips outreach when logInitialOutreach is false', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([{ clientKey: 'a', action: 'create', name: 'Custom Defaults' }], {
        importSource: 'screenshot',
        defaults: {
          status: 'Cold lead',
          clientType: 'Retail',
          leadOwner: 'Alex',
          sourceName: 'Event',
          logInitialOutreach: false,
        },
      })
    );
    expect(response.status).toBe(201);
    expect(tables.uhp_clients.find((r) => r.name === 'Custom Defaults')).toMatchObject({
      status: 'Cold lead',
      client_type: 'Retail',
      lead_owner: 'Alex',
      source_name: 'Event',
      import_source: 'screenshot',
    });
    expect(tables.uhp_client_activities).toEqual([]);
  });

  it('returns 409 on a unique violation from a concurrent identical import', async () => {
    const fake = createFakeAdmin(seedTables(), [
      {
        table: 'uhp_clients',
        op: 'insert',
        error: { code: '23505', message: 'duplicate key value violates unique constraint' },
      },
    ]);
    authAs(fake);
    const response = await callCommit(
      commitBody([{ clientKey: 'a', action: 'create', name: 'Racing Row' }])
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'This import is already being saved. Refresh and try again.',
    });
  });

  it('reports outreachLogged false and logs only the error message when the activity insert fails', async () => {
    const tables = seedTables();
    authAs(
      createFakeAdmin(tables, [
        {
          table: 'uhp_client_activities',
          op: 'insert',
          error: {
            code: 'XX000',
            message: 'activity insert failed',
            details: 'Failing row contains (Zelda Fitzgerald, zelda.pii@example.com, 0411 222 333)',
            hint: 'Quentin Brand',
          },
        },
      ])
    );
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'a',
          action: 'create',
          name: 'Zelda Fitzgerald',
          email: 'zelda.pii@example.com',
          phone: '0411 222 333',
        },
      ])
    );
    expect(response.status).toBe(201);
    expect((await response.json()).data.outreachLogged).toBe(false);
    expect(tables.uhp_clients.some((r) => r.name === 'Zelda Fitzgerald')).toBe(true);
    expect(errorSpy).toHaveBeenCalled();
    for (const term of PII) expect(loggedText()).not.toContain(term);
  });
});

describe('POST /api/uhp/clients/import: conflicts', () => {
  it('flags a strong match as existing_match and does not insert it', async () => {
    const tables = seedTables();
    const before = tables.uhp_clients.length;
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        { clientKey: 'a', action: 'create', name: 'Brand New Name', phone: '+61 405 536 369' },
        { clientKey: 'b', action: 'create', name: 'Email Clash', email: 'COMPLETE@example.com' },
      ])
    );
    expect(response.status).toBe(207);
    const { data } = await response.json();
    expect(data.created).toEqual([]);
    expect(data.conflicts).toEqual([
      expect.objectContaining({ clientKey: 'a', reason: 'existing_match' }),
      expect.objectContaining({ clientKey: 'b', reason: 'existing_match' }),
    ]);
    expect(data.conflicts[0].matches.map((m: Row) => m.id)).toEqual([EXISTING_PHONE_ID]);
    expect(tables.uhp_clients).toHaveLength(before);
  });

  it('flags a name-only match as name_match_unconfirmed, and creates it once confirmed', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));

    const unconfirmed = await callCommit(
      commitBody([{ clientKey: 'a', action: 'create', name: 'shared name' }])
    );
    expect(unconfirmed.status).toBe(207);
    expect((await unconfirmed.json()).data.conflicts).toEqual([
      expect.objectContaining({ clientKey: 'a', reason: 'name_match_unconfirmed' }),
    ]);
    expect(tables.uhp_clients.filter((r) => r.import_batch_id === BATCH_ID)).toHaveLength(0);

    const confirmed = await callCommit(
      commitBody([
        { clientKey: 'a', action: 'create', name: 'shared name', confirmNameMatch: true },
      ])
    );
    expect(confirmed.status).toBe(201);
    expect((await confirmed.json()).data.created).toHaveLength(1);
  });

  it('does not let confirmNameMatch override a strong match', async () => {
    authAs(createFakeAdmin(seedTables()));
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'a',
          action: 'create',
          name: 'Shared Name',
          email: 'complete@example.com',
          confirmNameMatch: true,
        },
      ])
    );
    expect(response.status).toBe(207);
    expect((await response.json()).data.conflicts[0].reason).toBe('existing_match');
  });

  it('flags a duplicate within the batch as batch_duplicate and creates only the first', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        { clientKey: 'a', action: 'create', name: 'Twin Person', email: 'twin@example.com' },
        { clientKey: 'b', action: 'create', name: 'Twin Person' },
      ])
    );
    expect(response.status).toBe(207);
    const { data } = await response.json();
    expect(data.created.map((r: Row) => r.clientKey)).toEqual(['a']);
    expect(data.conflicts).toEqual([
      expect.objectContaining({ clientKey: 'b', reason: 'batch_duplicate' }),
    ]);
    expect(tables.uhp_clients.filter((r) => r.name === 'Twin Person')).toHaveLength(1);
  });

  it('does not flag a batch duplicate whose earlier twin is skipped', async () => {
    authAs(createFakeAdmin(seedTables()));
    const response = await callCommit(
      commitBody([
        { clientKey: 'a', action: 'skip', name: 'Twin Person' },
        { clientKey: 'b', action: 'create', name: 'Twin Person' },
      ])
    );
    expect(response.status).toBe(201);
    const { data } = await response.json();
    expect(data.created.map((r: Row) => r.clientKey)).toEqual(['b']);
    expect(data.conflicts).toEqual([]);
  });

  it('flags an update whose target is deleted or unknown as target_missing', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'a',
          action: 'update',
          name: 'Gone Person',
          email: 'gone@example.com',
          targetClientId: DELETED_ID,
        },
        {
          clientKey: 'b',
          action: 'update',
          name: 'Nobody',
          phone: '0412 000 111',
          targetClientId: MISSING_ID,
        },
      ])
    );
    expect(response.status).toBe(207);
    expect((await response.json()).data.conflicts).toEqual([
      expect.objectContaining({ clientKey: 'a', reason: 'target_missing' }),
      expect.objectContaining({ clientKey: 'b', reason: 'target_missing' }),
    ]);
    expect(tables.uhp_clients.find((r) => r.id === DELETED_ID)?.phone).toBeNull();
  });

  it('flags an update whose target is not among the row matches as target_not_matched', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'a',
          action: 'update',
          name: 'Totally Unrelated',
          phone: '0412 000 111',
          targetClientId: EXISTING_FILL_ID,
        },
      ])
    );
    expect(response.status).toBe(207);
    expect((await response.json()).data.conflicts).toEqual([
      expect.objectContaining({ clientKey: 'a', reason: 'target_not_matched' }),
    ]);
    expect(tables.uhp_clients.find((r) => r.id === EXISTING_FILL_ID)?.phone).toBeNull();
  });

  it('still creates clean rows alongside conflicts and reports 207', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        { clientKey: 'ok', action: 'create', name: 'Fresh Face' },
        { clientKey: 'bad', action: 'create', name: 'Dup', phone: '0405 536 369' },
      ])
    );
    expect(response.status).toBe(207);
    const { data } = await response.json();
    expect(data.created.map((r: Row) => r.clientKey)).toEqual(['ok']);
    expect(data.conflicts).toHaveLength(1);
  });
});

describe('POST /api/uhp/clients/import: idempotent replay', () => {
  it('reports rows already imported for the batch, including undone ones, without reprocessing', async () => {
    const tables = seedTables();
    tables.uhp_clients.push(
      liveClient({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        name: 'Done Earlier',
        created_by: USER_ID,
        import_batch_id: BATCH_ID,
        import_source: 'spreadsheet',
        import_row_key: 'k1',
      }),
      liveClient({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        name: 'Undone Earlier',
        created_by: USER_ID,
        import_batch_id: BATCH_ID,
        import_source: 'spreadsheet',
        import_row_key: 'k2',
        deleted_at: new Date().toISOString(),
      })
    );
    const fake = createFakeAdmin(tables);
    authAs(fake);
    const response = await callCommit(
      commitBody([
        { clientKey: 'k1', action: 'create', name: 'Done Earlier' },
        { clientKey: 'k2', action: 'create', name: 'Undone Earlier' },
        { clientKey: 'k3', action: 'create', name: 'New This Time' },
      ])
    );
    expect(response.status).toBe(201);
    const { data } = await response.json();
    expect(data.alreadyImported).toEqual([
      { clientKey: 'k1', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      { clientKey: 'k2', id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    ]);
    expect(data.created.map((r: Row) => r.clientKey)).toEqual(['k3']);
    expect(data.conflicts).toEqual([]);
    expect(tables.uhp_clients.filter((r) => r.name === 'Done Earlier')).toHaveLength(1);
    expect(tables.uhp_clients.filter((r) => r.name === 'Undone Earlier')).toHaveLength(1);
    expect(tables.uhp_client_activities).toHaveLength(1);
  });

  it('returns 200 with everything under alreadyImported on a full replay', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const body = commitBody([{ clientKey: 'k1', action: 'create', name: 'Replay Person' }]);
    expect((await callCommit(body)).status).toBe(201);
    const replay = await callCommit(body);
    expect(replay.status).toBe(200);
    const { data } = await replay.json();
    expect(data.created).toEqual([]);
    expect(data.alreadyImported).toHaveLength(1);
    expect(tables.uhp_clients.filter((r) => r.name === 'Replay Person')).toHaveLength(1);
  });
});

describe('POST /api/uhp/clients/import: update (fill blanks only)', () => {
  it('fills blank fields, keeps differing values and writes no outreach for updates', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'a',
          action: 'update',
          name: 'Fill Target',
          phone: '0412 345 678',
          email: 'different@example.com',
          targetClientId: EXISTING_FILL_ID,
        },
      ])
    );
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.updated).toEqual([
      { clientKey: 'a', id: EXISTING_FILL_ID, filledFields: ['phone'], keptExisting: ['email'] },
    ]);
    expect(data.created).toEqual([]);
    const row = tables.uhp_clients.find((r) => r.id === EXISTING_FILL_ID);
    expect(row).toMatchObject({
      phone: '0412 345 678',
      email: 'kept@example.com',
      updated_by: USER_ID,
    });
    expect(tables.uhp_client_activities).toEqual([]);
  });

  it('reports unchanged when nothing is blank or the values are equal after normalization', async () => {
    const tables = seedTables();
    const fake = createFakeAdmin(tables);
    authAs(fake);
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'a',
          action: 'update',
          name: 'Complete Contact',
          phone: '+61 433 999 000',
          email: ' COMPLETE@example.com ',
          targetClientId: EXISTING_FULL_ID,
        },
      ])
    );
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.unchanged).toEqual([{ clientKey: 'a', id: EXISTING_FULL_ID }]);
    expect(data.updated).toEqual([]);
    expect(fake.calls.filter((c) => c.table === 'uhp_clients' && c.op === 'update')).toEqual([]);
    expect(tables.uhp_clients.find((r) => r.id === EXISTING_FULL_ID)).toMatchObject({
      phone: '0433 999 000',
      email: 'complete@example.com',
    });
  });

  it('never overwrites a differing value', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'a',
          action: 'update',
          name: 'Complete Contact',
          phone: '0499 111 222',
          email: 'other@example.com',
          targetClientId: EXISTING_FULL_ID,
        },
      ])
    );
    const { data } = await response.json();
    expect(data.unchanged).toEqual([{ clientKey: 'a', id: EXISTING_FULL_ID }]);
    expect(tables.uhp_clients.find((r) => r.id === EXISTING_FULL_ID)).toMatchObject({
      phone: '0433 999 000',
      email: 'complete@example.com',
    });
  });

  it('guards each filled field with the blank value that was read', async () => {
    const tables = seedTables();
    const fake = createFakeAdmin(tables);
    // A concurrent edit sets the phone after the route reads the client but before it writes.
    const original = fake.admin.from.getMockImplementation();
    let raced = false;
    fake.admin.from.mockImplementation((table: string) => {
      const builder = (original as (t: string) => Record<string, unknown>)(table);
      if (table === 'uhp_clients' && typeof builder.update === 'function') {
        const update = builder.update as (v: unknown) => unknown;
        builder.update = (values: unknown) => {
          if (!raced) {
            raced = true;
            const target = tables.uhp_clients.find((r) => r.id === EXISTING_FILL_ID);
            if (target) target.phone = '0477 000 000';
          }
          return update(values);
        };
      }
      return builder;
    });
    authAs(fake);
    await callCommit(
      commitBody([
        {
          clientKey: 'a',
          action: 'update',
          name: 'Fill Target',
          phone: '0412 345 678',
          targetClientId: EXISTING_FILL_ID,
        },
      ])
    );
    expect(tables.uhp_clients.find((r) => r.id === EXISTING_FILL_ID)?.phone).toBe('0477 000 000');
  });
});

describe('POST /api/uhp/clients/import: batch ownership', () => {
  function tablesWithPriorRow(createdBy: string | null): Tables {
    const tables = seedTables();
    tables.uhp_clients.push(
      liveClient({
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        name: 'Earlier Row',
        created_by: createdBy,
        import_batch_id: BATCH_ID,
        import_source: 'spreadsheet',
        import_row_key: 'earlier',
      })
    );
    return tables;
  }
  const body = commitBody([{ clientKey: 'new', action: 'create', name: 'Fresh Arrival' }]);

  it.each(['employee', 'admin'])(
    'returns 409 when the batchId already belongs to another user (%s caller)',
    async (role) => {
      const tables = tablesWithPriorRow(OTHER_USER_ID);
      const fake = createFakeAdmin(tables);
      authAs(fake, { role });
      const response = await callCommit(body);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'This import belongs to another user.' });
      expect(fake.calls.filter((c) => c.op !== 'select')).toEqual([]);
      expect(tables.uhp_clients.some((r) => r.name === 'Fresh Arrival')).toBe(false);
      expect(logActivity).not.toHaveBeenCalled();
    }
  );

  it('rejects a batch of another user even for a soft-deleted prior row', async () => {
    const tables = tablesWithPriorRow(OTHER_USER_ID);
    (tables.uhp_clients.at(-1) as Row).deleted_at = new Date().toISOString();
    authAs(createFakeAdmin(tables));
    expect((await callCommit(body)).status).toBe(409);
  });

  it('lets the same user continue their own batch', async () => {
    authAs(createFakeAdmin(tablesWithPriorRow(USER_ID)));
    expect((await callCommit(body)).status).toBe(201);
  });
});

describe('POST /api/uhp/clients/import: insert-then-fill ordering', () => {
  const FILL_TWO_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  function tablesWithTwoFillTargets(): Tables {
    const tables = seedTables();
    tables.uhp_clients.push(
      liveClient({ id: FILL_TWO_ID, name: 'Second Fill', email: null, phone: '0466 000 111' })
    );
    return tables;
  }
  const rows: Array<CommitRow> = [
    {
      clientKey: 'fill1',
      action: 'update',
      name: 'Fill Target',
      phone: '0412 345 678',
      targetClientId: EXISTING_FILL_ID,
    },
    {
      clientKey: 'fill2',
      action: 'update',
      name: 'Second Fill',
      email: 'second.fill@example.com',
      targetClientId: FILL_TWO_ID,
    },
    { clientKey: 'new', action: 'create', name: 'Fresh Arrival' },
  ];

  it('runs the bulk insert before any fill-blank update', async () => {
    const fake = createFakeAdmin(tablesWithTwoFillTargets());
    authAs(fake);
    const response = await callCommit(commitBody(rows));
    expect(response.status).toBe(201);
    const writes = fake.calls.filter((c) => c.table === 'uhp_clients' && c.op !== 'select');
    expect(writes.map((c) => c.op)).toEqual(['insert', 'update', 'update']);
  });

  it('turns a failed fill into an update_failed conflict and keeps going', async () => {
    const tables = tablesWithTwoFillTargets();
    authAs(
      createFakeAdmin(tables, [
        {
          table: 'uhp_clients',
          op: 'update',
          match: (payload) => (payload as Row).phone === '0412 345 678',
          error: {
            code: 'XX000',
            message: 'update failed',
            details: 'Failing row contains (Zelda Fitzgerald, 0411 222 333)',
          },
        },
      ])
    );
    const response = await callCommit(commitBody(rows));
    expect(response.status).toBe(207);
    const { data } = await response.json();
    expect(data.conflicts).toEqual([
      expect.objectContaining({ clientKey: 'fill1', reason: 'update_failed' }),
    ]);
    expect(data.updated.map((r: Row) => r.clientKey)).toEqual(['fill2']);
    expect(data.created.map((r: Row) => r.clientKey)).toEqual(['new']);

    expect(tables.uhp_clients.find((r) => r.id === EXISTING_FILL_ID)?.phone).toBeNull();
    expect(tables.uhp_clients.find((r) => r.id === FILL_TWO_ID)?.email).toBe(
      'second.fill@example.com'
    );
    expect(tables.uhp_clients.some((r) => r.name === 'Fresh Arrival')).toBe(true);

    // Audit records cover what succeeded only; the summary counts the conflict.
    const audits = vi.mocked(logActivity).mock.calls.map(([, params]) => params);
    expect(audits.filter((a) => a.action === 'update_uhp_client').map((a) => a.recordId)).toEqual([
      FILL_TWO_ID,
    ]);
    expect(audits.filter((a) => a.action === 'create_uhp_client')).toHaveLength(1);
    expect(audits.find((a) => a.action === 'import_uhp_clients')?.metadata).toMatchObject({
      created: 1,
      updated: 1,
      conflicts: 1,
    });
    for (const term of PII) expect(loggedText()).not.toContain(term);
  });

  it('stops before any update is written when the insert fails', async () => {
    const tables = tablesWithTwoFillTargets();
    const fake = createFakeAdmin(tables, [
      {
        table: 'uhp_clients',
        op: 'insert',
        error: { code: 'XX000', message: 'insert failed' },
      },
    ]);
    authAs(fake);
    const response = await callCommit(commitBody(rows));
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(fake.calls.filter((c) => c.table === 'uhp_clients' && c.op === 'update')).toEqual([]);
    expect(tables.uhp_clients.find((r) => r.id === EXISTING_FILL_ID)?.phone).toBeNull();
    expect(tables.uhp_client_activities).toEqual([]);
  });
});

describe('POST /api/uhp/clients/import: batch_duplicate only against eligible rows', () => {
  it('flags a create that shares a key with an earlier eligible update', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'u',
          action: 'update',
          name: 'Fill Target',
          phone: '0412 345 678',
          targetClientId: EXISTING_FILL_ID,
        },
        { clientKey: 'c', action: 'create', name: 'Someone Brand New', phone: '+61 412 345 678' },
      ])
    );
    expect(response.status).toBe(207);
    const { data } = await response.json();
    expect(data.updated.map((r: Row) => r.clientKey)).toEqual(['u']);
    expect(data.conflicts).toEqual([
      expect.objectContaining({ clientKey: 'c', reason: 'batch_duplicate' }),
    ]);
    expect(tables.uhp_clients.some((r) => r.name === 'Someone Brand New')).toBe(false);
  });

  it.each([
    ['target_missing', MISSING_ID],
    ['target_not_matched', EXISTING_FULL_ID],
  ])('is not blocked by an earlier update that is a %s conflict', async (reason, target) => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'u',
          action: 'update',
          name: 'Ghost Person',
          phone: '0412 345 678',
          targetClientId: target,
        },
        { clientKey: 'c', action: 'create', name: 'Ghost Person', phone: '0412 345 678' },
      ])
    );
    expect(response.status).toBe(207);
    const { data } = await response.json();
    expect(data.conflicts).toEqual([expect.objectContaining({ clientKey: 'u', reason })]);
    expect(data.created.map((r: Row) => r.clientKey)).toEqual(['c']);
  });

  it('is not blocked by an earlier create that was itself a conflict', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        { clientKey: 'a', action: 'create', name: 'Shared Name' },
        { clientKey: 'b', action: 'create', name: 'shared name', confirmNameMatch: true },
      ])
    );
    expect(response.status).toBe(207);
    const { data } = await response.json();
    expect(data.conflicts).toEqual([
      expect.objectContaining({ clientKey: 'a', reason: 'name_match_unconfirmed' }),
    ]);
    expect(data.created.map((r: Row) => r.clientKey)).toEqual(['b']);
  });

  it('flags a create that shares a key with an earlier accepted create', async () => {
    authAs(createFakeAdmin(seedTables()));
    const response = await callCommit(
      commitBody([
        { clientKey: 'a', action: 'create', name: 'Pair Person', email: 'pair@example.com' },
        { clientKey: 'b', action: 'create', name: 'Other Name', email: 'PAIR@example.com' },
      ])
    );
    const { data } = await response.json();
    expect(data.created.map((r: Row) => r.clientKey)).toEqual(['a']);
    expect(data.conflicts).toEqual([
      expect.objectContaining({ clientKey: 'b', reason: 'batch_duplicate' }),
    ]);
  });
});

describe('paged duplicate lookup (more than 1,000 clients)', () => {
  const FAR_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const FAR_PHONE = '0488 765 432';

  function tablesWithManyClients(): Tables {
    const tables = seedTables();
    for (let i = 0; i < 1500; i += 1) {
      tables.uhp_clients.push(
        liveClient({
          id: `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          name: `Filler Person ${i}`,
        })
      );
    }
    // Sorts after every filler, so it sits beyond the first 1,000-row page.
    tables.uhp_clients.push(
      liveClient({
        id: FAR_ID,
        name: 'Far Away Client',
        email: 'far@example.com',
        phone: FAR_PHONE,
      })
    );
    return tables;
  }

  it('check finds a strong match beyond the first 1,000 rows', async () => {
    authAs(createFakeAdmin(tablesWithManyClients()));
    const response = await callCheck({
      rows: [{ clientKey: 'k', name: 'Different Name', phone: '+61 488 765 432' }],
    });
    expect(response.status).toBe(200);
    const [row] = (await response.json()).data;
    expect(row.strength).toBe('strong');
    expect(row.matches.map((m: Row) => m.id)).toEqual([FAR_ID]);
  });

  it('commit reports the same match as an existing_match conflict instead of creating a duplicate', async () => {
    const tables = tablesWithManyClients();
    const before = tables.uhp_clients.length;
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        { clientKey: 'k', action: 'create', name: 'Different Name', email: 'FAR@example.com' },
      ])
    );
    expect(response.status).toBe(207);
    expect((await response.json()).data.conflicts).toEqual([
      expect.objectContaining({ clientKey: 'k', reason: 'existing_match' }),
    ]);
    expect(tables.uhp_clients).toHaveLength(before);
  });

  it('commit can update a target that sits beyond the first page', async () => {
    const tables = tablesWithManyClients();
    (tables.uhp_clients.find((r) => r.id === FAR_ID) as Row).phone = null;
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'k',
          action: 'update',
          name: 'Far Away Client',
          phone: '0412 345 678',
          targetClientId: FAR_ID,
        },
      ])
    );
    expect(response.status).toBe(200);
    expect((await response.json()).data.updated).toEqual([
      expect.objectContaining({ clientKey: 'k', id: FAR_ID, filledFields: ['phone'] }),
    ]);
  });
});

describe('POST /api/uhp/clients/import: audit and logging', () => {
  const SUMMARY_KEYS = [
    'importSource',
    'requested',
    'created',
    'updated',
    'unchanged',
    'skipped',
    'conflicts',
    'alreadyImported',
    'logInitialOutreach',
  ];
  const ALLOWED_KEYS: Record<string, Array<string>> = {
    import_uhp_clients: SUMMARY_KEYS,
    create_uhp_client: ['importBatchId'],
    update_uhp_client: ['importBatchId', 'filledFields'],
    delete_uhp_client_import: ['deleted', 'kept'],
  };

  function auditCalls() {
    return vi.mocked(logActivity).mock.calls.map(([, params]) => params);
  }

  it('audits counts and field names only, using a metadata key whitelist', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([
        {
          clientKey: 'a',
          action: 'create',
          name: 'Zelda Fitzgerald',
          email: 'zelda.pii@example.com',
          phone: '0411 222 333',
        },
        {
          clientKey: 'b',
          action: 'create',
          name: 'Quentin Brand',
          email: 'quentin.pii@example.com',
        },
        {
          clientKey: 'c',
          action: 'update',
          name: 'Fill Target',
          phone: '0412 345 678',
          targetClientId: EXISTING_FILL_ID,
        },
        { clientKey: 'd', action: 'skip', name: 'Skipped Person' },
        { clientKey: 'e', action: 'create', name: 'Clash', phone: '0405 536 369' },
      ])
    );
    expect(response.status).toBe(207);

    const calls = auditCalls();
    const summary = calls.find((c) => c.action === 'import_uhp_clients');
    expect(summary).toMatchObject({
      userId: USER_ID,
      recordId: BATCH_ID,
      metadata: {
        importSource: 'spreadsheet',
        requested: 5,
        created: 2,
        updated: 1,
        unchanged: 0,
        skipped: 1,
        conflicts: 1,
        alreadyImported: 0,
        logInitialOutreach: true,
      },
    });
    expect(calls.filter((c) => c.action === 'create_uhp_client')).toHaveLength(2);
    for (const create of calls.filter((c) => c.action === 'create_uhp_client')) {
      expect(create.metadata).toEqual({ importBatchId: BATCH_ID });
    }
    expect(calls.filter((c) => c.action === 'update_uhp_client')).toEqual([
      expect.objectContaining({
        recordId: EXISTING_FILL_ID,
        metadata: { importBatchId: BATCH_ID, filledFields: ['phone'] },
      }),
    ]);

    for (const call of calls) {
      const allowed = ALLOWED_KEYS[call.action];
      expect(allowed, `unexpected audit action ${call.action}`).toBeDefined();
      for (const key of Object.keys(call.metadata ?? {})) expect(allowed).toContain(key);
    }
    const auditText = JSON.stringify(calls);
    for (const term of PII) expect(auditText).not.toContain(term);
    expect(loggedText()).not.toMatch(/Zelda|Quentin|pii@example|0411/);
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/uhp/clients/import/[batchId] (undo)
// ---------------------------------------------------------------------------

const HOURS = 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

function importedClient(id: string, overrides: Row = {}): Row {
  const createdAt = (overrides.created_at as string | undefined) ?? iso(-1 * HOURS);
  return liveClient({
    id,
    name: `Imported ${id.slice(0, 4)}`,
    created_by: USER_ID,
    created_at: createdAt,
    updated_at: createdAt,
    import_batch_id: BATCH_ID,
    import_source: 'spreadsheet',
    import_row_key: id.slice(0, 8),
    ...overrides,
  });
}
const outreach = (clientId: string, overrides: Row = {}): Row => ({
  id: uuid(),
  client_id: clientId,
  title: 'Initial outreach',
  created_by: USER_ID,
  deleted_at: null,
  ...overrides,
});

const UNTOUCHED_A = 'a0000000-0000-4000-8000-000000000001';
const UNTOUCHED_B = 'a0000000-0000-4000-8000-000000000002';
const TOUCHED_NOTE = 'a0000000-0000-4000-8000-000000000003';
const TOUCHED_EDIT = 'a0000000-0000-4000-8000-000000000004';
const TOUCHED_ACTIVITY = 'a0000000-0000-4000-8000-000000000005';

function undoTables(): Tables {
  const tables = seedTables();
  tables.uhp_clients.push(
    importedClient(UNTOUCHED_A),
    importedClient(UNTOUCHED_B),
    importedClient(TOUCHED_NOTE),
    importedClient(TOUCHED_EDIT, { updated_at: iso(-30 * 60 * 1000) }),
    importedClient(TOUCHED_ACTIVITY)
  );
  tables.uhp_client_activities.push(
    outreach(UNTOUCHED_A),
    outreach(UNTOUCHED_B),
    outreach(TOUCHED_NOTE),
    outreach(TOUCHED_EDIT),
    outreach(TOUCHED_ACTIVITY),
    {
      id: uuid(),
      client_id: TOUCHED_ACTIVITY,
      title: 'Follow up call',
      created_by: USER_ID,
      deleted_at: null,
    }
  );
  tables.uhp_client_notes.push({
    id: uuid(),
    client_id: TOUCHED_NOTE,
    content: 'Spoke to Zelda Fitzgerald',
    deleted_at: null,
  });
  tables.uhp_client_attachments.push(
    { id: 'att-1', client_id: UNTOUCHED_A, storage_path: 'clients/a/shot.png', deleted_at: null },
    {
      id: 'att-2',
      client_id: TOUCHED_EDIT,
      storage_path: 'clients/edit/shot.png',
      deleted_at: null,
    }
  );
  return tables;
}

describe('DELETE /api/uhp/clients/import/[batchId]', () => {
  const undoResult = (extra: Row = {}) => ({
    data: {
      deleted: 2,
      kept: 3,
      attachments: [
        { id: 'att-1', storage_path: 'clients/a/shot.png' },
        { id: 'att-2', storage_path: 'clients/b/shot.png' },
      ],
      ...extra,
    },
    error: null,
  });

  it('rejects a non-uuid batchId without calling the database', async () => {
    const fake = createFakeAdmin(undoTables());
    authAs(fake);
    const response = await callUndo('not-a-uuid');
    expect(response.status).toBe(404);
    expect(fake.rpcCalls).toEqual([]);
  });

  it('calls the undo RPC as the batch owner and returns its counts', async () => {
    const fake = createFakeAdmin(undoTables());
    fake.setRpcResult(undoResult());
    authAs(fake, { role: 'employee' });

    const response = await callUndo();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { deleted: 2, kept: 3 } });
    expect(fake.rpcCalls).toEqual([
      {
        name: 'uhp_undo_client_import',
        args: { p_batch_id: BATCH_ID, p_actor_id: USER_ID, p_is_admin: false },
      },
    ]);
    // The route no longer soft-deletes anything itself; the RPC owns every write.
    expect(fake.calls.filter((c) => c.op !== 'select')).toEqual([]);
  });

  it('passes p_is_admin true for an admin, who may undo another user batch', async () => {
    const tables = undoTables();
    for (const row of tables.uhp_clients) {
      if (row.import_batch_id === BATCH_ID) row.created_by = OTHER_USER_ID;
    }
    const fake = createFakeAdmin(tables);
    fake.setRpcResult(undoResult());
    authAs(fake, { role: 'admin' });
    const response = await callUndo();
    expect(response.status).toBe(200);
    expect(fake.rpcCalls[0]?.args).toEqual({
      p_batch_id: BATCH_ID,
      p_actor_id: USER_ID,
      p_is_admin: true,
    });
  });

  it('removes the returned storage paths and audits each removed attachment before the import', async () => {
    const fake = createFakeAdmin(undoTables());
    fake.setRpcResult(undoResult());
    authAs(fake);
    await callUndo();

    expect(fake.removedPaths).toEqual(['clients/a/shot.png', 'clients/b/shot.png']);
    const audits = vi.mocked(logActivity).mock.calls.map(([, params]) => params);
    expect(audits).toEqual([
      expect.objectContaining({
        userId: USER_ID,
        action: 'delete_uhp_client_attachment',
        tableName: 'uhp_client_attachments',
        recordId: 'att-1',
        metadata: { importBatchId: BATCH_ID },
      }),
      expect.objectContaining({
        action: 'delete_uhp_client_attachment',
        recordId: 'att-2',
        metadata: { importBatchId: BATCH_ID },
      }),
      expect.objectContaining({
        action: 'delete_uhp_client_import',
        tableName: 'uhp_clients',
        recordId: BATCH_ID,
        metadata: { deleted: 2, kept: 3 },
      }),
    ]);
    const auditText = JSON.stringify(audits);
    expect(auditText).not.toContain('shot.png');
    for (const term of PII) expect(auditText).not.toContain(term);
  });

  it('removes no storage objects and writes only the import audit when nothing was attached', async () => {
    const fake = createFakeAdmin(undoTables());
    fake.setRpcResult(undoResult({ attachments: [] }));
    authAs(fake);
    expect((await callUndo()).status).toBe(200);
    expect(fake.removedPaths).toEqual([]);
    expect(fake.admin.storage.from).not.toHaveBeenCalled();
    expect(vi.mocked(logActivity).mock.calls.map(([, p]) => p.action)).toEqual([
      'delete_uhp_client_import',
    ]);
  });

  it('answers 404 for a user who is neither admin nor the batch owner, without calling the RPC', async () => {
    const tables = undoTables();
    for (const row of tables.uhp_clients) {
      if (row.import_batch_id === BATCH_ID) row.created_by = OTHER_USER_ID;
    }
    const fake = createFakeAdmin(tables);
    authAs(fake, { role: 'employee' });
    const response = await callUndo();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Import not found' });
    expect(fake.rpcCalls).toEqual([]);
    expect(logActivity).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown batch', async () => {
    const fake = createFakeAdmin(seedTables());
    authAs(fake, { role: 'admin' });
    const response = await callUndo('12345678-1234-4234-8234-123456789012');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Import not found' });
    expect(fake.rpcCalls).toEqual([]);
  });

  it('answers 409 once the batch is more than 24 hours old, without calling the RPC', async () => {
    const tables = undoTables();
    const [oldest] = tables.uhp_clients.filter((r) => r.import_batch_id === BATCH_ID);
    if (oldest) oldest.created_at = iso(-25 * HOURS);
    const fake = createFakeAdmin(tables);
    authAs(fake, { role: 'admin' });
    const response = await callUndo();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'The undo window has passed' });
    expect(fake.rpcCalls).toEqual([]);
    expect(logActivity).not.toHaveBeenCalled();
  });

  it('allows undo just inside the 24 hour window', async () => {
    const tables = undoTables();
    for (const row of tables.uhp_clients) {
      if (row.import_batch_id === BATCH_ID) row.created_at = iso(-23 * HOURS);
    }
    const fake = createFakeAdmin(tables);
    fake.setRpcResult(undoResult({ attachments: [] }));
    authAs(fake);
    expect((await callUndo()).status).toBe(200);
  });

  it.each([
    [
      'an RPC error',
      {
        data: null,
        error: { message: 'rpc failed', details: 'Zelda Fitzgerald zelda.pii@example.com' },
      },
    ],
    ['a malformed RPC result', { data: { deleted: 'two' }, error: null }],
    ['an RPC result without attachments', { data: { deleted: 1, kept: 0 }, error: null }],
  ])('returns 500 and logs only a message for %s', async (_name, result) => {
    const fake = createFakeAdmin(undoTables());
    fake.setRpcResult(result);
    authAs(fake);
    const response = await callUndo();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to undo import' });
    expect(fake.removedPaths).toEqual([]);
    expect(logActivity).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    for (const term of PII) expect(loggedText()).not.toContain(term);
  });

  it('still succeeds and audits when storage removal fails, logging only the message', async () => {
    const fake = createFakeAdmin(undoTables());
    fake.setRpcResult(undoResult());
    fake.failStorage({
      message: 'storage remove failed',
      details: 'path clients/a/shot.png for Zelda Fitzgerald zelda.pii@example.com',
    });
    authAs(fake);
    const response = await callUndo();
    expect(response.status).toBe(200);
    expect(errorSpy).toHaveBeenCalled();
    for (const term of PII) expect(loggedText()).not.toContain(term);
    expect(vi.mocked(logActivity).mock.calls).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Approved emails: `emailApproved: true` swaps the strict email check for a relaxed, bounded one
// ---------------------------------------------------------------------------

describe('POST /api/uhp/clients/import: approved emails', () => {
  // Not strictly valid (no top-level domain), but a plausible typo the user may keep.
  const LOOSE = 'jane.loose@example';
  const row = (overrides: Partial<CommitRow> & { emailApproved?: boolean }) => ({
    clientKey: 'k1',
    action: 'create' as const,
    name: 'Loose Email',
    ...overrides,
  });
  /** The 400 must come from the email field of row 0, not from some earlier check. */
  const emailIssue = (body: unknown) => {
    const parsed = uhpClientImportSchema.safeParse(body);
    expect(parsed.success).toBe(false);
    if (parsed.success) return [];
    return parsed.error.issues.filter((i) => i.path.join('.') === 'rows.0.email');
  };

  it('rejects the strict-invalid email when it is not approved, naming the email field', async () => {
    const fake = createFakeAdmin(seedTables());
    authAs(fake);
    const body = commitBody([row({ email: LOOSE })]);
    const response = await callCommit(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'Invalid import' });
    expect(emailIssue(body).length).toBeGreaterThanOrEqual(1);
    expect(fake.calls.filter((c) => c.op !== 'select')).toEqual([]);
  });

  it('rejects it when emailApproved is explicitly false', async () => {
    authAs(createFakeAdmin(seedTables()));
    const body = commitBody([row({ email: LOOSE, emailApproved: false })]);
    expect((await callCommit(body)).status).toBe(400);
    expect(emailIssue(body).length).toBeGreaterThanOrEqual(1);
  });

  it('accepts the same email when approved and saves it as typed', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(commitBody([row({ email: LOOSE, emailApproved: true })]));
    expect(response.status).toBe(201);
    const saved = tables.uhp_clients.find((r) => r.import_row_key === 'k1');
    expect(saved).toMatchObject({ name: 'Loose Email', email: LOOSE });
    expect(saved).not.toHaveProperty('emailApproved');
    expect(saved).not.toHaveProperty('email_approved');
  });

  it('still accepts a strictly valid email without the flag', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(commitBody([row({ email: 'ok.person@example.com' })]));
    expect(response.status).toBe(201);
    expect(tables.uhp_clients.find((r) => r.import_row_key === 'k1')?.email).toBe(
      'ok.person@example.com'
    );
  });

  it.each([
    ['whitespace inside', 'jane doe@example.com'],
    ['a tab', 'jane\t@example.com'],
    ['a control character', 'jane\u0007@example.com'],
    ['a less-than sign', '<jane@example.com'],
    ['a greater-than sign', 'jane@example.com>'],
    ['a double quote', '"jane"@example.com'],
    ['a single quote', "jane'@example.com"],
    ['no @', 'jane.example.com'],
    ['two @', 'jane@@example.com'],
    ['two @ with text between', 'jane@x@example.com'],
    ['nothing before the @', '@example.com'],
    ['nothing after the @', 'jane@'],
    ['a bidi control (U+202E)', 'jane\u202e@example.com'],
    ['a C1 control (U+0085)', 'jane\u0085@example.com'],
    ['a zero-width space (U+200B)', 'jane\u200b@example.com'],
    ['a non-ASCII letter in the local part', 'j\u00e4ne@example.com'],
    ['a non-ASCII letter in the domain', 'jane@ex\u00e4mple.com'],
    ['a Kelvin sign that lowercases to an ASCII k', '\u212Aelvin@example.com'],
    ['more than 320 characters', `${'a'.repeat(320)}@example.com`],
  ])('rejects an approved email with %s, at the email field', async (_name, email) => {
    const fake = createFakeAdmin(seedTables());
    authAs(fake);
    const body = commitBody([row({ email, emailApproved: true })]);
    const response = await callCommit(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'Invalid import' });
    expect(emailIssue(body).length).toBeGreaterThanOrEqual(1);
    expect(fake.calls.filter((c) => c.op !== 'select')).toEqual([]);
  });

  it.each([
    ['a three-character email', 'a@b'],
    ['an email at exactly 320 characters', `${'a'.repeat(100)}@${'b'.repeat(219)}`],
  ])('accepts an approved email that is %s (the bounds are inclusive)', async (_name, email) => {
    expect(email.length === 3 || email.length === 320).toBe(true);
    authAs(createFakeAdmin(seedTables()));
    const response = await callCommit(commitBody([row({ email, emailApproved: true })]));
    expect(response.status).toBe(201);
  });

  it('trims an approved email before checking it', async () => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(
      commitBody([row({ email: `  ${LOOSE}  `, emailApproved: true })])
    );
    expect(response.status).toBe(201);
    expect(tables.uhp_clients.find((r) => r.import_row_key === 'k1')?.email).toBe(LOOSE);
  });

  it('approves per row: one approved row does not relax its neighbour', async () => {
    const fake = createFakeAdmin(seedTables());
    authAs(fake);
    const body = commitBody([
      row({ email: LOOSE, emailApproved: true }),
      row({ clientKey: 'k2', name: 'Strict Neighbour', email: 'also.loose@example' }),
    ]);
    const response = await callCommit(body);
    expect(response.status).toBe(400);
    const parsed = uhpClientImportSchema.safeParse(body);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((i) => i.path.join('.'))).toEqual(['rows.1.email']);
    }
    expect(fake.calls.filter((c) => c.op !== 'select')).toEqual([]);
  });

  it('relies on a Kelvin sign really lowercasing to ASCII (the premise of the case above)', () => {
    expect('\u212Aelvin@example.com'.toLowerCase()).toBe('kelvin@example.com');
  });

  it('refuses a Kelvin-sign address even though an ASCII twin already exists', async () => {
    const tables = seedTables();
    tables.uhp_clients?.push(
      liveClient({ id: MISSING_ID, name: 'Kelvin Twin', email: 'kelvin@example.com' })
    );
    const fake = createFakeAdmin(tables);
    authAs(fake);
    const body = commitBody([
      row({ email: '\u212Aelvin@example.com', emailApproved: true, name: 'Kelvin Imposter' }),
    ]);
    const response = await callCommit(body);
    expect(response.status).toBe(400);
    expect(emailIssue(body).length).toBeGreaterThanOrEqual(1);
    expect(tables.uhp_clients.some((r) => r.name === 'Kelvin Imposter')).toBe(false);
    expect(fake.calls.filter((c) => c.op !== 'select')).toEqual([]);
  });

  it.each([
    ['consecutive dots', 'jane..doe@example'],
    ['a leading dot', '.jane@example'],
    ['a hyphen-led domain', 'jane@-example'],
    ['a plus tag', 'jane+tag@example'],
    ['ASCII punctuation', 'x!#$%&*/=?^_{|}~y@example'],
  ])('still accepts an approved ASCII email with %s', async (_name, email) => {
    const tables = seedTables();
    authAs(createFakeAdmin(tables));
    const response = await callCommit(commitBody([row({ email, emailApproved: true })]));
    expect(response.status).toBe(201);
    expect(tables.uhp_clients.find((r) => r.import_row_key === 'k1')?.email).toBe(email);
  });
});
