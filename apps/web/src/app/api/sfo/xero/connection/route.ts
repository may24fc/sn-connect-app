import { logActivity } from '@/lib/audit';
import { getSfoPricingLookupContext } from '@/lib/sfo-xero-pricing/access';
import { XeroSyncError, setLookupSource } from '@/lib/sfo-xero-pricing/xero-import';
import {
  disconnectAll,
  getXeroOAuthConfig,
  listConnectionSummaries,
} from '@/lib/sfo-xero-pricing/xero-oauth';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

const lookupSourceSchema = z.object({ tenantId: z.string().uuid(), useInLookup: z.boolean() });

function response(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

/** Connection status without any token material. */
export async function GET() {
  const context = await getSfoPricingLookupContext();
  if (!context.ok) return response({ error: context.error }, context.status);
  try {
    return response({
      configured: getXeroOAuthConfig() !== null,
      connections: await listConnectionSummaries(context.admin),
    });
  } catch {
    return response({ error: 'Xero connection status is unavailable' }, 503);
  }
}

export async function DELETE() {
  const context = await getSfoPricingLookupContext();
  if (!context.ok) return response({ error: context.error }, context.status);
  const config = getXeroOAuthConfig();
  if (!config) return response({ error: 'Xero is not configured' }, 503);
  try {
    const removed = await disconnectAll(context.admin, config);
    for (const grantId of removed) {
      logActivity(context.admin, {
        userId: context.userId,
        action: 'sfo_xero_disconnect_delete',
        tableName: 'sfo_xero_oauth_grants',
        recordId: grantId,
      });
    }
    return response({ disconnected: removed.length });
  } catch {
    return response({ error: 'Could not disconnect Xero' }, 503);
  }
}

/** Switches the lookup between an imported Xero organisation and sample data. */
export async function PATCH(request: NextRequest) {
  const context = await getSfoPricingLookupContext();
  if (!context.ok) return response({ error: context.error }, context.status);
  const parsed = lookupSourceSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return response({ error: 'invalid_request' }, 400);
  try {
    await setLookupSource(context.admin, parsed.data.tenantId, parsed.data.useInLookup);
    logActivity(context.admin, {
      userId: context.userId,
      action: parsed.data.useInLookup
        ? 'sfo_xero_lookup_source_enable'
        : 'sfo_xero_lookup_source_disable',
      tableName: 'sfo_xero_sources',
      recordId: parsed.data.tenantId,
    });
    return response({ useInLookup: parsed.data.useInLookup });
  } catch (cause) {
    const code = cause instanceof XeroSyncError ? cause.code : 'database_error';
    return response({ error: code }, code === 'not_imported' ? 409 : 500);
  }
}
