import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(),
  createSupabaseAdminClient: vi.fn(),
}));
vi.mock('@/lib/sfo-xero-pricing/access', () => ({ getSfoPricingLookupContext: vi.fn() }));
vi.mock('@/lib/sfo-xero-pricing/repository', () => ({
  getPricingSourceStatus: vi.fn(),
  searchPricingContacts: vi.fn(),
  searchPricingItems: vi.fn(),
  listPricingContactItems: vi.fn(),
  getPricingHistory: vi.fn(),
  listPricingItemCustomers: vi.fn(),
}));

import { GET } from '../../apps/web/src/app/api/sfo/pricing-lookup/route';
import { getSfoPricingLookupContext } from '../../apps/web/src/lib/sfo-xero-pricing/access';
import {
  getPricingHistory,
  listPricingItemCustomers,
  searchPricingContacts,
} from '../../apps/web/src/lib/sfo-xero-pricing/repository';
import { createSupabaseAdminClient, createSupabaseServerClient } from '../../apps/web/src/lib/supabase/server';

const context = { ok: true, admin: {}, tenantId: 'fixture-sfo-pricing-trial' };
const call = (query: string) => GET(new NextRequest(`http://localhost/api/sfo/pricing-lookup?${query}`));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSfoPricingLookupContext).mockResolvedValue(context as never);
});

describe('SFO pricing lookup access', () => {
  it('requires a session and a current active super-admin row', async () => {
    const { getSfoPricingLookupContext: realPolicy } = await vi.importActual<typeof import('../../apps/web/src/lib/sfo-xero-pricing/access')>(
      '../../apps/web/src/lib/sfo-xero-pricing/access'
    );
    const getUser = vi.fn().mockResolvedValue({ data: { user: null }, error: null });
    vi.mocked(createSupabaseServerClient).mockResolvedValue({ auth: { getUser } } as never);
    expect(await realPolicy()).toMatchObject({ ok: false, status: 401 });
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();

    getUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null });
    const maybeSingle = vi.fn().mockResolvedValue({ data: { role: 'super_admin', status: 'inactive' }, error: null });
    const query = { select: vi.fn(), eq: vi.fn(), is: vi.fn(), maybeSingle };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    query.is.mockReturnValue(query);
    const sourceSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const sourceQuery = { select: vi.fn(), eq: vi.fn(), not: vi.fn(), maybeSingle: sourceSingle };
    sourceQuery.select.mockReturnValue(sourceQuery);
    sourceQuery.eq.mockReturnValue(sourceQuery);
    sourceQuery.not.mockReturnValue(sourceQuery);
    const admin = { from: vi.fn((table: string) => (table === 'users' ? query : sourceQuery)) };
    vi.mocked(createSupabaseAdminClient).mockReturnValue(admin as never);
    expect(await realPolicy()).toMatchObject({ ok: false, status: 403 });
    maybeSingle.mockResolvedValue({ data: { role: 'admin', status: 'active' }, error: null });
    expect(await realPolicy()).toMatchObject({ ok: false, status: 403 });
    maybeSingle.mockResolvedValue({ data: { role: 'super_admin', status: 'active' }, error: null });
    expect(await realPolicy()).toMatchObject({ ok: true, tenantId: 'fixture-sfo-pricing-trial', sourceKind: 'fixture' });
    sourceSingle.mockResolvedValue({ data: { tenant_id: 'xero-tenant-1' }, error: null });
    expect(await realPolicy()).toMatchObject({ ok: true, tenantId: 'xero-tenant-1', sourceKind: 'xero' });
    expect(sourceQuery.eq).toHaveBeenCalledWith('enabled', true);
    expect(sourceQuery.not).toHaveBeenCalledWith('last_successful_sync_at', 'is', null);
  });

  it('denies requests before reading prices', async () => {
    vi.mocked(getSfoPricingLookupContext).mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
    const response = await call('view=price&contactId=sample-contact-a&itemCode=SAMPLE-ITEM-01');
    expect(response.status).toBe(403);
    expect(getPricingHistory).not.toHaveBeenCalled();
  });
});

describe('SFO pricing lookup route', () => {
  it('validates inputs and suppresses caching', async () => {
    const response = await call('view=price&contactId=sample-contact-a&limit=999');
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(getPricingHistory).not.toHaveBeenCalled();
  });

  it('dispatches contact and distinct-customer searches through the authorized context', async () => {
    vi.mocked(searchPricingContacts).mockResolvedValue([{ id: 'sample-contact-a', name: 'Sample Customer A' }]);
    vi.mocked(listPricingItemCustomers).mockResolvedValue({ customers: [{ contactId: 'sample-contact-a' }], hasMore: false, incomplete: false } as never);
    const contacts = await call('view=contacts&q=Sample');
    expect(contacts.status).toBe(200);
    expect(await contacts.json()).toMatchObject({ contacts: [{ id: 'sample-contact-a' }] });
    expect(searchPricingContacts).toHaveBeenCalledWith(context, 'Sample');
    const customers = await call('view=customers&itemCode=SAMPLE-ITEM-01&limit=10');
    expect(await customers.json()).toMatchObject({ customers: [{ contactId: 'sample-contact-a' }] });
    expect(listPricingItemCustomers).toHaveBeenCalledWith(context, 'SAMPLE-ITEM-01', 0, 10);
  });

  it('passes bounded history pagination to the database source', async () => {
    vi.mocked(getPricingHistory).mockResolvedValue({ history: [], hasMore: false } as never);
    const response = await call('view=price&contactId=sample-contact-a&itemCode=SAMPLE-ITEM-01&offset=2&limit=5');
    expect(response.status).toBe(200);
    expect(getPricingHistory).toHaveBeenCalledWith(context, 'sample-contact-a', 'SAMPLE-ITEM-01', 2, 5);
  });
});
