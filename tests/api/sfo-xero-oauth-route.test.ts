import { randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(),
  createSupabaseAdminClient: vi.fn(),
}));
vi.mock('@/lib/sfo-xero-pricing/access', () => ({ getSfoPricingLookupContext: vi.fn() }));
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));

import { GET as callback } from '../../apps/web/src/app/api/sfo/xero/callback/route';
import { GET as connect } from '../../apps/web/src/app/api/sfo/xero/connect/route';
import { getSfoPricingLookupContext } from '../../apps/web/src/lib/sfo-xero-pricing/access';
import {
  XERO_STATE_COOKIE,
  decryptToken,
  encryptToken,
  getTenantAccessToken,
  getXeroOAuthConfig,
  verifyTenantAccess,
} from '../../apps/web/src/lib/sfo-xero-pricing/xero-oauth';

const key = randomBytes(32);
const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('XERO_CLIENT_ID', 'client-id');
  vi.stubEnv('XERO_CLIENT_SECRET', 'client-secret');
  vi.stubEnv('XERO_REDIRECT_URI', 'http://localhost:3001/api/sfo/xero/callback');
  vi.stubEnv('XERO_TOKEN_ENCRYPTION_KEY', key.toString('base64'));
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(getSfoPricingLookupContext).mockResolvedValue({
    ok: true,
    admin: {},
    tenantId: 'fixture-sfo-pricing-trial',
    userId: 'user-1',
  } as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Xero token encryption', () => {
  it('round-trips and rejects tampered ciphertext', () => {
    const encrypted = encryptToken(key, 'refresh-secret');
    expect(encrypted).not.toContain('refresh-secret');
    expect(decryptToken(key, encrypted)).toBe('refresh-secret');
    const parts = encrypted.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => decryptToken(key, parts.join('.'))).toThrow();
    expect(() => decryptToken(randomBytes(32), encrypted)).toThrow();
  });
});

