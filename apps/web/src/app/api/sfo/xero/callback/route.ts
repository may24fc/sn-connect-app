import { logActivity } from '@/lib/audit';
import { getSfoPricingLookupContext } from '@/lib/sfo-xero-pricing/access';
import {
  XERO_STATE_COOKIE,
  exchangeAuthorizationCode,
  getXeroOAuthConfig,
  listTenantConnections,
  revokeRefreshToken,
  saveOAuthGrant,
  stateMatches,
} from '@/lib/sfo-xero-pricing/xero-oauth';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

const callbackSchema = z.object({
  code: z.string().min(1).max(4096),
  state: z.string().min(1).max(256),
});

type CallbackResult =
  | 'connected'
  | 'denied'
  | 'invalid-state'
  | 'no-organisation'
  | 'failed'
  | 'not-configured';

function finish(request: NextRequest, result: CallbackResult) {
  const response = NextResponse.redirect(
    new URL(`/sfo/pricing-lookup?xero=${result}`, request.url),
    {
      status: 303,
      headers: { 'Cache-Control': 'private, no-store' },
    }
  );
  response.cookies.set(XERO_STATE_COOKIE, '', { path: '/api/sfo/xero', maxAge: 0 });
  return response;
}

/** Xero redirects here after consent. Every step re-checks the super admin and the one-time state. */
export async function GET(request: NextRequest) {
  const context = await getSfoPricingLookupContext();
  if (!context.ok) {
    if (context.status === 401) return NextResponse.redirect(new URL('/login', request.url), 303);
    return NextResponse.json({ error: context.error }, { status: context.status });
  }
  const config = getXeroOAuthConfig();
  if (!config) return finish(request, 'not-configured');

  const params = request.nextUrl.searchParams;
  if (params.get('error')) return finish(request, 'denied');
  const parsed = callbackSchema.safeParse({ code: params.get('code'), state: params.get('state') });
  if (
    !parsed.success ||
    !stateMatches(request.cookies.get(XERO_STATE_COOKIE)?.value, parsed.data.state, context.userId)
  ) {
    return finish(request, 'invalid-state');
  }

  try {
    const tokens = await exchangeAuthorizationCode(config, parsed.data.code);
    const tenants = (await listTenantConnections(tokens.access_token)).filter(
      (tenant) => tenant.tenantType === 'ORGANISATION'
    );
    if (tenants.length === 0) {
      await revokeRefreshToken(config, tokens.refresh_token);
      return finish(request, 'no-organisation');
    }
    const grantId = await saveOAuthGrant(context.admin, config, tokens, tenants, context.userId);
    logActivity(context.admin, {
      userId: context.userId,
      action: 'sfo_xero_connect',
      tableName: 'sfo_xero_oauth_grants',
      recordId: grantId,
      metadata: {
        tenant_ids: tenants.map((tenant) => tenant.tenantId),
        scopes: tokens.scope ?? null,
      },
    });
    return finish(request, 'connected');
  } catch {
    return finish(request, 'failed');
  }
}
