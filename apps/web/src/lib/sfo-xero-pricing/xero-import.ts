import type { createSupabaseAdminClient } from '@/lib/supabase/server';
import { z } from 'zod';
import { type XeroOAuthConfig, XeroOAuthError, getTenantAccessToken } from './xero-oauth';

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

const API_BASE = 'https://api.xero.com/api.xro/2.0';
const REQUEST_TIMEOUT_MS = 30_000;
const CONTACT_PAGE_SIZE = 500;
const INVOICE_PAGE_SIZE = 200;
const MAX_INVOICE_PAGES = 200;
// Xero allows 60 calls per minute per organisation; this keeps a single run under it.
const MIN_CALL_SPACING_MS = 1_100;
const MODIFIED_SINCE_OVERLAP_MS = 10 * 60_000;

export type XeroSyncErrorCode =
  | 'not_connected'
  | 'not_imported'
  | 'sync_in_progress'
  | 'history_start_required'
  | 'reconnect_required'
  | 'rate_limited'
  | 'page_limit'
  | 'invalid_response'
  | 'xero_unavailable'
  | 'database_error';

export class XeroSyncError extends Error {
  constructor(readonly code: XeroSyncErrorCode) {
    super(code);
    this.name = 'XeroSyncError';
  }
}

export type XeroSyncSummary = {
  contacts: number;
  items: number;
  invoices: number;
  lines: number;
  pages: number;
  incremental: boolean;
};

/** Xero JSON dates look like "/Date(1700000000000+0000)/". */
export function parseXeroDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /\/Date\((-?\d+)(?:[+-]\d{4})?\)\//.exec(value);
  if (match?.[1]) return new Date(Number(match[1])).toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** Invoice dates are calendar dates in the organisation's time zone; keep the DateString's day. */
export function invoiceDay(dateString: string | null | undefined, date: string | null | undefined) {
  if (dateString && /^\d{4}-\d{2}-\d{2}/.test(dateString)) return dateString.slice(0, 10);
  return parseXeroDate(date)?.slice(0, 10) ?? null;
}

const decimal = z.number().finite().nullable().optional();

const contactSchema = z.object({
  ContactID: z.string().min(1),
  Name: z.string().nullable().optional(),
  ContactNumber: z.string().nullable().optional(),
  ContactStatus: z.string().nullable().optional(),
  UpdatedDateUTC: z.string().nullable().optional(),
});

const itemSchema = z.object({
  ItemID: z.string().min(1),
  Code: z.string().min(1),
  Name: z.string().nullable().optional(),
  Description: z.string().nullable().optional(),
  UpdatedDateUTC: z.string().nullable().optional(),
});

const lineSchema = z.object({
  LineItemID: z.string().nullable().optional(),
  ItemCode: z.string().nullable().optional(),
  Item: z.object({ ItemID: z.string().nullable().optional() }).nullable().optional(),
  Description: z.string().nullable().optional(),
  Quantity: decimal,
  UnitAmount: decimal,
  DiscountRate: decimal,
  DiscountAmount: decimal,
  LineAmount: decimal,
  TaxType: z.string().nullable().optional(),
  TaxAmount: decimal,
});

const invoiceSchema = z.object({
  InvoiceID: z.string().min(1),
  InvoiceNumber: z.string().nullable().optional(),
  Type: z.string().min(1),
  Status: z.string().min(1),
  Date: z.string().nullable().optional(),
  DateString: z.string().nullable().optional(),
  CurrencyCode: z.string().length(3),
  LineAmountTypes: z.string().nullable().optional(),
  UpdatedDateUTC: z.string().nullable().optional(),
  Contact: z.object({ ContactID: z.string().min(1), Name: z.string().nullable().optional() }),
  LineItems: z.array(lineSchema).optional(),
});

function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new XeroSyncError('invalid_response');
  return parsed.data;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type FetchContext = {
  admin: AdminClient;
  config: XeroOAuthConfig;
  tenantId: string;
  modifiedSince: string | null;
  lastCallAt: number;
};

