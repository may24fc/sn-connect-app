import { describe, expect, it } from 'vitest';
import {
  getFixturePriceLookup,
  getFixtureSourceStatus,
  listFixtureContactItems,
  mapFixtureSourceStatus,
  searchFixtureContacts,
} from '../../apps/web/src/lib/sfo-xero-pricing/fixture-source';

describe('SFO Xero pricing fixture source', () => {
  it('searches contacts and lists only items on comparable invoices', () => {
    expect(searchFixtureContacts('customer a')).toEqual([{ id: 'sample-contact-a', name: 'Sample Customer A' }]);
    expect(searchFixtureContacts('  ')).toEqual([]);
    expect(listFixtureContactItems('sample-contact-a').map((item) => item.code)).toEqual([
      'SAMPLE-ITEM-01',
      'SAMPLE-ITEM-02',
    ]);
    expect(listFixtureContactItems('missing')).toEqual([]);
  });

  it('shows the latest approved invoice unit price with older and excluded history', () => {
    const result = getFixturePriceLookup('sample-contact-a', 'SAMPLE-ITEM-01');

    expect(result.source.label).toBe('Sample data');
    expect(result.latestHistoricalPrice).toMatchObject({
      invoiceId: 'sample-invoice-new',
      issueDate: '2026-11-20',
      unitAmount: '55.00',
      discountRate: '10.00',
      lineAmount: '99.00',
      currencyCode: 'AUD',
    });
    expect(result.headlineLines.map((line) => line.lineId)).toEqual(['sample-line-new']);
    expect(result.history.map((line) => line.invoiceStatus)).toEqual(['DRAFT', 'VOIDED', 'PAID', 'PAID']);
    expect(result.history.find((line) => line.invoiceId === 'sample-invoice-old')?.creditEffect).toBe('known');
  });

  it('keeps customer prices and currencies separate', () => {
    const other = getFixturePriceLookup('sample-contact-b', 'sample-item-01');
    expect(other.latestHistoricalPrice).toMatchObject({ unitAmount: '60.00', currencyCode: 'USD' });
    expect(other.history).toHaveLength(1);
    expect(getFixturePriceLookup('missing', 'SAMPLE-ITEM-01').latestHistoricalPrice).toBeNull();
    expect(getFixturePriceLookup('sample-contact-a', 'MISSING').history).toEqual([]);
  });

  it('keeps repeated item lines on one invoice separate', () => {
    const result = getFixturePriceLookup('sample-contact-a', 'SAMPLE-ITEM-02');
    expect(result.headlineLines.map((line) => line.unitAmount)).toEqual(['24.00', '22.00']);
    expect(result.headlineLines.every((line) => line.invoiceId === 'sample-invoice-other-item')).toBe(true);
  });

  it('labels a failure as simulated without implying a live Xero sync', () => {
    expect(getFixtureSourceStatus(true)).toMatchObject({
      sourceKind: 'fixture',
      syncState: 'simulated-failure',
    });
    expect(getFixturePriceLookup('sample-contact-a', 'SAMPLE-ITEM-01', true).source.syncState).toBe('simulated-failure');
    expect(getFixtureSourceStatus().syncState).toBe('sample');
    expect(mapFixtureSourceStatus(null)).toMatchObject({ loadedAt: null, syncState: 'not-loaded' });
    expect(mapFixtureSourceStatus({
      source_kind: 'fixture',
      fixture_loaded_at: '2026-11-30T00:00:00Z',
      coverage_start: '2026-09-01',
      coverage_end: '2026-11-25',
      last_error_code: 'SIMULATED_FIXTURE_FAILURE',
    })).toMatchObject({
      label: 'Sample data',
      syncState: 'simulated-failure',
      coverageStart: '2026-09-01',
      coverageEnd: '2026-11-25',
    });
  });
});
