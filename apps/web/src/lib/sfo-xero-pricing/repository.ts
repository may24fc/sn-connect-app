import type { SfoPricingContext } from './access';
import { mapFixtureSourceStatus, type FixturePriceEvidence } from './fixture-source';

type AllowedContext = Extract<SfoPricingContext, { ok: true }>;
const MAX_SOURCE_ROWS = 1000;

export interface XeroSourceStatus {
  sourceKind: 'xero';
  label: 'Xero';
  displayName: string;
  loadedAt: string | null;
  coverageStart: string | null;
  coverageEnd: string | null;
  syncState: 'synced' | 'sync-failed';
}

function checked<T>(result: { data: T | null; error: { message: string } | null }): T {
  if (result.error) throw new Error('SFO pricing source read failed');
  return result.data as T;
}

export async function getPricingSourceStatus(context: AllowedContext) {
  if (context.sourceKind === 'xero') {
    type XeroSourceRow = {
      display_name: string;
      coverage_start: string | null;
      coverage_end: string | null;
      last_successful_sync_at: string | null;
      last_attempted_sync_at: string | null;
      last_error_code: string | null;
    } | null;
    const row: XeroSourceRow = checked(await context.admin
      .from('sfo_xero_sources')
      .select('display_name, coverage_start, coverage_end, last_successful_sync_at, last_attempted_sync_at, last_error_code')
      .eq('tenant_id', context.tenantId)
      .eq('source_kind', 'xero')
      .maybeSingle());
    const failedSinceSuccess = Boolean(
      row?.last_error_code &&
        row.last_attempted_sync_at &&
        (!row.last_successful_sync_at ||
          Date.parse(row.last_attempted_sync_at) > Date.parse(row.last_successful_sync_at))
    );
    const status: XeroSourceStatus = {
      sourceKind: 'xero',
      label: 'Xero',
      displayName: row?.display_name ?? 'Xero organisation',
      loadedAt: row?.last_successful_sync_at ?? null,
      coverageStart: row?.coverage_start ?? null,
      coverageEnd: row?.coverage_end ?? null,
      syncState: failedSinceSuccess ? 'sync-failed' : 'synced',
    };
    return status;
  }
  const row = checked(await context.admin
    .from('sfo_xero_sources')
    .select('source_kind, fixture_loaded_at, coverage_start, coverage_end, last_error_code')
    .eq('tenant_id', context.tenantId)
    .eq('source_kind', 'fixture')
    .maybeSingle());
  return mapFixtureSourceStatus(row as Parameters<typeof mapFixtureSourceStatus>[0]);
}

export async function searchPricingContacts(context: AllowedContext, term: string) {
  if (!term) return [];
  const pattern = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
  const rows = checked(await context.admin
    .from('sfo_xero_contacts')
    .select('contact_id, name')
    .eq('tenant_id', context.tenantId)
    .ilike('name', pattern)
    .order('name')
    .limit(20));
  return rows.map((row) => ({ id: row.contact_id, name: row.name }));
}

export async function searchPricingItems(context: AllowedContext, term: string) {
  if (!term) return [];
  const pattern = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
  const [codesResult, namesResult] = await Promise.all([
    context.admin.from('sfo_xero_items').select('item_id, code, name')
      .eq('tenant_id', context.tenantId).ilike('code', pattern).limit(20),
    context.admin.from('sfo_xero_items').select('item_id, code, name')
      .eq('tenant_id', context.tenantId).ilike('name', pattern).limit(20),
  ]);
  const rows = [...checked(codesResult), ...checked(namesResult)];
  const distinct = [...new Map(rows.map((row) => [row.item_id, row])).values()];
  return distinct.sort((a, b) => a.code.localeCompare(b.code)).slice(0, 20)
    .map((row) => ({ id: row.item_id, code: row.code, name: row.name }));
}

