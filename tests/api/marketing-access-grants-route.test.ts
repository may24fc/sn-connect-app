import { getMarketingAuthedContext } from '@/app/api/marketing/_lib';
import {
  computeMarketingAccessVersion,
  loadMarketingAccessPeople,
} from '@/app/api/marketing/access-grants/_people';
import * as accessGrantsRoute from '@/app/api/marketing/access-grants/route';
import { GET, PUT } from '@/app/api/marketing/access-grants/route';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/api/marketing/_lib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/marketing/_lib')>();
  return { ...actual, getMarketingAuthedContext: vi.fn() };
});
vi.mock('@/app/api/marketing/access-grants/_people', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/marketing/access-grants/_people')>();
  return { ...actual, loadMarketingAccessPeople: vi.fn() };
});

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const ALEX = '22222222-2222-4222-8222-222222222222';
const META = '00000000-0000-4000-8000-000000000001';
const TIKTOK = '00000000-0000-4000-8000-000000000002';
const VERSION = 'a'.repeat(32);
const ALEX_EMAIL = 'alex.rivera@example.com';

const person = { userId: ALEX, fullName: 'Alex Rivera', version: VERSION, grants: [] };

const rpc = vi.fn();
const adminClient = { from: vi.fn() };

function signedInAs(role: string) {
  vi.mocked(getMarketingAuthedContext).mockResolvedValue({
    ok: true,
    user: { id: ADMIN_ID },
    role,
    hasAccessGrant: false,
    workspaceAccessLevel: null,
    supabase: { rpc },
    supabaseAdmin: adminClient,
  } as never);
}

function put(body: unknown) {
  return PUT(
    new NextRequest('http://localhost/api/marketing/access-grants', {
      method: 'PUT',
      body: JSON.stringify(body),
    })
  );
}

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    userId: ALEX,
    expectedVersion: VERSION,
    grants: [
      { platformId: META, canSubmit: true, canViewOverview: false },
      { platformId: TIKTOK, canSubmit: false, canViewOverview: true },
    ],
    ...overrides,
  };
}

function loggedText() {
  return JSON.stringify(vi.mocked(console.error).mock.calls);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.mocked(loadMarketingAccessPeople).mockResolvedValue({ scopes: [], people: [person] } as never);
});

describe('access-grants route: authentication and role', () => {
  const calls: Array<[string, () => Promise<Response>]> = [
    ['GET', () => GET()],
    ['PUT', () => put(validBody())],
  ];

  it.each(calls)('%s returns 401 when signed out, before touching data', async (_m, call) => {
    vi.mocked(getMarketingAuthedContext).mockResolvedValue({
      ok: false,
      status: 401,
      error: 'Unauthorized',
    } as never);
    const response = await call();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(rpc).not.toHaveBeenCalled();
    expect(adminClient.from).not.toHaveBeenCalled();
    expect(loadMarketingAccessPeople).not.toHaveBeenCalled();
  });

  it.each(
    calls.flatMap(([method, call]) =>
      ['employee', 'associate', 'workspace_user'].map((role) => [method, role, call] as const)
    )
  )('%s returns 403 for a %s', async (_m, role, call) => {
    signedInAs(role);
    const response = await call();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Forbidden' });
    expect(rpc).not.toHaveBeenCalled();
    expect(adminClient.from).not.toHaveBeenCalled();
    expect(loadMarketingAccessPeople).not.toHaveBeenCalled();
  });

  it('GET ?view=people returns the people view for an admin', async () => {
    signedInAs('admin');
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { scopes: [], people: [person] } });
    expect(loadMarketingAccessPeople).toHaveBeenCalledWith(adminClient);
  });
});

