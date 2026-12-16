import { getCrmAuthedContext, listCrmAccessGrants } from '@/app/api/crm/_lib';
import { loadCrmAccessPeople } from '@/app/api/crm/access-grants/_people';
import * as crmRoute from '@/app/api/crm/access-grants/route';
import { getUhpAuthedContext } from '@/app/api/uhp/_lib';
import { loadUhpAccessPeople } from '@/app/api/uhp/access-grants/_people';
import * as uhpRoute from '@/app/api/uhp/access-grants/route';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/api/uhp/_lib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/uhp/_lib')>();
  return { ...actual, getUhpAuthedContext: vi.fn() };
});
vi.mock('@/app/api/crm/_lib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/crm/_lib')>();
  return { ...actual, getCrmAuthedContext: vi.fn(), listCrmAccessGrants: vi.fn() };
});
vi.mock('@/app/api/uhp/access-grants/_people', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/uhp/access-grants/_people')>();
  return { ...actual, loadUhpAccessPeople: vi.fn() };
});
vi.mock('@/app/api/crm/access-grants/_people', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/crm/access-grants/_people')>();
  return { ...actual, loadCrmAccessPeople: vi.fn() };
});
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: vi.fn(),
  createSupabaseServerClient: vi.fn(),
}));
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const ALEX = '22222222-2222-4222-8222-222222222222';
const VERSION = 'a'.repeat(32);
const NEW_VERSION = 'b'.repeat(32);
const ALEX_EMAIL = 'alex.rivera@example.com';

const rpc = vi.fn();
const adminClient = { from: vi.fn() };

interface RouteCase {
  name: 'uhp' | 'crm';
  route: typeof uhpRoute | typeof crmRoute;
  url: string;
  rpcName: string;
  rpcArg: 'p_modules' | 'p_trackers';
  scopes: [string, string, string];
  loader: typeof loadUhpAccessPeople | typeof loadCrmAccessPeople;
  signedInAs: (role: string) => void;
  signedOut: () => void;
  logPrefix: string;
}

const UHP: RouteCase = {
  name: 'uhp',
  route: uhpRoute,
  url: 'http://localhost/api/uhp/access-grants',
  rpcName: 'set_uhp_access_grants',
  rpcArg: 'p_modules',
  scopes: ['client_tracker', 'portal_reminders', 'volume_points'],
  loader: loadUhpAccessPeople,
  signedInAs: (role) => {
    vi.mocked(getUhpAuthedContext).mockResolvedValue({
      ok: true,
      context: {
        supabase: { rpc },
        admin: adminClient,
        userId: ADMIN_ID,
        role,
        grantedModules: [],
        workspaceAccessLevel: null,
      },
    } as never);
  },
  signedOut: () => {
    vi.mocked(getUhpAuthedContext).mockResolvedValue({
      ok: false,
      status: 401,
      error: 'Unauthorized',
    } as never);
  },
  logPrefix: 'uhp_access',
};

const CRM: RouteCase = {
  name: 'crm',
  route: crmRoute,
  url: 'http://localhost/api/crm/access-grants',
  rpcName: 'set_crm_access_grants',
  rpcArg: 'p_trackers',
  scopes: ['meta_leads', 'google_ads_leads', 'sn_tech_inquiries'],
  loader: loadCrmAccessPeople,
  signedInAs: (role) => {
    vi.mocked(getCrmAuthedContext).mockResolvedValue({
      ok: true,
      context: {
        supabase: { rpc },
        supabaseAdmin: adminClient,
        user: { id: ADMIN_ID },
        role,
        grantedTrackers: [],
        workspaceAccessLevel: null,
      },
    } as never);
  },
  signedOut: () => {
    vi.mocked(getCrmAuthedContext).mockResolvedValue({
      ok: false,
      status: 401,
      error: 'Unauthorized',
    } as never);
  },
  logPrefix: 'crm_access',
};