async function invoicesForContact(context: AllowedContext, contactId: string) {
  const rows = checked(await context.admin
    .from('sfo_xero_invoices')
    .select('invoice_id, contact_id, invoice_type, status, issue_date, currency_code, line_amount_type')
    .eq('tenant_id', context.tenantId)
    .eq('contact_id', contactId)
    .order('issue_date', { ascending: false })
    .limit(MAX_SOURCE_ROWS));
  return rows;
}

export async function listPricingContactItems(context: AllowedContext, contactId: string) {
  const invoices = (await invoicesForContact(context, contactId))
    .filter((row) => isComparable(row));
  if (!invoices.length) return [];
  const lines = checked(await context.admin
    .from('sfo_xero_invoice_lines')
    .select('item_code')
    .eq('tenant_id', context.tenantId)
    .in('invoice_id', invoices.map((row) => row.invoice_id))
    .limit(MAX_SOURCE_ROWS));
  const codes = [...new Set(lines.map((row) => row.item_code).filter((code): code is string => Boolean(code)))];
  if (!codes.length) return [];
  const items = checked(await context.admin
    .from('sfo_xero_items')
    .select('item_id, code, name')
    .eq('tenant_id', context.tenantId)
    .in('code', codes)
    .order('code'));
  return items.map((row) => ({ id: row.item_id, code: row.code, name: row.name }));
}

function isComparable(invoice: { invoice_type: string; status: string }) {
  return invoice.invoice_type === 'ACCREC' && (invoice.status === 'AUTHORISED' || invoice.status === 'PAID');
}

function asDecimal(value: number | string | null): string | null {
  return value === null ? null : String(value);
}

export async function getPricingHistory(context: AllowedContext, contactId: string, itemCode: string, offset: number, limit: number) {
  const [source, contactResult, itemResult, invoices] = await Promise.all([
    getPricingSourceStatus(context),
    context.admin.from('sfo_xero_contacts').select('contact_id, name').eq('tenant_id', context.tenantId).eq('contact_id', contactId).maybeSingle(),
    context.admin.from('sfo_xero_items').select('item_id, code, name').eq('tenant_id', context.tenantId).eq('code', itemCode).maybeSingle(),
    invoicesForContact(context, contactId),
  ]);
  const contact = checked(contactResult);
  const item = checked(itemResult);
  const invoiceIds = invoices.map((invoice) => invoice.invoice_id);
  const selectedContact = contact ? { id: contact.contact_id, name: contact.name } : null;
  const selectedItem = item ? { id: item.item_id, code: item.code, name: item.name } : null;
  if (!invoiceIds.length) return { source, contact: selectedContact, item: selectedItem, latestHistoricalPrice: null, headlineLines: [], history: [], hasMore: false, historyIncomplete: false };

  const [linesResult, creditsResult] = await Promise.all([
    context.admin.from('sfo_xero_invoice_lines')
      .select('invoice_id, line_item_id, item_code, description, quantity, unit_amount, discount_rate, line_amount, tax_type, tax_amount')
      .eq('tenant_id', context.tenantId).eq('item_code', itemCode).in('invoice_id', invoiceIds).limit(MAX_SOURCE_ROWS),
    context.admin.from('sfo_xero_credit_effects')
      .select('invoice_id').eq('tenant_id', context.tenantId).in('invoice_id', invoiceIds).limit(MAX_SOURCE_ROWS),
  ]);
  const lines = checked(linesResult);
  const credited = new Set(checked(creditsResult).map((row) => row.invoice_id));
  const invoiceById = new Map(invoices.map((invoice) => [invoice.invoice_id, invoice]));
  const history: FixturePriceEvidence[] = lines.flatMap((line): FixturePriceEvidence[] => {
    const invoice = invoiceById.get(line.invoice_id);
    if (!invoice) return [];
    return [{
      invoiceId: invoice.invoice_id,
      invoiceStatus: invoice.status as FixturePriceEvidence['invoiceStatus'],
      issueDate: invoice.issue_date,
      currencyCode: invoice.currency_code,
      lineAmountType: invoice.line_amount_type as FixturePriceEvidence['lineAmountType'],
      lineId: line.line_item_id,
      itemCode: line.item_code ?? '',
      description: line.description ?? '',
      quantity: asDecimal(line.quantity) ?? '',
      unitAmount: asDecimal(line.unit_amount) ?? '',
      discountRate: asDecimal(line.discount_rate),
      lineAmount: asDecimal(line.line_amount) ?? '',
      taxType: line.tax_type ?? '',
      taxAmount: asDecimal(line.tax_amount) ?? '',
      creditEffect: credited.has(invoice.invoice_id) ? 'known' : 'unknown',
      eligibleForHeadline: isComparable(invoice),
    }];
  }).sort((a, b) => b.issueDate.localeCompare(a.issueDate) || b.invoiceId.localeCompare(a.invoiceId) || b.lineId.localeCompare(a.lineId));
  const latestHistoricalPrice = history.find((line) => line.eligibleForHeadline) ?? null;
  const headlineLines = latestHistoricalPrice
    ? history.filter((line) => line.eligibleForHeadline && line.invoiceId === latestHistoricalPrice.invoiceId)
    : [];
  return {
    source, contact: selectedContact, item: selectedItem, latestHistoricalPrice, headlineLines,
    history: history.slice(offset, offset + limit),
    hasMore: history.length > offset + limit,
    historyIncomplete: invoices.length === MAX_SOURCE_ROWS || lines.length === MAX_SOURCE_ROWS,
  };
}