async function xeroRead(context: FetchContext, path: string): Promise<unknown> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const wait = context.lastCallAt + MIN_CALL_SPACING_MS - Date.now();
    if (wait > 0) await sleep(wait);
    // Fetched per call so a long run refreshes the 30-minute access token when needed.
    const accessToken = await getTenantAccessToken(context.admin, context.config, context.tenantId);
    context.lastCallAt = Date.now();
    const response = await fetch(`${API_BASE}/${path}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Xero-tenant-id': context.tenantId,
        Accept: 'application/json',
        ...(context.modifiedSince ? { 'If-Modified-Since': context.modifiedSince } : {}),
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 304) return null;
    if (response.ok) return response.json();
    if (response.status === 401 || response.status === 403) {
      throw new XeroSyncError('reconnect_required');
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('Retry-After'));
      // A daily-limit 429 asks for a long wait; stop rather than hold the request open.
      if (!Number.isFinite(retryAfter) || retryAfter > 60) throw new XeroSyncError('rate_limited');
      await sleep(Math.max(retryAfter, 1) * 1000);
      continue;
    }
    if (response.status >= 500) {
      await sleep(2_000 * (attempt + 1));
      continue;
    }
    throw new XeroSyncError('xero_unavailable');
  }
  throw new XeroSyncError('xero_unavailable');
}

async function rpc<T>(admin: AdminClient, name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await admin.rpc(name, args);
  if (error) {
    const known = ['not_connected', 'sync_in_progress', 'history_start_required'] as const;
    const code = known.find((candidate) => error.message.includes(candidate));
    throw new XeroSyncError(code ?? 'database_error');
  }
  return data as T;
}

async function importContacts(context: FetchContext): Promise<{ count: number; pages: number }> {
  let count = 0;
  let pages = 0;
  for (let page = 1; ; page += 1) {
    const body = await xeroRead(
      context,
      `Contacts?page=${page}&pageSize=${CONTACT_PAGE_SIZE}&includeArchived=true`
    );
    const contacts = body
      ? parseOrThrow(z.object({ Contacts: z.array(contactSchema) }), body).Contacts
      : [];
    pages += 1;
    if (contacts.length) {
      count += await rpc<number>(context.admin, 'sfo_xero_upsert_contacts', {
        p_tenant_id: context.tenantId,
        p_contacts: contacts.map((contact) => ({
          contactId: contact.ContactID,
          name: contact.Name?.trim() || 'Unnamed contact',
          contactNumber: contact.ContactNumber ?? null,
          status: contact.ContactStatus ?? null,
          updatedAt: parseXeroDate(contact.UpdatedDateUTC),
        })),
      });
    }
    if (contacts.length < CONTACT_PAGE_SIZE) return { count, pages };
  }
}

async function importItems(context: FetchContext): Promise<number> {
  const body = await xeroRead(context, 'Items');
  const items = body ? parseOrThrow(z.object({ Items: z.array(itemSchema) }), body).Items : [];
  if (!items.length) return 0;
  return rpc<number>(context.admin, 'sfo_xero_upsert_items', {
    p_tenant_id: context.tenantId,
    p_items: items.map((item) => ({
      itemId: item.ItemID,
      code: item.Code,
      name: item.Name ?? null,
      description: item.Description ?? null,
      updatedAt: parseXeroDate(item.UpdatedDateUTC),
    })),
  });
}

export function invoiceFilter(historyStart: string): string {
  const [year, month, day] = historyStart.split('-').map(Number);
  return `Type=="ACCREC" AND Date>=DateTime(${year}, ${month}, ${day})`;
}

async function importInvoices(context: FetchContext, historyStart: string) {
  const where = encodeURIComponent(invoiceFilter(historyStart));
  let invoices = 0;
  let lines = 0;
  let pages = 0;
  for (let page = 1; page <= MAX_INVOICE_PAGES; page += 1) {
    // unitdp=4 keeps Xero's four-decimal unit prices instead of rounding to cents.
    const body = await xeroRead(
      context,
      `Invoices?page=${page}&pageSize=${INVOICE_PAGE_SIZE}&unitdp=4&where=${where}`
    );
    const rows = body
      ? parseOrThrow(z.object({ Invoices: z.array(invoiceSchema) }), body).Invoices
      : [];
    pages += 1;
    const payload = rows.flatMap((invoice) => {
      const issueDate = invoiceDay(invoice.DateString, invoice.Date);
      if (!issueDate || issueDate < historyStart) return [];
      return [
        {
          invoiceId: invoice.InvoiceID,
          contactId: invoice.Contact.ContactID,
          contactName: invoice.Contact.Name ?? null,
          invoiceNumber: invoice.InvoiceNumber ?? null,
          type: invoice.Type,
          status: invoice.Status,
          issueDate,
          currencyCode: invoice.CurrencyCode,
          lineAmountType: invoice.LineAmountTypes ?? null,
          updatedAt: parseXeroDate(invoice.UpdatedDateUTC),
          lines: (invoice.LineItems ?? []).map((line) => ({
            lineItemId: line.LineItemID ?? null,
            itemId: line.Item?.ItemID ?? null,
            itemCode: line.ItemCode ?? null,
            description: line.Description ?? null,
            quantity: line.Quantity ?? null,
            unitAmount: line.UnitAmount ?? null,
            discountRate: line.DiscountRate ?? null,
            discountAmount: line.DiscountAmount ?? null,
            lineAmount: line.LineAmount ?? null,
            taxType: line.TaxType ?? null,
            taxAmount: line.TaxAmount ?? null,
          })),
        },
      ];
    });
    if (payload.length) {
      lines += await rpc<number>(context.admin, 'sfo_xero_import_invoice_page', {
        p_tenant_id: context.tenantId,
        p_invoices: payload,
      });
      invoices += payload.length;
    }
    if (rows.length < INVOICE_PAGE_SIZE) return { invoices, lines, pages };
  }
  throw new XeroSyncError('page_limit');
}

const beginSchema = z.object({
  runId: z.string().uuid(),
  historyStart: z.string(),
  modifiedSince: z.string().nullable(),
});

/**
 * Imports contacts, items, and sales invoices with lines for one connected organisation.
 * The first run (or a changed history start) is a full read; later runs fetch only records
 * modified since the last successful run, with an overlap window.
 */
export async function syncXeroTenant(
  admin: AdminClient,
  config: XeroOAuthConfig,
  tenantId: string,
  historyStart: string | null
): Promise<XeroSyncSummary & { runId: string }> {
  const begun = parseOrThrow(
    beginSchema,
    await rpc<unknown>(admin, 'sfo_xero_begin_sync', {
      p_tenant_id: tenantId,
      p_history_start: historyStart,
    })
  );
  const modifiedSince = begun.modifiedSince
    ? new Date(new Date(begun.modifiedSince).getTime() - MODIFIED_SINCE_OVERLAP_MS).toUTCString()
    : null;
  const context: FetchContext = { admin, config, tenantId, modifiedSince, lastCallAt: 0 };
  let pages = 0;
  let records = 0;
  try {
    const contacts = await importContacts(context);
    pages += contacts.pages;
    records += contacts.count;
    const items = await importItems(context);
    pages += 1;
    records += items;
    const invoices = await importInvoices(context, begun.historyStart.slice(0, 10));
    pages += invoices.pages;
    records += invoices.invoices + invoices.lines;
    await rpc(admin, 'sfo_xero_finish_sync', {
      p_run_id: begun.runId,
      p_succeeded: true,
      p_error_code: null,
      p_pages: pages,
      p_records: records,
    });
    return {
      runId: begun.runId,
      contacts: contacts.count,
      items,
      invoices: invoices.invoices,
      lines: invoices.lines,
      pages,
      incremental: modifiedSince !== null,
    };
  } catch (cause) {
    const code =
      cause instanceof XeroSyncError
        ? cause.code
        : cause instanceof XeroOAuthError && cause.code === 'reconnect_required'
          ? 'reconnect_required'
          : 'xero_unavailable';
    await admin
      .rpc('sfo_xero_finish_sync', {
        p_run_id: begun.runId,
        p_succeeded: false,
        p_error_code: code,
        p_pages: pages,
        p_records: records,
      })
      .then(() => undefined);
    throw new XeroSyncError(code);
  }
}

export async function setLookupSource(
  admin: AdminClient,
  tenantId: string,
  enabled: boolean
): Promise<void> {
  const { error } = await admin.rpc('sfo_xero_set_lookup_source', {
    p_tenant_id: tenantId,
    p_enabled: enabled,
  });
  if (error) {
    throw new XeroSyncError(
      error.message.includes('not_imported') ? 'not_imported' : 'database_error'
    );
  }
}