function person(scopes: Array<string>) {
  return {
    userId: ALEX,
    fullName: 'Alex Rivera',
    email: ALEX_EMAIL,
    avatarUrl: null,
    role: 'employee',
    position: 'Analyst',
    departmentName: 'Marketing',
    version: NEW_VERSION,
    grants: scopes.map((scopeId) => ({ scopeId })),
  };
}

function request(url: string, method: string, body?: unknown) {
  return new NextRequest(url, {
    method,
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

function loggedText() {
  return JSON.stringify(vi.mocked(console.error).mock.calls);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe.each([UHP, CRM])('$name access-grants route', (feature) => {
  const [scopeA, scopeB] = feature.scopes;
  const put = (body: unknown) => feature.route.PUT(request(feature.url, 'PUT', body));
  const getPeople = () => feature.route.GET(request(`${feature.url}?view=people`, 'GET'));
  const validBody = (overrides: Record<string, unknown> = {}) => ({
    userId: ALEX,
    expectedVersion: VERSION,
    scopes: [scopeA, scopeB],
    ...overrides,
  });

  beforeEach(() => {
    vi.mocked(feature.loader).mockResolvedValue({
      scopes: [],
      people: [person([scopeA])],
    } as never);
  });

  describe('authentication and role', () => {
    const calls: Array<[string, () => Promise<Response>]> = [
      ['GET ?view=people', getPeople],
      ['PUT', () => put(validBody())],
    ];

    it.each(calls)('%s returns 401 when signed out, before touching data', async (_m, call) => {
      feature.signedOut();
      const response = await call();
      expect(response.status).toBe(401);
      expect(rpc).not.toHaveBeenCalled();
      expect(feature.loader).not.toHaveBeenCalled();
    });

    it.each(
      calls.flatMap(([method, call]) =>
        ['employee', 'associate', 'workspace_user'].map((role) => [method, role, call] as const)
      )
    )('%s returns 403 for a %s', async (_m, role, call) => {
      feature.signedInAs(role);
      const response = await call();
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'Forbidden' });
      expect(rpc).not.toHaveBeenCalled();
      expect(feature.loader).not.toHaveBeenCalled();
    });

    it.each(['admin', 'super_admin'])(
      'GET ?view=people returns the people view for a %s',
      async (role) => {
        feature.signedInAs(role);
        const response = await getPeople();
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ data: { scopes: [], people: [person([scopeA])] } });
        expect(feature.loader).toHaveBeenCalledWith(adminClient);
      }
    );

    it('keeps the existing POST and DELETE handlers', () => {
      expect(typeof feature.route.POST).toBe('function');
      expect(typeof feature.route.DELETE).toBe('function');
    });
  });

  describe('PUT request validation', () => {
    const cases: Array<[string, unknown]> = [
      ['a duplicate scope', validBody({ scopes: [scopeA, scopeA] })],
      ['an unknown scope', validBody({ scopes: ['payroll'] })],
      [
        'a scope from the other feature',
        validBody({ scopes: [feature.name === 'uhp' ? 'meta_leads' : 'volume_points'] }),
      ],
      ['an uppercase version', validBody({ expectedVersion: 'A'.repeat(32) })],
      ['a short version', validBody({ expectedVersion: 'abc123' })],
      ['a missing version', validBody({ expectedVersion: undefined })],
      ['a non-uuid user id', validBody({ userId: 'alex-rivera' })],
      ['scopes that are not an array', validBody({ scopes: scopeA })],
      ['a non-string scope', validBody({ scopes: [1] })],
      ['an extra top-level key', validBody({ role: 'admin' })],
      ['a per-scope object (the marketing shape)', validBody({ scopes: [{ scopeId: scopeA }] })],
      ['an array body', [validBody()]],
      ['a body that is not JSON', '{not json'],
    ];

    it.each(cases)('rejects %s with 400 and never calls the RPC', async (_label, body) => {
      feature.signedInAs('admin');
      const response = await put(body);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('Invalid request body');
      expect(rpc).not.toHaveBeenCalled();
    });

    it('accepts an empty scope list (remove all)', async () => {
      feature.signedInAs('admin');
      rpc.mockResolvedValue({ data: { version: NEW_VERSION, scopes: [] }, error: null });
      const response = await put(validBody({ scopes: [] }));
      expect(response.status).toBe(200);
      expect(rpc.mock.calls[0]?.[1]).toMatchObject({ [feature.rpcArg]: [] });
    });

    it('lowercases the user id before calling the RPC', async () => {
      feature.signedInAs('admin');
      rpc.mockResolvedValue({ data: { version: NEW_VERSION, scopes: [scopeA] }, error: null });
      await put(validBody({ userId: ALEX.toUpperCase(), scopes: [scopeA] }));
      expect(rpc.mock.calls[0]?.[1]).toMatchObject({ p_user_id: ALEX });
    });
  });

  describe('PUT success', () => {
    it('calls the RPC through the RLS-scoped client and returns the receipt and the person', async () => {
      feature.signedInAs('admin');
      rpc.mockResolvedValue({
        data: { version: NEW_VERSION, scopes: [scopeA, scopeB] },
        error: null,
      });
      vi.mocked(feature.loader).mockResolvedValue({
        scopes: [],
        people: [person([scopeA, scopeB])],
      } as never);

      const response = await put(validBody());
      expect(response.status).toBe(200);
      expect(rpc).toHaveBeenCalledWith(feature.rpcName, {
        p_user_id: ALEX,
        p_expected_version: VERSION,
        [feature.rpcArg]: [scopeA, scopeB],
      });
      expect(feature.loader).toHaveBeenCalledWith(adminClient, ALEX);
      expect(await response.json()).toEqual({
        data: {
          receipt: {
            userId: ALEX,
            version: NEW_VERSION,
            grants: [{ scopeId: scopeA }, { scopeId: scopeB }],
          },
          person: person([scopeA, scopeB]),
        },
      });
    });

    it('builds the receipt from what the RPC committed, not from the re-read', async () => {
      feature.signedInAs('admin');
      rpc.mockResolvedValue({ data: { version: NEW_VERSION, scopes: [scopeB] }, error: null });
      vi.mocked(feature.loader).mockResolvedValue({
        scopes: [],
        people: [person([scopeA])],
      } as never);
      const body = await (await put(validBody({ scopes: [scopeB] }))).json();
      expect(body.data.receipt).toEqual({
        userId: ALEX,
        version: NEW_VERSION,
        grants: [{ scopeId: scopeB }],
      });
    });

    it('stays 200 with person null when the re-read fails after a committed save', async () => {
      feature.signedInAs('admin');
      rpc.mockResolvedValue({ data: { version: NEW_VERSION, scopes: [scopeA] }, error: null });
      vi.mocked(feature.loader).mockRejectedValue({ code: 'PGRST301', message: ALEX_EMAIL });
      const response = await put(validBody({ scopes: [scopeA] }));
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data.person).toBeNull();
      expect(body.data.receipt.version).toBe(NEW_VERSION);
      expect(loggedText()).not.toContain(ALEX_EMAIL);
      expect(loggedText()).toContain('PGRST301');
    });
  });

  describe('PUT RPC result mapping', () => {
    const results: Array<[string, number, string]> = [
      ['stale', 409, "Someone else changed this person's access. Review it and save again."],
      ['unknown_scope', 400, 'One of the selected areas is not available.'],
      ['ineligible_user', 422, "This person can't be given access."],
      ['user_not_found', 404, 'User not found'],
      ['invalid_request', 400, 'Invalid request body'],
    ];

    it.each(results)('maps %s to %i', async (code, status, message) => {
      feature.signedInAs('admin');
      rpc.mockResolvedValue({ data: { error: code }, error: null });
      const response = await put(validBody());
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: message, code });
      expect(feature.loader).not.toHaveBeenCalled();
    });

    it('maps an unknown RPC error string to a generic 500', async () => {
      feature.signedInAs('admin');
      rpc.mockResolvedValue({ data: { error: 'surprise' }, error: null });
      const response = await put(validBody());
      expect(response.status).toBe(500);
      expect(loggedText()).toContain('unknown_rpc_error');
    });

    it('maps an unexpected RPC result shape to a generic 500', async () => {
      feature.signedInAs('admin');
      rpc.mockResolvedValue({ data: { version: 7 }, error: null });
      const response = await put(validBody());
      expect(response.status).toBe(500);
      expect(loggedText()).toContain('unexpected_result');
    });
  });

  describe('PUT database errors', () => {
    it('maps 42501 (not an admin) to 403', async () => {
      feature.signedInAs('admin');
      rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'denied' } });
      const response = await put(validBody());
      expect(response.status).toBe(403);
    });

    it.each(['23505', '40P01', '55000'])(
      'maps %s (another writer won) to 409 stale',
      async (code) => {
        feature.signedInAs('admin');
        rpc.mockResolvedValue({ data: null, error: { code, message: 'conflict' } });
        const response = await put(validBody());
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: 'stale' });
      }
    );

    it('maps any other database error to a generic 500, logging only the code', async () => {
      feature.signedInAs('admin');
      rpc.mockResolvedValue({
        data: null,
        error: { code: 'XX000', message: `boom for ${ALEX_EMAIL}`, details: 'Alex Rivera' },
      });
      const response = await put(validBody());
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Something went wrong. Please try again.' });
      expect(loggedText()).toContain('XX000');
      expect(loggedText()).not.toContain(ALEX_EMAIL);
      expect(loggedText()).not.toContain('Alex Rivera');
    });

    it('logs only a code when the people view fails (GET)', async () => {
      feature.signedInAs('admin');
      vi.mocked(feature.loader).mockRejectedValue({
        code: 'PGRST116',
        message: `no row for ${ALEX_EMAIL}`,
      });
      const response = await getPeople();
      expect(response.status).toBe(500);
      expect(loggedText()).toContain('PGRST116');
      expect(loggedText()).not.toContain(ALEX_EMAIL);
    });

    it('logs only a code when the handler throws', async () => {
      feature.signedInAs('admin');
      rpc.mockRejectedValue(new Error(`network down for ${ALEX_EMAIL}`));
      const response = await put(validBody());
      expect(response.status).toBe(500);
      expect(loggedText()).not.toContain(ALEX_EMAIL);
    });
  });
});

