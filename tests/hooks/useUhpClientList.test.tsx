import {
  type Client,
  type ClientsPage,
  fetchClients,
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
});
