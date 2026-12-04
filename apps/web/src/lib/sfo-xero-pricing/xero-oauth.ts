import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import type { createSupabaseAdminClient } from '@/lib/supabase/server';
import { z } from 'zod';

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

export const XERO_SCOPES = [
  'offline_access',
  'accounting.invoices.read',
  'accounting.contacts.read',
  'accounting.settings.read',
] as const;
export const XERO_STATE_COOKIE = 'sfo_xero_oauth_state';
export const XERO_STATE_MAX_AGE_SECONDS = 600;

const AUTHORIZE_URL = 'https://login.xero.com/identity/connect/authorize';
const TOKEN_URL = 'https://identity.xero.com/connect/token';
const REVOKE_URL = 'https://identity.xero.com/connect/revocation';
const API_BASE = 'https://api.xero.com';
const REFRESH_MARGIN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const TOKEN_AAD = Buffer.from('sfo-xero-oauth-token:v1');

export type XeroErrorCode =
  | 'not_configured'
  | 'not_connected'
  | 'token_exchange_failed'
  | 'reconnect_required'
  | 'xero_unavailable';

export class XeroOAuthError extends Error {
  constructor(readonly code: XeroErrorCode) {
    super(code);
    this.name = 'XeroOAuthError';
  }
}

export type XeroOAuthConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  encryptionKey: Buffer;
};

export function getXeroOAuthConfig(): XeroOAuthConfig | null {
  const clientId = process.env.XERO_CLIENT_ID?.trim();
  const clientSecret = process.env.XERO_CLIENT_SECRET?.trim();
  const redirectUri = process.env.XERO_REDIRECT_URI?.trim();
  const rawKey = process.env.XERO_TOKEN_ENCRYPTION_KEY?.trim();
  if (!clientId || !clientSecret || !redirectUri || !rawKey) return null;
  const encryptionKey = Buffer.from(rawKey, 'base64');
  if (encryptionKey.length !== 32) return null;
  try {
    new URL(redirectUri);
  } catch {
    return null;
  }
  return { clientId, clientSecret, redirectUri, encryptionKey };
}

export function encryptToken(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(TOKEN_AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return ['v1', iv, cipher.getAuthTag(), ciphertext]
    .map((part) => (typeof part === 'string' ? part : part.toString('base64url')))
    .join('.');
}

export function decryptToken(key: Buffer, encrypted: string): string {
  const [version, iv, tag, ciphertext] = encrypted.split('.');
  if (version !== 'v1' || !iv || !tag || !ciphertext)
    throw new XeroOAuthError('reconnect_required');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAAD(TOKEN_AAD);
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/** The cookie binds the one-time state to the super admin who started the flow. */
export function createStateCookieValue(userId: string): { state: string; cookie: string } {
  const state = randomBytes(32).toString('base64url');
  return { state, cookie: `${state}.${userId}` };
}

export function stateMatches(
  cookieValue: string | undefined,
  state: string,
  userId: string
): boolean {
  if (!cookieValue) return false;
  const expected = Buffer.from(`${state}.${userId}`);
  const actual = Buffer.from(cookieValue);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function buildAuthorizeUrl(config: XeroOAuthConfig, state: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: XERO_SCOPES.join(' '),
    state,
  }).toString();
  return url.toString();
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  scope: z.string().optional(),
});
type XeroTokens = z.infer<typeof tokenResponseSchema>;

const connectionsSchema = z.array(
  z.object({
    id: z.string().min(1),
    tenantId: z.string().min(1),
    tenantType: z.string().min(1),
    tenantName: z.string().nullable().optional(),
  })
);
export type XeroTenantConnection = z.infer<typeof connectionsSchema>[number];

function basicAuth(config: XeroOAuthConfig) {
  return `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`;
}

async function postTokenEndpoint(config: XeroOAuthConfig, body: Record<string, string>) {
  return fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: basicAuth(config),
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams(body),
    cache: 'no-store',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

export async function exchangeAuthorizationCode(
  config: XeroOAuthConfig,
  code: string
): Promise<XeroTokens> {
  const response = await postTokenEndpoint(config, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.redirectUri,
  });
  const parsed = tokenResponseSchema.safeParse(response.ok ? await response.json() : null);
  if (!parsed.success) throw new XeroOAuthError('token_exchange_failed');
  return parsed.data;
}