/**
 * A chainable PostgREST stand-in. Every builder method returns the chain; the chain
 * resolves (await, `single`, `maybeSingle`) to the response configured for its table and
 * operation. Records insert and update payloads.
 */
function chainClient(
  responses: Partial<
    Record<string, { data: unknown; error: { code?: string; message?: string } | null }>
  >
) {
  const inserts: Array<{ table: string; values: unknown }> = [];
  const updates: Array<{ table: string; values: unknown }> = [];
  const from = vi.fn((table: string) => {
    let operation = 'select';
    const respond = async () => responses[`${table}:${operation}`] ?? { data: [], error: null };
    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'is', 'in', 'not', 'order', 'gt', 'or', 'limit']) {
      chain[method] = () => chain;
    }
    chain.insert = (values: unknown) => {
      operation = 'insert';
      inserts.push({ table, values });
      return chain;
    };
    chain.update = (values: unknown) => {
      operation = 'update';
      updates.push({ table, values });
      return chain;
    };
    chain.single = respond;
    chain.maybeSingle = respond;
    // biome-ignore lint/suspicious/noThenProperty: a PostgREST builder is awaited directly.
    chain.then = (resolve: (value: unknown) => void, reject: (reason: unknown) => void) =>
      respond().then(resolve, reject);
    return chain;
  });
  return { from, inserts, updates };
}