describe('Xero connect route', () => {
  it('denies non-super-admins before creating state', async () => {
    vi.mocked(getSfoPricingLookupContext).mockResolvedValue({
      ok: false,
      status: 403,
      error: 'Forbidden',
    });
    const response = await connect();
    expect(response.status).toBe(403);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('redirects to Xero with read-only scopes and an httpOnly user-bound state cookie', async () => {
    const response = await connect();
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin + location.pathname).toBe(
      'https://login.xero.com/identity/connect/authorize'
    );
    expect(location.searchParams.get('client_id')).toBe('client-id');
    expect(location.searchParams.get('redirect_uri')).toBe(
      'http://localhost:3001/api/sfo/xero/callback'
    );
    const scopes = location.searchParams.get('scope')?.split(' ') ?? [];
    expect(scopes).toEqual(
      expect.arrayContaining([
        'offline_access',
        'accounting.invoices.read',
        'accounting.contacts.read',
        'accounting.settings.read',
      ])
    );
    expect(scopes.every((scope) => scope === 'offline_access' || scope.endsWith('.read'))).toBe(
      true
    );
    const cookie = response.cookies.get(XERO_STATE_COOKIE);
    expect(cookie?.value).toBe(`${location.searchParams.get('state')}.user-1`);
    expect(cookie?.httpOnly).toBe(true);
  });
});

describe('Xero callback route', () => {
  const callbackRequest = (state: string, cookie: string) => {
    const request = new NextRequest(
      `http://localhost:3001/api/sfo/xero/callback?code=abc&state=${state}`
    );
    request.cookies.set(XERO_STATE_COOKIE, cookie);
    return request;
  };

  it('rejects a mismatched or other-user state without exchanging the code', async () => {
    for (const request of [
      callbackRequest('state-a', 'state-b.user-1'),
      callbackRequest('state-a', 'state-a.user-2'),
    ]) {
      const response = await callback(request);
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(
        'http://localhost:3001/sfo/pricing-lookup?xero=invalid-state'
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a denied consent without calling Xero', async () => {
    const response = await callback(
      new NextRequest('http://localhost:3001/api/sfo/xero/callback?error=access_denied&state=x')
    );
    expect(response.headers.get('location')).toBe(
      'http://localhost:3001/sfo/pricing-lookup?xero=denied'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Xero access check', () => {
  it('retries a rate-limited contacts check once and reports counts only', async () => {
    const config = getXeroOAuthConfig();
    if (!config) throw new Error('config expected');
    const grant = {
      id: 'grant-1',
      encrypted_access_token: encryptToken(key, 'live-access'),
      encrypted_refresh_token: encryptToken(key, 'live-refresh'),
      access_token_expires_at: new Date(Date.now() + 20 * 60_000).toISOString(),
      token_version: 1,
      reconnect_required_at: null,
    };
    const admin = {
      from(table: string) {
        const query: Record<string, unknown> = {
          select: () => query,
          eq: () => query,
          maybeSingle: async () =>
            table === 'sfo_xero_tenant_connections'
              ? { data: { grant_id: 'grant-1' }, error: null }
              : { data: grant, error: null },
        };
        return query;
      },
    };
    let contactCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/Organisation')) {
        return Response.json({
          Organisations: [{ Name: 'Demo Company (AU)', CountryCode: 'AU', BaseCurrency: 'AUD' }],
        });
      }
      if (url.includes('/Contacts')) {
        contactCalls += 1;
        return contactCalls === 1
          ? new Response('', { status: 429, headers: { 'Retry-After': '0' } })
          : Response.json({ pagination: { itemCount: 83 }, Contacts: [{ Name: 'x' }] });
      }
      if (url.includes('/Invoices')) return Response.json({ pagination: { itemCount: 49 } });
      return new Response(null, { status: 304 });
    });

    const result = await verifyTenantAccess(admin as never, config, 'tenant-1');
    expect(contactCalls).toBe(2);
    expect(result).toEqual({
      organisation: { name: 'Demo Company (AU)', countryCode: 'AU', baseCurrency: 'AUD' },
      contacts: { readable: true, total: 83, status: 200 },
      salesInvoices: { readable: true, total: 49, status: 200 },
      items: { readable: true, total: null, status: 304 },
    });
  });
});

describe('Xero token refresh', () => {
  it('rotates an expiring token with a version-guarded update', async () => {
    const config = getXeroOAuthConfig();
    if (!config) throw new Error('config expected');
    const grant = {
      id: 'grant-1',
      encrypted_access_token: encryptToken(key, 'old-access'),
      encrypted_refresh_token: encryptToken(key, 'old-refresh'),
      access_token_expires_at: new Date(Date.now() + 10_000).toISOString(),
      token_version: 3,
      reconnect_required_at: null,
    };
    const updates: Array<{ values: Record<string, unknown>; filters: Array<[string, unknown]> }> =
      [];
    const admin = {
      from(table: string) {
        const filters: Array<[string, unknown]> = [];
        let values: Record<string, unknown> | null = null;
        const query: Record<string, unknown> = {
          // After an update the chain ends with select('id'), which resolves the write.
          select: () =>
            values ? Promise.resolve({ data: [{ id: 'grant-1' }], error: null }) : query,
          update: (next: Record<string, unknown>) => {
            values = next;
            return query;
          },
          eq: (column: string, value: unknown) => {
            filters.push([column, value]);
            if (values && filters.length === 2) {
              updates.push({ values, filters: [...filters] });
            }
            return query;
          },
          maybeSingle: async () =>
            table === 'sfo_xero_tenant_connections'
              ? { data: { grant_id: 'grant-1' }, error: null }
              : { data: grant, error: null },
        };
        return query;
      },
    };
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 1800,
        }),
        {
          status: 200,
        }
      )
    );

    await expect(getTenantAccessToken(admin as never, config, 'tenant-1')).resolves.toBe(
      'new-access'
    );
    const body = fetchMock.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('old-refresh');
    expect(updates).toHaveLength(1);
    expect(updates[0]?.filters).toEqual([
      ['id', 'grant-1'],
      ['token_version', 3],
    ]);
    expect(updates[0]?.values.token_version).toBe(4);
    expect(decryptToken(key, updates[0]?.values.encrypted_refresh_token as string)).toBe(
      'new-refresh'
    );
  });
});
