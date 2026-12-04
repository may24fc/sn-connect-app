import { createClient } from '@supabase/supabase-js';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  getPricingHistory,
  getPricingSourceStatus,
  listPricingContactItems,
  listPricingItemCustomers,
  searchPricingContacts,
  searchPricingItems,
} from '../../apps/web/src/lib/sfo-xero-pricing/repository';

const key = process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY;
const localUrl = 'http://127.0.0.1:55321';

describe.skipIf(!key)('SFO pricing lookup against explicit local Supabase', () => {
  let context: {
    ok: true;
    admin: ReturnType<typeof createClient>;
    tenantId: 'fixture-sfo-pricing-trial';
  };

  beforeAll(() => {
    if (!key) throw new Error('Local Supabase service role key is required');
    context = {
      ok: true,
      admin: createClient(localUrl, key, { auth: { persistSession: false } }),
      tenantId: 'fixture-sfo-pricing-trial',
    };
  });

  it('reads sample coverage, contact-first prices, and distinct customers', async () => {
    expect(await getPricingSourceStatus(context)).toMatchObject({
      label: 'Sample data',
      syncState: 'sample',
      coverageStart: '2026-09-01',
      coverageEnd: '2026-11-25',
    });
    expect((await searchPricingContacts(context, 'Customer')).map((row) => row.id)).toEqual([
      'sample-contact-a',
      'sample-contact-b',
    ]);
    expect((await searchPricingItems(context, 'SAMPLE-ITEM')).map((row) => row.code)).toEqual([
      'SAMPLE-ITEM-01',
      'SAMPLE-ITEM-02',
    ]);
    expect(
      (await listPricingContactItems(context, 'sample-contact-a')).map((row) => row.code)
    ).toEqual(['SAMPLE-ITEM-01', 'SAMPLE-ITEM-02']);

    const price = await getPricingHistory(context, 'sample-contact-a', 'SAMPLE-ITEM-01', 0, 20);
    expect(price.latestHistoricalPrice).toMatchObject({
      invoiceId: 'sample-invoice-new',
      currencyCode: 'AUD',
      discountRate: '10',
    });
    expect(Number(price.latestHistoricalPrice?.unitAmount)).toBe(55);
    expect(price.history.map((line) => line.invoiceStatus)).toEqual([
      'DRAFT',
      'VOIDED',
      'PAID',
      'PAID',
    ]);
    expect(
      price.history.find((line) => line.invoiceId === 'sample-invoice-old')?.creditEffect
    ).toBe('known');

    const customers = await listPricingItemCustomers(context, 'SAMPLE-ITEM-01', 0, 10);
    expect(customers.customers.map((row) => row.contactId)).toEqual([
      'sample-contact-a',
      'sample-contact-b',
    ]);
    expect(customers.customers).toHaveLength(2);
  });
});