async function refreshTokens(config: XeroOAuthConfig, refreshToken: string): Promise<XeroTokens> {
  const response = await postTokenEndpoint(config, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  if (response.status === 400 || response.status === 401) {
    const body: unknown = await response.json().catch(() => null);
    const error = typeof body === 'object' && body !== null && 'error' in body ? body.error : null;
    if (error === 'invalid_grant' || error === 'unauthorized_client') {
      throw new XeroOAuthError('reconnect_required');
    }
  }
  const parsed = tokenResponseSchema.safeParse(response.ok ? await response.json() : null);
  if (!parsed.success) throw new XeroOAuthError('xero_unavailable');
  return parsed.data;
}

export async function listTenantConnections(accessToken: string): Promise<XeroTenantConnection[]> {
  const response = await fetch(`${API_BASE}/connections`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    cache: 'no-store',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const parsed = connectionsSchema.safeParse(response.ok ? await response.json() : null);
  if (!parsed.success) throw new XeroOAuthError('xero_unavailable');
  return parsed.data;
}

/** Best effort: a failed revocation must not keep a local grant alive. */
export async function revokeRefreshToken(
  config: XeroOAuthConfig,
  refreshToken: string
): Promise<boolean> {
  try {
    const response = await fetch(REVOKE_URL, {
      method: 'POST',
      headers: {
        Authorization: basicAuth(config),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token: refreshToken }),
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function saveOAuthGrant(
  admin: AdminClient,
  config: XeroOAuthConfig,
  tokens: XeroTokens,
  tenants: XeroTenantConnection[],
  userId: string
): Promise<string> {
  const { data, error } = await admin.rpc('sfo_xero_save_oauth_grant', {
    p_encrypted_access_token: encryptToken(config.encryptionKey, tokens.access_token),
    p_encrypted_refresh_token: encryptToken(config.encryptionKey, tokens.refresh_token),
    p_access_token_expires_at: new Date(Date.now() + tokens.expires_in * 1000).toISOString(),
    p_scopes: tokens.scope ?? XERO_SCOPES.join(' '),
    p_connected_by: userId,
    p_tenants: tenants.map((tenant) => ({
      tenantId: tenant.tenantId,
      tenantName: tenant.tenantName ?? null,
      tenantType: tenant.tenantType,
      connectionId: tenant.id,
    })),
  });
  if (error || typeof data !== 'string') throw new XeroOAuthError('xero_unavailable');
  return data;
}

type GrantRow = {
  id: string;
  encrypted_access_token: string;
  encrypted_refresh_token: string;
  access_token_expires_at: string;
  token_version: number;
  reconnect_required_at: string | null;
};

async function readGrantForTenant(admin: AdminClient, tenantId: string): Promise<GrantRow> {
  const { data: link, error: linkError } = await admin
    .from('sfo_xero_tenant_connections')
    .select('grant_id')
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (linkError) throw new XeroOAuthError('xero_unavailable');
  if (!link) throw new XeroOAuthError('not_connected');
  const { data: grant, error } = await admin
    .from('sfo_xero_oauth_grants')
    .select(
      'id, encrypted_access_token, encrypted_refresh_token, access_token_expires_at, token_version, reconnect_required_at'
    )
    .eq('id', link.grant_id)
    .maybeSingle();
  if (error) throw new XeroOAuthError('xero_unavailable');
  if (!grant) throw new XeroOAuthError('not_connected');
  return grant as GrantRow;
}

/**
 * Returns a usable access token, rotating the refresh token when needed.
 * Writes are conditional on token_version so a concurrent refresh cannot be overwritten.
 */
export async function getTenantAccessToken(
  admin: AdminClient,
  config: XeroOAuthConfig,
  tenantId: string
): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const grant = await readGrantForTenant(admin, tenantId);
    if (grant.reconnect_required_at) throw new XeroOAuthError('reconnect_required');
    if (new Date(grant.access_token_expires_at).getTime() - Date.now() > REFRESH_MARGIN_MS) {
      return decryptToken(config.encryptionKey, grant.encrypted_access_token);
    }

    let tokens: XeroTokens;
    try {
      tokens = await refreshTokens(
        config,
        decryptToken(config.encryptionKey, grant.encrypted_refresh_token)
      );
    } catch (cause) {
      if (cause instanceof XeroOAuthError && cause.code === 'reconnect_required') {
        const { data: marked } = await admin
          .from('sfo_xero_oauth_grants')
          .update({ reconnect_required_at: new Date().toISOString() })
          .eq('id', grant.id)
          .eq('token_version', grant.token_version)
          .select('id');
        if (marked?.length) throw cause;
        continue;
      }
      throw cause;
    }

    const { data: updated, error } = await admin
      .from('sfo_xero_oauth_grants')
      .update({
        encrypted_access_token: encryptToken(config.encryptionKey, tokens.access_token),
        encrypted_refresh_token: encryptToken(config.encryptionKey, tokens.refresh_token),
        access_token_expires_at: new Date(Date.now() + tokens.expires_in * 1000).toISOString(),
        token_version: grant.token_version + 1,
        refreshed_at: new Date().toISOString(),
      })
      .eq('id', grant.id)
      .eq('token_version', grant.token_version)
      .select('id');
    if (error) throw new XeroOAuthError('xero_unavailable');
    if (updated?.length) return tokens.access_token;
  }
  throw new XeroOAuthError('xero_unavailable');
}

export type XeroConnectionSummary = {
  tenantId: string;
  tenantName: string;
  tenantType: string;
  connectedAt: string;
  refreshedAt: string | null;
  reconnectRequired: boolean;
  historyStart: string | null;
  lastSuccessfulSyncAt: string | null;
  lastAttemptedSyncAt: string | null;
  lastErrorCode: string | null;
  usedByLookup: boolean;
};

export async function listConnectionSummaries(
  admin: AdminClient
): Promise<XeroConnectionSummary[]> {
  const { data, error } = await admin
    .from('sfo_xero_tenant_connections')
    .select(
      'tenant_id, tenant_type, connected_at, sfo_xero_sources(display_name, enabled, coverage_start, last_successful_sync_at, last_attempted_sync_at, last_error_code), sfo_xero_oauth_grants(refreshed_at, reconnect_required_at)'
    )
    .order('connected_at', { ascending: false });
  if (error) throw new XeroOAuthError('xero_unavailable');
  type Row = {
    tenant_id: string;
    tenant_type: string;
    connected_at: string;
    sfo_xero_sources: {
      display_name: string;
      enabled: boolean;
      coverage_start: string | null;
      last_successful_sync_at: string | null;
      last_attempted_sync_at: string | null;
      last_error_code: string | null;
    } | null;
    sfo_xero_oauth_grants: {
      refreshed_at: string | null;
      reconnect_required_at: string | null;
    } | null;
  };
  return ((data ?? []) as unknown as Row[]).map((row) => ({
    tenantId: row.tenant_id,
    tenantName: row.sfo_xero_sources?.display_name ?? 'Xero organisation',
    tenantType: row.tenant_type,
    connectedAt: row.connected_at,
    refreshedAt: row.sfo_xero_oauth_grants?.refreshed_at ?? null,
    reconnectRequired: Boolean(row.sfo_xero_oauth_grants?.reconnect_required_at),
    historyStart: row.sfo_xero_sources?.coverage_start ?? null,
    lastSuccessfulSyncAt: row.sfo_xero_sources?.last_successful_sync_at ?? null,
    lastAttemptedSyncAt: row.sfo_xero_sources?.last_attempted_sync_at ?? null,
    lastErrorCode: row.sfo_xero_sources?.last_error_code ?? null,
    usedByLookup: Boolean(
      row.sfo_xero_sources?.enabled && row.sfo_xero_sources.last_successful_sync_at
    ),
  }));
}

/**
 * Revokes and deletes every local grant, then deletes all imported Xero data
 * (retention: imported records are not kept after the connection is removed).
 */
export async function disconnectAll(
  admin: AdminClient,
  config: XeroOAuthConfig
): Promise<string[]> {
  const { data: grants, error } = await admin
    .from('sfo_xero_oauth_grants')
    .select('id, encrypted_refresh_token');
  if (error) throw new XeroOAuthError('xero_unavailable');
  for (const grant of (grants ?? []) as { encrypted_refresh_token: string }[]) {
    try {
      await revokeRefreshToken(
        config,
        decryptToken(config.encryptionKey, grant.encrypted_refresh_token)
      );
    } catch {
      // An undecryptable token cannot be revoked remotely; the local row is still removed.
    }
  }
  const ids = ((grants ?? []) as { id: string }[]).map((grant) => grant.id);
  if (ids.length) {
    const { error: deleteError } = await admin.from('sfo_xero_oauth_grants').delete().in('id', ids);
    if (deleteError) throw new XeroOAuthError('xero_unavailable');
  }
  const { error: sourceError } = await admin
    .from('sfo_xero_sources')
    .delete()
    .eq('source_kind', 'xero');
  if (sourceError) throw new XeroOAuthError('xero_unavailable');
  return ids;
}

type CheckResult = { readable: boolean; total: number | null; status: number };

async function xeroGet(
  accessToken: string,
  tenantId: string,
  path: string,
  headers: Record<string, string> = {}
) {
  return fetch(`${API_BASE}/api.xro/2.0/${path}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Xero-tenant-id': tenantId,
      Accept: 'application/json',
      ...headers,
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

/** Retries once on a rate limit or Xero outage, honouring a short Retry-After. */
async function xeroGetWithRetry(
  accessToken: string,
  tenantId: string,
  path: string,
  headers: Record<string, string> = {}
) {
  const response = await xeroGet(accessToken, tenantId, path, headers);
  if (response.status !== 429 && response.status < 500) return response;
  const retryAfterSeconds = Number(response.headers.get('Retry-After'));
  const waitMs =
    Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.min(retryAfterSeconds, 5) * 1000
      : 1000;
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return xeroGet(accessToken, tenantId, path, headers);
}

async function countCheck(
  accessToken: string,
  tenantId: string,
  path: string
): Promise<CheckResult> {
  const response = await xeroGetWithRetry(accessToken, tenantId, path);
  if (!response.ok) return { readable: false, total: null, status: response.status };
  const body: unknown = await response.json().catch(() => null);
  const total = z
    .object({ pagination: z.object({ itemCount: z.number().int().nonnegative() }) })
    .safeParse(body);
  return {
    readable: true,
    total: total.success ? total.data.pagination.itemCount : null,
    status: response.status,
  };
}

export type XeroVerification = {
  organisation: { name: string; countryCode: string | null; baseCurrency: string | null };
  contacts: CheckResult;
  salesInvoices: CheckResult;
  items: CheckResult;
};

/**
 * Read-only scope check. Returns the organisation name and record counts only;
 * no contact, invoice, or item records leave this function.
 */
export async function verifyTenantAccess(
  admin: AdminClient,
  config: XeroOAuthConfig,
  tenantId: string
): Promise<XeroVerification> {
  const accessToken = await getTenantAccessToken(admin, config, tenantId);
  const orgResponse = await xeroGet(accessToken, tenantId, 'Organisation');
  if (orgResponse.status === 401) throw new XeroOAuthError('reconnect_required');
  const org = z
    .object({
      Organisations: z
        .array(
          z.object({
            Name: z.string(),
            CountryCode: z.string().nullable().optional(),
            BaseCurrency: z.string().nullable().optional(),
          })
        )
        .min(1),
    })
    .safeParse(orgResponse.ok ? await orgResponse.json() : null);
  if (!org.success) throw new XeroOAuthError('xero_unavailable');

  // Sequential calls stay well under Xero's per-tenant concurrency limit.
  const contacts = await countCheck(accessToken, tenantId, 'Contacts?page=1&pageSize=1');
  const salesInvoices = await countCheck(
    accessToken,
    tenantId,
    `Invoices?page=1&pageSize=1&where=${encodeURIComponent('Type=="ACCREC"')}`
  );
  // A future If-Modified-Since proves the scope without downloading the item catalogue.
  const itemsResponse = await xeroGetWithRetry(accessToken, tenantId, 'Items', {
    'If-Modified-Since': new Date().toUTCString(),
  });
  const first = org.data.Organisations[0];
  if (!first) throw new XeroOAuthError('xero_unavailable');
  return {
    organisation: {
      name: first.Name,
      countryCode: first.CountryCode ?? null,
      baseCurrency: first.BaseCurrency ?? null,
    },
    contacts,
    salesInvoices,
    items: {
      readable: itemsResponse.ok || itemsResponse.status === 304,
      total: null,
      status: itemsResponse.status,
    },
  };
}
