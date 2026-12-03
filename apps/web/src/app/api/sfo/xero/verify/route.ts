import { getSfoPricingLookupContext } from '@/lib/sfo-xero-pricing/access';
import {
  XeroOAuthError,
  getXeroOAuthConfig,
  verifyTenantAccess,
} from '@/lib/sfo-xero-pricing/xero-oauth';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

const bodySchema = z.object({ tenantId: z.string().uuid() });

function response(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

const ERROR_STATUS = {
  not_configured: 503,
  not_connected: 404,
  reconnect_required: 409,
  token_exchange_failed: 502,
  xero_unavailable: 502,
} as const;

/** Read-only scope check: organisation name and record counts, never customer records. */
export async function POST(request: NextRequest) {
  const context = await getSfoPricingLookupContext();
  if (!context.ok) return response({ error: context.error }, context.status);
  const config = getXeroOAuthConfig();
  if (!config) return response({ error: 'not_configured' }, 503);

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return response({ error: 'tenantId is required' }, 400);

  try {
    return response({
      verification: await verifyTenantAccess(context.admin, config, parsed.data.tenantId),
    });
  } catch (cause) {
    const code = cause instanceof XeroOAuthError ? cause.code : 'xero_unavailable';
    return response({ error: code }, ERROR_STATUS[code]);
  }
}