describe('GET ?view= validation', () => {
  it.each([UHP, CRM])('$name rejects an unknown view with 400', async (feature) => {
    feature.signedInAs('admin');
    const response = await feature.route.GET(request(`${feature.url}?view=everyone`, 'GET'));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid view' });
    expect(feature.loader).not.toHaveBeenCalled();
  });

  it('CRM without a view returns the legacy per-tracker list', async () => {
    CRM.signedInAs('admin');
    vi.mocked(listCrmAccessGrants).mockResolvedValue([] as never);
    const response = await crmRoute.GET(request(`${CRM.url}?tracker=meta_leads`, 'GET'));
    expect(response.status).toBe(200);
    expect(listCrmAccessGrants).toHaveBeenCalledWith('meta_leads');
    expect(loadCrmAccessPeople).not.toHaveBeenCalled();
  });
});

describe('CRM POST: eligibility comes from the database trigger', () => {
  const post = (body: unknown) => crmRoute.POST(request(CRM.url, 'POST', body));

  function withInsertResult(result: {
    data: unknown;
    error: { code?: string; message?: string } | null;
  }) {
    const client = chainClient({ 'crm_access_grants:insert': result });
    vi.mocked(createSupabaseAdminClient).mockReturnValue({ from: client.from } as never);
    return client;
  }

  it('reads no department or role itself: it only inserts', async () => {
    CRM.signedInAs('admin');
    vi.mocked(listCrmAccessGrants).mockResolvedValue([] as never);
    const client = withInsertResult({ data: { id: 'grant-1' }, error: null });
    const response = await post({ userId: ALEX, tracker: 'meta_leads' });
    expect(response.status).toBe(201);
    expect(client.from.mock.calls.map(([table]) => table)).toEqual(['crm_access_grants']);
    expect(client.inserts).toEqual([
      {
        table: 'crm_access_grants',
        values: { user_id: ALEX, tracker: 'meta_leads', granted_by: ADMIN_ID },
      },
    ]);
  });

  it.each([
    ['UA422', 422, { error: "This person can't be given access.", code: 'ineligible_user' }],
    ['UA404', 404, { error: 'User not found' }],
    ['23505', 409, { error: 'CRM access is already granted for this user and tracker' }],
  ])('maps the trigger or index error %s to %i', async (code, status, body) => {
    CRM.signedInAs('admin');
    withInsertResult({ data: null, error: { code, message: `detail with ${ALEX}` } });
    const response = await post({ userId: ALEX, tracker: 'meta_leads' });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(body);
  });

  it.each(['40P01', '55000'])('maps %s (another writer won) to 409', async (code) => {
    CRM.signedInAs('admin');
    withInsertResult({ data: null, error: { code, message: 'conflict' } });
    const response = await post({ userId: ALEX, tracker: 'meta_leads' });
    expect(response.status).toBe(409);
  });

  it('maps the write trigger refusal (42501) to 403', async () => {
    CRM.signedInAs('admin');
    withInsertResult({ data: null, error: { code: '42501', message: 'permission denied' } });
    const response = await post({ userId: ALEX, tracker: 'meta_leads' });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Forbidden' });
  });

  it('logs any other insert error by code only', async () => {
    CRM.signedInAs('admin');
    withInsertResult({
      data: null,
      error: { code: 'XX000', message: `Key (user_id)=(${ALEX}) for ${ALEX_EMAIL}` },
    });
    const response = await post({ userId: ALEX, tracker: 'meta_leads' });
    expect(response.status).toBe(500);
    expect(loggedText()).toContain('XX000');
    expect(loggedText()).not.toContain(ALEX_EMAIL);
    expect(loggedText()).not.toContain(ALEX);
  });
});

