/** Synthetic local-trial data only. Callers must authorize before exposing lookup results. */

export const FIXTURE_TENANT_ID = 'fixture-sfo-pricing-trial';

export interface FixtureSourceStatus {
  sourceKind: 'fixture';
  label: 'Sample data';
  loadedAt: string | null;
  coverageStart: string | null;
  coverageEnd: string | null;
  syncState: 'not-loaded' | 'sample' | 'simulated-failure' | 'fixture-error';
}

export interface FixtureSourceRow {
  source_kind: 'fixture';
  fixture_loaded_at: string | null;
  coverage_start: string | null;
  coverage_end: string | null;
  last_error_code: string | null;
}

export interface FixtureContact {
  id: string;
  name: string;
}

export interface FixtureItem {
  id: string;
  code: string;
  name: string;
}

export interface FixtureInvoice {
  id: string;
  contactId: string;
  issueDate: string;
  status: 'PAID' | 'AUTHORISED' | 'DRAFT' | 'VOIDED';
  type: 'ACCREC';
  currencyCode: string;
  lineAmountType: 'Inclusive' | 'Exclusive';
}

export interface FixtureLine {
  id: string;
  invoiceId: string;
  itemId: string;
  itemCode: string;
  description: string;
  quantity: string;
  unitAmount: string;
  discountRate: string | null;
  lineAmount: string;
  taxType: string;
  taxAmount: string;
}

export interface FixturePriceEvidence {
  invoiceId: string;
  invoiceStatus: FixtureInvoice['status'];
  issueDate: string;
  currencyCode: string;
  lineAmountType: FixtureInvoice['lineAmountType'];
  lineId: string;
  itemCode: string;
  description: string;
  quantity: string;
  unitAmount: string;
  discountRate: string | null;
  lineAmount: string;
  taxType: string;
  taxAmount: string;
  creditEffect: 'known' | 'unknown';
  eligibleForHeadline: boolean;
}

export interface FixturePriceLookup {
  source: FixtureSourceStatus;
  contact: FixtureContact | null;
  item: FixtureItem | null;
  latestHistoricalPrice: FixturePriceEvidence | null;
  headlineLines: FixturePriceEvidence[];
  history: FixturePriceEvidence[];
}

const source: FixtureSourceStatus = {
  sourceKind: 'fixture',
  label: 'Sample data',
  loadedAt: '2026-11-26T00:00:00.000Z',
  coverageStart: '2026-09-01',
  coverageEnd: '2026-11-25',
  syncState: 'sample',
};

const contacts: FixtureContact[] = [
  { id: 'sample-contact-a', name: 'Sample Customer A' },
  { id: 'sample-contact-b', name: 'Sample Customer B' },
];

const items: FixtureItem[] = [
  { id: 'sample-item-1', code: 'SAMPLE-ITEM-01', name: 'Sample Product One' },
  { id: 'sample-item-2', code: 'SAMPLE-ITEM-02', name: 'Sample Product Two' },
];

const invoices: FixtureInvoice[] = [
  { id: 'sample-invoice-old', contactId: 'sample-contact-a', issueDate: '2026-09-18', status: 'PAID', type: 'ACCREC', currencyCode: 'AUD', lineAmountType: 'Exclusive' },
  { id: 'sample-invoice-new', contactId: 'sample-contact-a', issueDate: '2026-11-20', status: 'PAID', type: 'ACCREC', currencyCode: 'AUD', lineAmountType: 'Inclusive' },
  { id: 'sample-invoice-draft', contactId: 'sample-contact-a', issueDate: '2026-11-25', status: 'DRAFT', type: 'ACCREC', currencyCode: 'AUD', lineAmountType: 'Inclusive' },
  { id: 'sample-invoice-void', contactId: 'sample-contact-a', issueDate: '2026-11-24', status: 'VOIDED', type: 'ACCREC', currencyCode: 'AUD', lineAmountType: 'Inclusive' },
  { id: 'sample-invoice-other-item', contactId: 'sample-contact-a', issueDate: '2026-10-07', status: 'AUTHORISED', type: 'ACCREC', currencyCode: 'AUD', lineAmountType: 'Exclusive' },
  { id: 'sample-invoice-other-customer', contactId: 'sample-contact-b', issueDate: '2026-11-15', status: 'AUTHORISED', type: 'ACCREC', currencyCode: 'USD', lineAmountType: 'Exclusive' },
];