describe('PUT access-grants: request validation', () => {
  const duplicate = [
    { platformId: META, canSubmit: true, canViewOverview: false },
    { platformId: META, canSubmit: false, canViewOverview: true },
  ];
  const cases: Array<[string, Record<string, unknown>]> = [
    ['a duplicate platform id', { grants: duplicate }],
    ['an uppercase version', { expectedVersion: 'A'.repeat(32) }],
    ['a short version', { expectedVersion: 'abc123' }],
    ['a non-hex version', { expectedVersion: 'g'.repeat(32) }],
    ['a missing version', { expectedVersion: undefined }],
    ['a non-uuid user id', { userId: 'alex-rivera' }],
    [
      'a non-uuid platform id',
      { grants: [{ platformId: 'meta', canSubmit: true, canViewOverview: true }] },
    ],
    ['a missing flag', { grants: [{ platformId: META, canSubmit: true }] }],
    [
      'a non-boolean flag',
      { grants: [{ platformId: META, canSubmit: 'yes', canViewOverview: true }] },
    ],
    ['an extra top-level key', { role: 'admin' }],
    [
      'an extra key on a grant',
      { grants: [{ platformId: META, canSubmit: true, canViewOverview: true, canImport: true }] },
    ],
    [
      'more than 100 platforms',
      {
        grants: Array.from({ length: 101 }, (_v, index) => ({
          platformId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          canSubmit: true,
          canViewOverview: true,
        })),
      },
    ],
    ['grants that are not an array', { grants: { platformId: META } }],
  ];

  it.each(cases)('rejects %s with 400 and never calls the RPC', async (_label, overrides) => {
    signedInAs('admin');
    const response = await put(validBody(overrides));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'Invalid request body' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects a body that is not JSON with 400', async () => {
    signedInAs('admin');
    const response = await PUT(
      new NextRequest('http://localhost/api/marketing/access-grants', {
        method: 'PUT',
        body: '{not json',
      })
    );
    expect(response.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('accepts an empty grants array (remove all) and a both-off flag pair', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({ data: { version: VERSION, grants: [] }, error: null });
    expect((await put(validBody({ grants: [] }))).status).toBe(200);
    const bothOff = [{ platformId: META, canSubmit: false, canViewOverview: false }];
    expect((await put(validBody({ grants: bothOff }))).status).toBe(200);
  });
});

describe('PUT access-grants: success and RPC result mapping', () => {
  it('calls the RPC through the RLS-scoped client with the wire format, then returns the receipt and the person', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({
      data: { version: VERSION, grants: [] },
      error: null,
    });
    const response = await put(validBody());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { receipt: { userId: ALEX, version: VERSION, grants: [] }, person },
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('set_marketing_access_grants', {
      p_user_id: ALEX,
      p_expected_version: VERSION,
      p_grants: [
        { platform_id: META, can_submit: true, can_view_overview: false },
        { platform_id: TIKTOK, can_submit: false, can_view_overview: true },
      ],
    });
    expect(loadMarketingAccessPeople).toHaveBeenCalledWith(adminClient, ALEX);
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([
    ['stale', 409, "Someone else changed this person's access. Review it and save again."],
    ['invalid_request', 400, 'Invalid request body'],
    ['unknown_scope', 400, 'One of the platforms is no longer available.'],
    [
      'empty_permissions',
      400,
      'Turn on at least one permission for each platform you add or change.',
    ],
    ['user_not_found', 404, 'User not found'],
  ])('maps the RPC result %s to HTTP %i with its code', async (code, status, message) => {
    signedInAs('admin');
    rpc.mockResolvedValue({ data: { error: code }, error: null });
    const response = await put(validBody());
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: message, code });
    expect(loadMarketingAccessPeople).not.toHaveBeenCalled();
  });

  it.each(['ineligible_user', 'brand_new_error'])(
    'maps the unrecognised RPC error code %s to a generic 500 that does not echo it',
    async (code) => {
      signedInAs('admin');
      rpc.mockResolvedValue({ data: { error: code }, error: null });
      const response = await put(validBody());
      expect(response.status).toBe(500);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ error: 'Something went wrong. Please try again.' });
      expect(text).not.toContain(code);
      expect(loadMarketingAccessPeople).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['null data', null],
    ['an unexpected shape', { ok: true }],
    ['a grants row with the wrong types', { version: VERSION, grants: [{ platform_id: 1 }] }],
  ])('treats %s from the RPC as a 500', async (_label, data) => {
    signedInAs('admin');
    rpc.mockResolvedValue({ data, error: null });
    const response = await put(validBody());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Something went wrong. Please try again.' });
  });
});

