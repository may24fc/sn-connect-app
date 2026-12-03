import { getSfoPricingLookupContext } from '@/lib/sfo-xero-pricing/access';
import {
  XERO_STATE_COOKIE,
  XERO_STATE_MAX_AGE_SECONDS,
  buildAuthorizeUrl,
  createStateCookieValue,
  getXeroOAuthConfig,
} from '@/lib/sfo-xero-pricing/xero-oauth';
import { NextResponse } from 'next/server';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/** Starts the Xero consent flow for an active super admin. */
export async function GET() {
  const context = await getSfoPricingLookupContext();
  if (!context.ok)
    return NextResponse.json(
      { error: context.error },
      { status: context.status, headers: NO_STORE }
    );
  const config = getXeroOAuthConfig();
  if (!config)
    return NextResponse.json(
      { error: 'Xero is not configured' },
      { status: 503, headers: NO_STORE }
    );

  const { state, cookie } = createStateCookieValue(context.userId);
  const response = NextResponse.redirect(buildAuthorizeUrl(config, state), {
    status: 303,
    headers: NO_STORE,
  });
  response.cookies.set(XERO_STATE_COOKIE, cookie, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/sfo/xero',
    maxAge: XERO_STATE_MAX_AGE_SECONDS,
  });
  return response;
}