const lines: FixtureLine[] = [
  { id: 'sample-line-old', invoiceId: 'sample-invoice-old', itemId: 'sample-item-1', itemCode: 'SAMPLE-ITEM-01', description: 'Sample Product One', quantity: '2', unitAmount: '52.00', discountRate: null, lineAmount: '104.00', taxType: 'GST Free Income', taxAmount: '0.00' },
  { id: 'sample-line-new', invoiceId: 'sample-invoice-new', itemId: 'sample-item-1', itemCode: 'SAMPLE-ITEM-01', description: 'Sample Product One', quantity: '2', unitAmount: '55.00', discountRate: '10.00', lineAmount: '99.00', taxType: 'GST Free Income', taxAmount: '0.00' },
  { id: 'sample-line-draft', invoiceId: 'sample-invoice-draft', itemId: 'sample-item-1', itemCode: 'SAMPLE-ITEM-01', description: 'Sample Product One', quantity: '1', unitAmount: '72.00', discountRate: null, lineAmount: '72.00', taxType: 'GST Free Income', taxAmount: '0.00' },
  { id: 'sample-line-void', invoiceId: 'sample-invoice-void', itemId: 'sample-item-1', itemCode: 'SAMPLE-ITEM-01', description: 'Sample Product One', quantity: '1', unitAmount: '70.00', discountRate: null, lineAmount: '70.00', taxType: 'GST Free Income', taxAmount: '0.00' },
  { id: 'sample-line-other-item', invoiceId: 'sample-invoice-other-item', itemId: 'sample-item-2', itemCode: 'SAMPLE-ITEM-02', description: 'Sample Product Two', quantity: '3', unitAmount: '22.00', discountRate: null, lineAmount: '66.00', taxType: 'GST Free Income', taxAmount: '0.00' },
  { id: 'sample-line-other-item-second', invoiceId: 'sample-invoice-other-item', itemId: 'sample-item-2', itemCode: 'SAMPLE-ITEM-02', description: 'Sample Product Two', quantity: '1', unitAmount: '24.00', discountRate: null, lineAmount: '24.00', taxType: 'GST Free Income', taxAmount: '0.00' },
  { id: 'sample-line-other-customer', invoiceId: 'sample-invoice-other-customer', itemId: 'sample-item-1', itemCode: 'SAMPLE-ITEM-01', description: 'Sample Product One', quantity: '1', unitAmount: '60.00', discountRate: null, lineAmount: '60.00', taxType: 'Zero Rated', taxAmount: '0.00' },
];

const creditedInvoiceIds = new Set(['sample-invoice-old']);
const invoiceById = new Map(invoices.map((invoice) => [invoice.id, invoice]));

export function getFixtureSourceStatus(simulateFailure = false): FixtureSourceStatus {
  return { ...source, syncState: simulateFailure ? 'simulated-failure' : 'sample' };
}

/** Map local source metadata to labels without ever implying a live Xero sync. */
export function mapFixtureSourceStatus(row: FixtureSourceRow | null): FixtureSourceStatus {
  return {
    sourceKind: 'fixture',
    label: 'Sample data',
    loadedAt: row?.fixture_loaded_at ?? null,
    coverageStart: row?.coverage_start ?? null,
    coverageEnd: row?.coverage_end ?? null,
    syncState: !row?.fixture_loaded_at
      ? 'not-loaded'
      : row.last_error_code === 'SIMULATED_FIXTURE_FAILURE'
        ? 'simulated-failure'
        : row.last_error_code
          ? 'fixture-error'
          : 'sample',
  };
}

export function searchFixtureContacts(search: string): FixtureContact[] {
  const term = search.trim().toLowerCase();
  if (!term) return [];
  return contacts.filter((contact) => contact.name.toLowerCase().includes(term)).map((contact) => ({ ...contact }));
}

export function listFixtureContactItems(contactId: string): FixtureItem[] {
  const eligibleInvoiceIds = new Set(
    invoices.filter((invoice) => invoice.contactId === contactId && isComparable(invoice)).map((invoice) => invoice.id)
  );
  const itemIds = new Set(lines.filter((line) => eligibleInvoiceIds.has(line.invoiceId)).map((line) => line.itemId));
  return items.filter((item) => itemIds.has(item.id)).map((item) => ({ ...item }));
}

function isComparable(invoice: FixtureInvoice): boolean {
  return invoice.type === 'ACCREC' && (invoice.status === 'PAID' || invoice.status === 'AUTHORISED');
}

export function getFixturePriceLookup(contactId: string, itemCode: string, simulateFailure = false): FixturePriceLookup {
  const contact = contacts.find((candidate) => candidate.id === contactId) ?? null;
  const normalizedCode = itemCode.trim().toLowerCase();
  const item = items.find((candidate) => candidate.code.toLowerCase() === normalizedCode) ?? null;
  const history = lines
    .filter((line) => line.itemCode.toLowerCase() === normalizedCode)
    .flatMap((line): FixturePriceEvidence[] => {
      const invoice = invoiceById.get(line.invoiceId);
      if (!invoice || invoice.contactId !== contactId) return [];
      return [{
        invoiceId: invoice.id,
        invoiceStatus: invoice.status,
        issueDate: invoice.issueDate,
        currencyCode: invoice.currencyCode,
        lineAmountType: invoice.lineAmountType,
        lineId: line.id,
        itemCode: line.itemCode,
        description: line.description,
        quantity: line.quantity,
        unitAmount: line.unitAmount,
        discountRate: line.discountRate,
        lineAmount: line.lineAmount,
        taxType: line.taxType,
        taxAmount: line.taxAmount,
        creditEffect: creditedInvoiceIds.has(invoice.id) ? 'known' : 'unknown',
        eligibleForHeadline: isComparable(invoice),
      }];
    })
    .sort((a, b) => b.issueDate.localeCompare(a.issueDate) || b.invoiceId.localeCompare(a.invoiceId) || b.lineId.localeCompare(a.lineId));

  const latestHistoricalPrice = history.find((row) => row.eligibleForHeadline) ?? null;
  const headlineLines = latestHistoricalPrice
    ? history.filter((row) => row.eligibleForHeadline && row.invoiceId === latestHistoricalPrice.invoiceId)
    : [];

  return {
    source: getFixtureSourceStatus(simulateFailure),
    contact: contact ? { ...contact } : null,
    item: item ? { ...item } : null,
    latestHistoricalPrice,
    headlineLines,
    history,
  };
}