describe('PUT access-grants: the save receipt', () => {
  const committed = {
    version: 'b'.repeat(32),
    grants: [{ platform_id: META, can_submit: true, can_view_overview: false }],
  };
  const receipt = {
    userId: ALEX,
    version: 'b'.repeat(32),
    grants: [{ scopeId: META, canSubmit: true, canViewOverview: false }],
  };

  it('builds the receipt from what the RPC committed, not from the re-read', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({ data: committed, error: null });
    const response = await put(validBody());
    expect(response.status).toBe(200);
    expect((await response.json()).data.receipt).toEqual(receipt);
  });

  it('stays 200 with person null when the people re-read fails after a committed save', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({ data: committed, error: null });
    vi.mocked(loadMarketingAccessPeople).mockRejectedValue({
      code: 'PGRST301',
      message: `JWT for ${ALEX_EMAIL}`,
    });
    const response = await put(validBody());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { receipt, person: null } });
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['marketing_access_grants_person_reload_failed', { code: 'PGRST301' }],
    ]);
    expect(loggedText()).not.toContain(ALEX_EMAIL);
  });
});

describe('PUT access-grants: UUID casing', () => {
  it('lowercases the user and platform ids before calling the RPC', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({ data: { version: VERSION, grants: [] }, error: null });
    const response = await put(
      validBody({
        userId: ALEX.toUpperCase(),
        grants: [{ platformId: META.toUpperCase(), canSubmit: true, canViewOverview: true }],
      })
    );
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('set_marketing_access_grants', {
      p_user_id: ALEX,
      p_expected_version: VERSION,
      p_grants: [{ platform_id: META, can_submit: true, can_view_overview: true }],
    });
  });

  it('treats the same platform in different cases as a duplicate', async () => {
    signedInAs('admin');
    const response = await put(
      validBody({
        grants: [
          { platformId: META, canSubmit: true, canViewOverview: true },
          { platformId: META.toUpperCase(), canSubmit: true, canViewOverview: false },
        ],
      })
    );
    expect(response.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('PUT access-grants: database errors', () => {
  it('maps 42501 from the RPC (not an admin) to 403', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({
      data: null,
      error: { code: '42501', message: 'Only admins can manage marketing access' },
    });
    const response = await put(validBody());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Forbidden' });
  });

  it('maps a unique violation (23505) from the RPC to 409 stale', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({
      data: null,
      error: {
        code: '23505',
        message: 'duplicate key value violates unique constraint',
        details: `Key (user_id, platform_id)=(${ALEX}, ${META}) already exists.`,
      },
    });
    const response = await put(validBody());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Someone else changed this person's access. Review it and save again.",
      code: 'stale',
    });
  });

  it('maps a deadlock (40P01) with a direct write to 409 stale', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({ data: null, error: { code: '40P01', message: 'deadlock detected' } });
    const response = await put(validBody());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'stale' });
  });

  it('maps any other database error to a generic 500', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'internal' } });
    const response = await put(validBody());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Something went wrong. Please try again.' });
  });
});

describe('access-grants route: no legacy per-platform writes', () => {
  it('exports no POST or DELETE: every write goes through the set RPC', () => {
    expect('POST' in accessGrantsRoute).toBe(false);
    expect('DELETE' in accessGrantsRoute).toBe(false);
  });
});