describe('CRM DELETE: conflicts and missing grants', () => {
  const del = () =>
    crmRoute.DELETE(request(CRM.url, 'DELETE', { userId: ALEX, tracker: 'meta_leads' }));

  function withUpdateResult(result: {
    data: unknown;
    error: { code?: string; message?: string } | null;
  }) {
    const client = chainClient({ 'crm_access_grants:update': result });
    vi.mocked(createSupabaseAdminClient).mockReturnValue({ from: client.from } as never);
  }

  it.each(['40P01', '23505', '55000'])('maps %s to 409', async (code) => {
    CRM.signedInAs('admin');
    withUpdateResult({ data: null, error: { code, message: `detail ${ALEX}` } });
    const response = await del();
    expect(response.status).toBe(409);
    expect(loggedText()).not.toContain(ALEX);
  });

  it('maps the write trigger refusal (42501) to 403', async () => {
    CRM.signedInAs('admin');
    withUpdateResult({ data: null, error: { code: '42501', message: 'permission denied' } });
    expect((await del()).status).toBe(403);
  });

  it('returns 404 when there is no active grant', async () => {
    CRM.signedInAs('admin');
    withUpdateResult({ data: null, error: null });
    expect((await del()).status).toBe(404);
  });

  it('logs another database error by code only', async () => {
    CRM.signedInAs('admin');
    withUpdateResult({ data: null, error: { code: 'XX000', message: ALEX_EMAIL } });
    const response = await del();
    expect(response.status).toBe(500);
    expect(loggedText()).toContain('XX000');
    expect(loggedText()).not.toContain(ALEX_EMAIL);
  });
});

