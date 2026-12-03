import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../apps/web/src/lib/sfo-xero-pricing/xero-oauth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../apps/web/src/lib/sfo-xero-pricing/xero-oauth')>()),
  getTenantAccessToken: vi.fn().mockResolvedValue('access-token'),
}));

import {
  XeroSyncError,
  invoiceDay,
  invoiceFilter,
  parseXeroDate,
  syncXeroTenant,
} from '../../apps/web/src/lib/sfo-xero-pricing/xero-import';

const fetchMock = vi.fn();
const config = {
  clientId: 'c',
  clientSecret: 's',
  redirectUri: 'http://x',
  encryptionKey: Buffer.alloc(32),
};

function adminWith(begin: Record<string, unknown>) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const admin = {
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === 'sfo_xero_begin_sync') return { data: begin, error: null };
      if (name === 'sfo_xero_import_invoice_page') return { data: 1, error: null };
      if (name === 'sfo_xero_finish_sync') return { data: null, error: null };
      return { data: (args.p_contacts ?? args.p_items ?? []).length, error: null };
    }),
  };
  return { admin, calls };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('Xero import parsing', () => {
  it('reads Xero JSON dates, keeps the invoice calendar day, and builds the sales filter', () => {
    expect(parseXeroDate('/Date(1767225600000+0000)/')).toBe('2026-01-01T00:00:00.000Z');
    expect(invoiceDay('2026-03-05T00:00:00', '/Date(1772668800000+0000)/')).toBe('2026-03-05');
    expect(invoiceDay(null, '/Date(1772668800000+0000)/')).toBe('2026-03-05');
    expect(invoiceFilter('2025-01-09')).toBe('Type=="ACCREC" AND Date>=DateTime(2025, 1, 9)');
  });
});

describe('Xero import run', () => {
  it('imports contacts, items, and dated sales invoices with four-decimal unit prices', async () => {
    const { admin, calls } = adminWith({
      runId: '00000000-0000-4000-8000-000000000001',
      historyStart: '2025-01-01',
      modifiedSince: null,
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/Contacts')) {
        return Response.json({
          Contacts: [
            { ContactID: 'c1', Name: 'Cust 1' },
            { ContactID: 'c2', Name: ' ' },
          ],
        });
      }
      if (url.includes('/Items')) return Response.json({ Items: [{ ItemID: 'i1', Code: 'A1' }] });
      return Response.json({
        Invoices: [
          {
            InvoiceID: 'inv1',
            Type: 'ACCREC',
            Status: 'PAID',
            DateString: '2025-06-01T00:00:00',
            CurrencyCode: 'AUD',
            Contact: { ContactID: 'c1', Name: 'Cust 1' },
            LineItems: [
              {
                LineItemID: 'l1',
                ItemCode: 'A1',
                Quantity: 2,
                UnitAmount: 12.3456,
                LineAmount: 24.69,
              },
            ],
          },
          {
            InvoiceID: 'old',
            Type: 'ACCREC',
            Status: 'PAID',
            DateString: '2024-12-31T00:00:00',
            CurrencyCode: 'AUD',
            Contact: { ContactID: 'c1' },
          },
        ],
      });
    });

    const summary = await syncXeroTenant(admin as never, config, 'tenant-1', '2025-01-01');

    expect(summary).toMatchObject({
      contacts: 2,
      items: 1,
      invoices: 1,
      lines: 1,
      incremental: false,
    });
    const invoiceUrl = fetchMock.mock.calls
      .map(([url]) => url as string)
      .find((url) => url.includes('/Invoices'));
    expect(invoiceUrl).toContain('unitdp=4');
    expect(decodeURIComponent(invoiceUrl ?? '')).toContain(
      'Type=="ACCREC" AND Date>=DateTime(2025, 1, 1)'
    );
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit).headers).not.toHaveProperty('If-Modified-Since');
    }
    const contactPayload = calls.find((call) => call.name === 'sfo_xero_upsert_contacts')?.args
      .p_contacts;
    expect(contactPayload).toEqual([
      expect.objectContaining({ contactId: 'c1', name: 'Cust 1' }),
      expect.objectContaining({ contactId: 'c2', name: 'Unnamed contact' }),
    ]);
    const page = calls.find((call) => call.name === 'sfo_xero_import_invoice_page')?.args
      .p_invoices as Array<Record<string, unknown>>;
    expect(page.map((invoice) => invoice.invoiceId)).toEqual(['inv1']);
    expect(page[0]).toMatchObject({
      issueDate: '2025-06-01',
      lines: [expect.objectContaining({ unitAmount: 12.3456 })],
    });
    expect(calls.at(-1)).toMatchObject({
      name: 'sfo_xero_finish_sync',
      args: { p_succeeded: true },
    });
  });

  it('reads only recent changes after a successful run and records a daily-limit stop', async () => {
    const { admin, calls } = adminWith({
      runId: '00000000-0000-4000-8000-000000000002',
      historyStart: '2025-01-01',
      modifiedSince: '2026-12-02T09:00:00.000Z',
    });
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/Invoices')
        ? new Response('', { status: 429, headers: { 'Retry-After': '3600' } })
        : new Response(null, { status: 304 })
    );

    await expect(syncXeroTenant(admin as never, config, 'tenant-1', null)).rejects.toMatchObject(
      new XeroSyncError('rate_limited')
    );
    const headers = (fetchMock.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(headers['If-Modified-Since']).toBe(new Date('2026-12-02T08:50:00.000Z').toUTCString());
    expect(calls.some((call) => call.name.startsWith('sfo_xero_upsert'))).toBe(false);
    expect(calls.at(-1)).toMatchObject({
      name: 'sfo_xero_finish_sync',
      args: { p_succeeded: false, p_error_code: 'rate_limited' },
    });
  });
});