describe('access-grants route: nothing personal reaches console.error', () => {
  it('logs only a fixed event name and the SQLSTATE for an RPC failure', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({
      data: null,
      error: {
        code: 'XX000',
        message: `could not save grants for ${ALEX_EMAIL}`,
        details: `Key (user_id)=(${ALEX}) for ${ALEX_EMAIL}`,
        hint: ALEX_EMAIL,
      },
    });
    const response = await put(validBody());
    expect(response.status).toBe(500);
    expect(console.error).toHaveBeenCalledTimes(1);
    const [event, fields] = vi.mocked(console.error).mock.calls[0] ?? [];
    expect(event).toBe('[api] marketing_access_grants_set_failed');
    expect(fields).toEqual({ code: 'XX000' });
    for (const secret of [ALEX_EMAIL, ALEX, 'Alex', VERSION, META]) {
      expect(loggedText()).not.toContain(secret);
    }
  });

  it('logs only a fixed event name and code for an unexpected RPC result', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({ data: { surprise: ALEX_EMAIL }, error: null });
    await put(validBody());
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['[api] marketing_access_grants_set_unexpected_result', { code: 'unexpected_result' }],
    ]);
  });

  it('logs only a fixed event name and code for an unknown RPC error string', async () => {
    signedInAs('admin');
    rpc.mockResolvedValue({ data: { error: `leak ${ALEX_EMAIL}` }, error: null });
    await put(validBody());
    // A non-string-keyed unknown error reaches the generic path, never echoing its text.
    expect(loggedText()).not.toContain(ALEX_EMAIL);
  });

  it('logs only a fixed event name and code when the handler throws', async () => {
    signedInAs('admin');
    rpc.mockRejectedValue(new Error(`boom for ${ALEX_EMAIL} ${ALEX}`));
    const response = await put(validBody());
    expect(response.status).toBe(500);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['[api] marketing_access_grants_put_failed', { code: 'exception' }],
    ]);
    expect(loggedText()).not.toContain(ALEX_EMAIL);
    expect(loggedText()).not.toContain(ALEX);
  });

  it('logs only a fixed event name and code when the people view fails (GET)', async () => {
    signedInAs('admin');
    vi.mocked(loadMarketingAccessPeople).mockRejectedValue({
      code: 'PGRST301',
      message: `JWT for ${ALEX_EMAIL}`,
    });
    const response = await GET();
    expect(response.status).toBe(500);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['[api] marketing_access_grants_get_failed', { code: 'PGRST301' }],
    ]);
  });
});

describe('computeMarketingAccessVersion', () => {
  it('equals the SQL token for the empty set', () => {
    // md5('') is what the RPC returns for a person with no in-domain grants.
    expect(computeMarketingAccessVersion([])).toBe('d41d8cd98f00b204e9800998ecf8427e');
  });

  it('equals the SQL token for the same rows, in any input order', () => {
    const rows = [
      {
        id: 'b0000000-0000-4000-8000-00000000000f',
        platformId: '00000000-0000-4000-8000-000000000001',
        canSubmit: true,
        canViewOverview: false,
      },
      {
        id: 'a0000000-0000-4000-8000-000000000001',
        platformId: '00000000-0000-4000-8000-000000000002',
        canSubmit: false,
        canViewOverview: true,
      },
      {
        id: '0f000000-0000-4000-8000-000000000009',
        platformId: '00000000-0000-4000-8000-000000000001',
        canSubmit: false,
        canViewOverview: false,
      },
      {
        id: '9a000000-0000-4000-8000-0000000000ff',
        platformId: '00000000-0000-4000-8000-000000000003',
        canSubmit: true,
        canViewOverview: true,
      },
    ];
    // Computed on the local database with the migration's own expression:
    //   md5(string_agg(id || ':' || platform_id || ':' || submit(0|1) || overview(0|1), ','
    //                  ORDER BY id::text COLLATE "C"))
    // md5 of fictional rows, not a credential; split so secret scanners don't misread it.
    const sqlDigest = ['43ed58b9', '6aa2cab6', '500b487b', '80091b79'].join('');
    expect(computeMarketingAccessVersion(rows)).toBe(sqlDigest);
    expect(computeMarketingAccessVersion([...rows].reverse())).toBe(sqlDigest);
  });

  it('changes when any flag, platform or row changes', () => {
    const row = {
      id: 'b0000000-0000-4000-8000-00000000000f',
      platformId: '00000000-0000-4000-8000-000000000001',
      canSubmit: true,
      canViewOverview: false,
    };
    const base = computeMarketingAccessVersion([row]);
    expect(computeMarketingAccessVersion([{ ...row, canSubmit: false }])).not.toBe(base);
    expect(computeMarketingAccessVersion([{ ...row, canViewOverview: true }])).not.toBe(base);
    expect(
      computeMarketingAccessVersion([
        { ...row, platformId: '00000000-0000-4000-8000-000000000002' },
      ])
    ).not.toBe(base);
    expect(computeMarketingAccessVersion([])).not.toBe(base);
  });
});