describe('UHP POST and DELETE (retained per-module handlers)', () => {
  const body = { userId: ALEX, module: 'client_tracker' };
  const activeEmployee = {
    data: { id: ALEX, role: 'employee', status: 'active', deleted_at: null },
    error: null,
  };

  function useAdmin(client: ReturnType<typeof chainClient>) {
    adminClient.from.mockImplementation(client.from);
  }

  it('a re-grant inserts a new row and never reactivates an old one', async () => {
    UHP.signedInAs('admin');
    const client = chainClient({
      'users:select': activeEmployee,
      'uhp_access_grants:insert': { data: { id: 'grant-2' }, error: null },
    });
    useAdmin(client);
    const response = await uhpRoute.POST(request(UHP.url, 'POST', body));
    expect(response.status).toBe(201);
    expect(client.updates).toEqual([]);
    expect(client.inserts).toEqual([
      {
        table: 'uhp_access_grants',
        values: { user_id: ALEX, module: 'client_tracker', granted_by: ADMIN_ID },
      },
    ]);
  });

  it.each(['23505', '40P01', '55000'])('POST maps %s to 409', async (code) => {
    UHP.signedInAs('admin');
    useAdmin(
      chainClient({
        'users:select': activeEmployee,
        'uhp_access_grants:insert': { data: null, error: { code, message: `detail ${ALEX}` } },
      })
    );
    const response = await uhpRoute.POST(request(UHP.url, 'POST', body));
    expect(response.status).toBe(409);
    expect(loggedText()).not.toContain(ALEX);
  });

  it.each(['23505', '40P01', '55000'])('DELETE maps %s to 409', async (code) => {
    UHP.signedInAs('admin');
    useAdmin(
      chainClient({
        'uhp_access_grants:update': { data: null, error: { code, message: `detail ${ALEX}` } },
      })
    );
    const response = await uhpRoute.DELETE(request(UHP.url, 'DELETE', body));
    expect(response.status).toBe(409);
  });

  it('POST and DELETE map the write trigger refusal (42501) to 403', async () => {
    UHP.signedInAs('admin');
    const denied = { data: null, error: { code: '42501', message: 'permission denied' } };
    useAdmin(chainClient({ 'users:select': activeEmployee, 'uhp_access_grants:insert': denied }));
    expect((await uhpRoute.POST(request(UHP.url, 'POST', body))).status).toBe(403);
    useAdmin(chainClient({ 'uhp_access_grants:update': denied }));
    expect((await uhpRoute.DELETE(request(UHP.url, 'DELETE', body))).status).toBe(403);
  });

  it('DELETE returns 404 when there is no active grant, and 500 (code only) on another error', async () => {
    UHP.signedInAs('admin');
    useAdmin(chainClient({ 'uhp_access_grants:update': { data: null, error: null } }));
    expect((await uhpRoute.DELETE(request(UHP.url, 'DELETE', body))).status).toBe(404);

    useAdmin(
      chainClient({
        'uhp_access_grants:update': { data: null, error: { code: 'XX000', message: ALEX_EMAIL } },
      })
    );
    const response = await uhpRoute.DELETE(request(UHP.url, 'DELETE', body));
    expect(response.status).toBe(500);
    expect(loggedText()).toContain('XX000');
    expect(loggedText()).not.toContain(ALEX_EMAIL);
  });
});
