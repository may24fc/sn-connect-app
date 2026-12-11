import {
  type Client,
  type ClientsPage,
  fetchClients,
  isOptimisticClientId,
  newOptimisticClientId,
  refreshClientList,
  useCreateUhpClient,
  useUpdateUhpClientRow,
} from '@/components/uhp/uhpClientListCache';
import { createQueryClient } from '@/lib/query-client';
import { queryKeys } from '@/lib/query-keys';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

function client(id: string, replied: boolean): Client {
  return {
    id,
    name: `Client ${id}`,
    client_type: 'Gym',
    status: 'Prospect',
    interest_state: 'unknown',
    replied,
    called: false,
    we_form: false,
    we_call: false,
    lead_owner: null,
    source_name: null,
    source_url: null,
    email: null,
    phone: null,
    migration_review_required: false,
    updated_at: '2026-12-01T00:00:00.000Z',
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status < 400, status, json: async () => body } as unknown as Response;
}

/** A fake /api/uhp/clients: filters by outreachResult=replied and reports counts. */
function fakeServer(initial: Array<Client>) {
  let rows = initial.map((row) => ({ ...row }));
  const heldPatches: Array<() => void> = [];
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const parsed = new URL(url, 'http://localhost');
    if (init?.method === 'PATCH') {
      const id = parsed.pathname.split('/').pop() ?? '';
      const body = JSON.parse(String(init.body)) as Partial<Client>;
      return new Promise<Response>((resolve) => {
        heldPatches.push(() => {
          rows = rows.map((row) => (row.id === id ? { ...row, ...body } : row));
          resolve(jsonResponse(200, { data: { id } }));
        });
      });
    }
    const repliedOnly = parsed.searchParams.get('outreachResult') === 'replied';
    const data = repliedOnly ? rows.filter((row) => row.replied) : rows;
    return Promise.resolve(
      jsonResponse(200, {
        data,
        filterCounts: { replied: rows.filter((row) => row.replied).length, declined: 0, weForm: 0 },
        sources: [],
      })
    );
  });
  return { fetchMock, heldPatches };
}

function useClientList(filters: Record<string, string>, enabled = true) {
  return useQuery({
    queryKey: queryKeys.uhp.clients(filters),
    queryFn: () => fetchClients(filters),
    enabled,
  });
}

