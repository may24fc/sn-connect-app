import {
  type ChristmasTreeSnapshot,
  useChristmasTree,
  useSaveChristmasStrand,
} from '@/hooks/useChristmasTree';
import { createQueryClient } from '@/lib/query-client';
import { queryKeys } from '@/lib/query-keys';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/client', () => ({ createSupabaseBrowserClient: () => null }));

const TREE_KEY = queryKeys.christmasTree.current();

function treeSnapshot(lights: boolean, strandIds: ReadonlyArray<string>): ChristmasTreeSnapshot {
  const snapshot = {
    decoration: { lights_unlocked: lights },
    manualDecorations: { garland: false, lights, star: false },
    strands: strandIds.map((id) => ({
      id,
      kind: 'lights',
      geometry: { startX: 50, startY: 40, endX: 50, endY: 40 },
    })),
    myOrnament: null,
    ornaments: [],
  };
  return snapshot as unknown as ChristmasTreeSnapshot;
}

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status < 400, status, json: async () => body } as unknown as Response;
}

interface Held {
  resolve: (response: Response) => void;
}

describe('useSaveChristmasStrand light creation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a failed light creation keeps a concurrent creation and refetches once both settle', async () => {
    const held: Array<Held> = [];
    const treeReads: Array<string> = [];
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        return new Promise<Response>((resolve) => {
          held.push({ resolve });
        });
      }
      treeReads.push(url);
      return Promise.resolve(jsonResponse(200, { data: treeSnapshot(true, ['server-light']) }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = createQueryClient();
    queryClient.setQueryData(TREE_KEY, treeSnapshot(false, []));
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () => ({ tree: useChristmasTree(), save: useSaveChristmasStrand() }),
      { wrapper }
    );

    const geometry = { startX: 50, startY: 40, endX: 50, endY: 40 };
    const first = result.current.save.mutateAsync({ decoration: 'lights', geometry });
    const second = result.current.save.mutateAsync({ decoration: 'lights', geometry });
    await waitFor(() => expect(held).toHaveLength(2));

    const optimistic = queryClient.getQueryData<ChristmasTreeSnapshot>(TREE_KEY);
    expect(optimistic?.strands).toHaveLength(2);
    const secondId = optimistic?.strands[1]?.id;

    // The first creation fails while the second is still pending.
    await act(async () => {
      held[0]?.resolve(jsonResponse(500, { error: 'Light rejected' }));
      await first.catch(() => undefined);
    });

    const afterFailure = queryClient.getQueryData<ChristmasTreeSnapshot>(TREE_KEY);
    expect(afterFailure?.strands.map((strand) => strand.id)).toEqual([secondId]);
    expect(afterFailure?.manualDecorations.lights).toBe(true);
    expect(afterFailure?.decoration).toEqual({ lights_unlocked: true });
    expect(treeReads).toHaveLength(0);

    // Once the second settles, the deferred tree refetch runs.
    await act(async () => {
      held[1]?.resolve(jsonResponse(200, { data: treeSnapshot(true, ['server-light']) }));
      await second;
    });
    await waitFor(() => expect(treeReads.length).toBeGreaterThan(0));
    expect(treeReads.every((url) => url === '/api/christmas-tree/current')).toBe(true);
    await waitFor(() =>
      expect(
        queryClient.getQueryData<ChristmasTreeSnapshot>(TREE_KEY)?.strands.map((s) => s.id)
      ).toEqual(['server-light'])
    );
  });

  it('a lone failed light creation restores the prior decoration state', async () => {
    let fail: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) =>
        init?.method === 'PATCH'
          ? new Promise<Response>((resolve) => {
              fail = resolve;
            })
          : Promise.resolve(jsonResponse(200, { data: treeSnapshot(false, []) }))
      )
    );
    const queryClient = createQueryClient();
    queryClient.setQueryData(TREE_KEY, treeSnapshot(false, []));
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSaveChristmasStrand(), { wrapper });

    const pending = result.current.mutateAsync({
      decoration: 'lights',
      geometry: { startX: 50, startY: 40, endX: 50, endY: 40 },
    });
    await waitFor(() => expect(fail).toBeDefined());
    await act(async () => {
      fail?.(jsonResponse(500, { error: 'Light rejected' }));
      await pending.catch(() => undefined);
    });

    const restored = queryClient.getQueryData<ChristmasTreeSnapshot>(TREE_KEY);
    expect(restored?.strands).toEqual([]);
    expect(restored?.manualDecorations.lights).toBe(false);
    expect(restored?.decoration).toEqual({ lights_unlocked: false });
  });
});