export async function listPricingItemCustomers(context: AllowedContext, itemCode: string, offset: number, limit: number) {
  const lines = checked(await context.admin.from('sfo_xero_invoice_lines')
    .select('invoice_id, line_item_id, unit_amount')
    .eq('tenant_id', context.tenantId).eq('item_code', itemCode)
    .order('line_item_id', { ascending: false }).limit(MAX_SOURCE_ROWS));
  if (!lines.length) return { customers: [], hasMore: false, incomplete: false };
  const invoiceIds = [...new Set(lines.map((line) => line.invoice_id))];
  const invoices = checked(await context.admin.from('sfo_xero_invoices')
    .select('invoice_id, contact_id, invoice_type, status, issue_date, currency_code')
    .eq('tenant_id', context.tenantId).in('invoice_id', invoiceIds).limit(MAX_SOURCE_ROWS));
  const comparable = invoices.filter(isComparable);
  if (!comparable.length) return { customers: [], hasMore: false, incomplete: false };
  const contacts = checked(await context.admin.from('sfo_xero_contacts')
    .select('contact_id, name').eq('tenant_id', context.tenantId)
    .in('contact_id', [...new Set(comparable.map((invoice) => invoice.contact_id))]));
  const nameById = new Map(contacts.map((contact) => [contact.contact_id, contact.name]));
  const invoiceById = new Map(comparable.map((invoice) => [invoice.invoice_id, invoice]));
  const latestByContact = new Map<string, { contactId: string; contactName: string; invoiceId: string; issueDate: string; currencyCode: string; unitAmount: string }>();
  for (const line of lines) {
    const invoice = invoiceById.get(line.invoice_id);
    if (!invoice) continue;
    const previous = latestByContact.get(invoice.contact_id);
    if (!previous || invoice.issue_date > previous.issueDate || (invoice.issue_date === previous.issueDate && invoice.invoice_id > previous.invoiceId)) {
      latestByContact.set(invoice.contact_id, {
        contactId: invoice.contact_id,
        contactName: nameById.get(invoice.contact_id) ?? '',
        invoiceId: invoice.invoice_id,
        issueDate: invoice.issue_date,
        currencyCode: invoice.currency_code,
        unitAmount: asDecimal(line.unit_amount) ?? '',
      });
    }
  }
  const customers = [...latestByContact.values()].sort((a, b) =>
    b.issueDate.localeCompare(a.issueDate) || a.contactName.localeCompare(b.contactName) || a.contactId.localeCompare(b.contactId));
  return { customers: customers.slice(offset, offset + limit), hasMore: customers.length > offset + limit, incomplete: lines.length === MAX_SOURCE_ROWS || invoices.length === MAX_SOURCE_ROWS };
}