describe('Outreach Tracker row edits', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reconciles a list that loaded mid-edit: membership and counts follow the edit', async () => {
    const server = fakeServer([client('c1', true), client('c2', false)]);
    vi.stubGlobal('fetch', server.fetchMock);
    const queryClient = createQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result, rerender } = renderHook(
      ({ showReplied }: { showReplied: boolean }) => ({
        all: useClientList({}),
        replied: useClientList({ outreachResult: 'replied' }, showReplied),
        edit: useUpdateUhpClientRow(),
      }),
      { wrapper, initialProps: { showReplied: false } }
    );
    await waitFor(() => expect(result.current.all.data?.clients).toHaveLength(2));

    // Toggle Replied off for c1; the PATCH is held.
    const c1 = result.current.all.data?.clients[0];
    if (!c1) throw new Error('missing c1');
    let edit: Promise<void> = Promise.resolve();
    act(() => {
      edit = result.current.edit.mutateAsync({
        client: c1,
        changes: { replied: false },
        body: { replied: false },
      });
    });
    await waitFor(() => expect(server.heldPatches).toHaveLength(1));
    // Patched in place, order unchanged, while the edit is pending.
    expect(result.current.all.data?.clients.map((row) => [row.id, row.replied])).toEqual([
      ['c1', false],
      ['c2', false],
    ]);

    // Switch to the Replied filter mid-PATCH: that list loads pre-edit server state.
    rerender({ showReplied: true });
    await waitFor(() => expect(result.current.replied.data?.clients).toHaveLength(1));
    expect(result.current.replied.data?.filterCounts.replied).toBe(1);

    // The PATCH lands; once the edit settles, every list variant is refetched.
    await act(async () => {
      server.heldPatches[0]?.();
      await edit;
    });
    await waitFor(() => expect(result.current.replied.data?.clients).toEqual([]));
    const replied = queryClient.getQueryData<ClientsPage>(
      queryKeys.uhp.clients({ outreachResult: 'replied' })
    );
    expect(replied?.filterCounts.replied).toBe(0);
    expect(result.current.all.data?.clients.find((row) => row.id === 'c1')?.replied).toBe(false);
    expect(result.current.all.data?.filterCounts.replied).toBe(0);
  });

  it('a successful create replaces its temporary row with the server row', async () => {
    let releaseCreate: () => void = () => undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Promise<Response>((resolve) => {
          releaseCreate = () => resolve(jsonResponse(201, { data: client('server-1', false) }));
        });
      }
      // Hold list refetches so the assertion sees the success write, not a reload.
      return new Promise<Response>(() => undefined);
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = createQueryClient();
    const listKey = queryKeys.uhp.clients({});
    queryClient.setQueryData<ClientsPage>(listKey, {
      clients: [client('c1', false)],
      filterCounts: { replied: 0, declined: 0, weForm: 0 },
      sources: null,
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useCreateUhpClient(), { wrapper });

    const optimisticClient = { ...client(newOptimisticClientId(), false), name: 'Client server-1' };
    let created: Promise<unknown> = Promise.resolve();
    act(() => {
      created = result.current.mutateAsync({
        payload: {
          name: 'Client server-1',
          clientType: 'Gym',
          status: 'Prospect',
          logInitialOutreach: false,
        },
        optimisticClient,
        listKey,
      });
    });
    await waitFor(() =>
      expect(queryClient.getQueryData<ClientsPage>(listKey)?.clients[0]?.id).toBe(
        optimisticClient.id
      )
    );
    expect(isOptimisticClientId(optimisticClient.id)).toBe(true);

    await act(async () => {
      releaseCreate();
      await created;
    });
    const ids = queryClient.getQueryData<ClientsPage>(listKey)?.clients.map((row) => row.id);
    expect(ids).toEqual(['server-1', 'c1']);
  });

  it('an import refresh reports success only after the list on screen reloads', async () => {
    const server = fakeServer([client('c1', true)]);
    vi.stubGlobal('fetch', server.fetchMock);
    const queryClient = createQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useClientList({}), { wrapper });
    await waitFor(() => expect(result.current.data?.clients).toHaveLength(1));

    let refreshed = false;
    await act(async () => {
      refreshed = await refreshClientList(queryClient, queryKeys.uhp.clients({}));
    });
    expect(refreshed).toBe(true);
  });

  it('a row edit that cancels the import refresh GET leaves the refresh owed', async () => {
    const server = fakeServer([client('c1', true)]);
    const heldReads: Array<() => void> = [];
    let holdReads = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (holdReads && init?.method !== 'PATCH') {
          return new Promise<Response>((resolve) => {
            heldReads.push(() => {
              void server.fetchMock(url, init).then(resolve);
            });
          });
        }
        return server.fetchMock(url, init);
      })
    );
    const queryClient = createQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () => ({ list: useClientList({}), edit: useUpdateUhpClientRow() }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.list.data?.clients).toHaveLength(1));
    const c1 = result.current.list.data?.clients[0];
    if (!c1) throw new Error('missing c1');

    // The import asks for a refresh; its GET is held in flight.
    holdReads = true;
    let refresh: Promise<boolean> = Promise.resolve(true);
    act(() => {
      refresh = refreshClientList(queryClient, queryKeys.uhp.clients({}));
    });
    await waitFor(() => expect(heldReads).toHaveLength(1));

    // A row edit starts and cancels the list load (its onMutate cancels the family).
    act(() => {
      void result.current.edit.mutateAsync({
        client: c1,
        changes: { replied: false },
        body: { replied: false },
      });
    });
    let refreshed = true;
    await act(async () => {
      refreshed = await refresh;
    });
    // The cancelled GET is not a refresh: the import keeps its refresh owed.
    expect(refreshed).toBe(false);
  });
});
