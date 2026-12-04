import { logActivity } from '@/lib/audit';
import { getSfoPricingLookupContext } from '@/lib/sfo-xero-pricing/access';
import { XeroSyncError, syncXeroTenant } from '@/lib/sfo-xero-pricing/xero-import';
import { getXeroOAuthConfig } from '@/lib/sfo-xero-pricing/xero-oauth';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return (
      !Number.isNaN(date.getTime()) &&
      date.toISOString().startsWith(value) &&
      value >= '2000-01-01' &&
      date.getTime() <= Date.now()
    );
  });

const bodySchema = z.object({
  tenantId: z.string().uuid(),
  historyStart: isoDate.nullable().optional(),
});

function response(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

const ERROR_STATUS: Record<XeroSyncError['code'], number> = {
  not_connected: 404,
  not_imported: 409,
  sync_in_progress: 409,
  history_start_required: 400,
  reconnect_required: 409,
  rate_limited: 429,
  page_limit: 422,
  invalid_response: 502,
  xero_unavailable: 502,
  database_error: 500,
};

/** Imports contacts, items, and sales invoices for one connected organisation (server-confirmed). */
export async function POST(request: NextRequest) {
  const context = await getSfoPricingLookupContext();
  if (!context.ok) return response({ error: context.error }, context.status);
  const config = getXeroOAuthConfig();
  if (!config) return response({ error: 'not_configured' }, 503);

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return response({ error: 'invalid_request' }, 400);
  const { tenantId, historyStart = null } = parsed.data;

  try {
    const summary = await syncXeroTenant(context.admin, config, tenantId, historyStart);
    logActivity(context.admin, {
      userId: context.userId,
      action: 'sfo_xero_import',
      tableName: 'sfo_xero_sync_runs',
      recordId: summary.runId,
      metadata: {
        tenant_id: tenantId,
        history_start: historyStart,
        incremental: summary.incremental,
        contacts: summary.contacts,
        items: summary.items,
        invoices: summary.invoices,
        lines: summary.lines,
      },
    });
    return response({ summary });
  } catch (cause) {
    const code = cause instanceof XeroSyncError ? cause.code : 'xero_unavailable';
    return response({ error: code }, ERROR_STATUS[code]);
  }
}
