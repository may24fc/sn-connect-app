import { AccessConflictError } from '@/components/access/access-manager-model';
import {
  type MarketingAccessPeople,
  refreshMarketingAccessPeople,
  useSetMarketingAccessGrants,
} from '@/hooks/useMarketingAccess';
import { queryKeys } from '@/lib/query-keys';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
global.fetch = fetchMock as unknown as typeof fetch;

const PEOPLE_KEY = queryKeys.marketing.adSpend.accessGrants();
const ALEX = '22222222-2222-4222-8222-222222222222';
const older: MarketingAccessPeople = { scopes: [], people: [] };
const newer: MarketingAccessPeople = {
  scopes: [{ id: 'meta', label: 'Meta Ads' }],
  people: [],
};

function json(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function newClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 60_000 }, mutations: { retry: false } },
  });
}

function wrapperFor(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  fetchMock.mockReset();
});

describe('refreshMarketingAccessPeople', () => {
  it('resolves true and installs the data when its own fetch succeeds', async () => {
    const client = newClient();
    fetchMock.mockResolvedValueOnce(json(200, { data: newer }));
    expect(await refreshMarketingAccessPeople(client)).toBe(true);
    expect(client.getQueryData(PEOPLE_KEY)).toEqual(newer);
  });

  it('resolves false when its own fetch fails, even right after an earlier successful fetch', async () => {
    const client = newClient();
    // A background fetch that just finished: fresh by timestamp, but it is not this refresh.
    client.setQueryData(PEOPLE_KEY, older);
    fetchMock.mockResolvedValueOnce(json(500, { error: 'Something went wrong.' }));
    expect(await refreshMarketingAccessPeople(client)).toBe(false);
    expect(client.getQueryData(PEOPLE_KEY)).toEqual(older);
  });
});

describe('useSetMarketingAccessGrants on a 409', () => {
  const input = { userId: ALEX, expectedVersion: 'a'.repeat(32), grants: [] };

  async function saveExpectingConflict(client: QueryClient): Promise<AccessConflictError> {
    const { result } = renderHook(() => useSetMarketingAccessGrants(), {
      wrapper: wrapperFor(client),
    });
    let caught: unknown;
    await act(async () => {
      await result.current.mutateAsync(input).catch((error: unknown) => {
        caught = error;
      });
    });
    expect(caught).toBeInstanceOf(AccessConflictError);
    return caught as AccessConflictError;
  }

  it('rejects with refreshed=true when the people refetch it starts succeeds', async () => {
    const client = newClient();
    client.setQueryData(PEOPLE_KEY, older);
    fetchMock
      .mockResolvedValueOnce(json(409, { error: 'stale', code: 'stale' }))
      .mockResolvedValueOnce(json(200, { data: newer }))
      .mockResolvedValue(json(200, { data: { canAccess: true } }));
    expect((await saveExpectingConflict(client)).refreshed).toBe(true);
    expect(client.getQueryData(PEOPLE_KEY)).toEqual(newer);
  });

  it('rejects with refreshed=false when that refetch fails, despite recently fetched data', async () => {
    const client = newClient();
    client.setQueryData(PEOPLE_KEY, older);
    fetchMock
      .mockResolvedValueOnce(json(409, { error: 'stale', code: 'stale' }))
      .mockResolvedValueOnce(json(500, { error: 'Something went wrong.' }))
      .mockResolvedValue(json(200, { data: { canAccess: true } }));
    expect((await saveExpectingConflict(client)).refreshed).toBe(false);
  });

  it('does not refetch the people view a second time after the conflict refresh', async () => {
    const client = newClient();
    client.setQueryData(PEOPLE_KEY, older);
    fetchMock
      .mockResolvedValueOnce(json(409, { error: 'stale', code: 'stale' }))
      .mockResolvedValue(json(200, { data: newer }));
    await saveExpectingConflict(client);
    const peopleFetches = fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url).includes('/api/marketing/access-grants') &&
        (init as RequestInit | undefined)?.method !== 'PUT'
    );
    expect(peopleFetches).toHaveLength(1);
  });
});
