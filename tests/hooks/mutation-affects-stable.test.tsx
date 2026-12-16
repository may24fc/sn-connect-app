import { useDeleteTaskProof } from '@/hooks/useTaskProofs';
import { isQueryKeyBusy } from '@/lib/mutation-helpers';
import { createQueryClient } from '@/lib/query-client';
import { queryKeys } from '@/lib/query-keys';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// `useMutation` copies new options, `meta` included, onto a pending mutation on
// every render (MutationObserver.setOptions). A `meta.affects` built from props
// would then re-target an in-flight mutation. These hooks declare stable
// families, so a mid-flight prop change must not change what stays busy.

function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

function holdFetch() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      await gate;
      return new Response(JSON.stringify({ data: null }), { status: 200 });
    })
  );
  return () => release();
}

afterEach(() => vi.unstubAllGlobals());

describe('meta.affects stays stable when props change mid-flight (S4)', () => {
  it('a task proof delete keeps its original task busy after the task id changes', async () => {
    const client = createQueryClient();
    const release = holdFetch();
    const { result, rerender } = renderHook(({ taskId }) => useDeleteTaskProof(taskId), {
      initialProps: { taskId: 'task-a' },
      wrapper: wrapper(client),
    });

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.mutateAsync('proof-1');
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(isQueryKeyBusy(client, queryKeys.tasks.proofs('task-a'))).toBe(true);

    rerender({ taskId: 'task-b' });
    expect(isQueryKeyBusy(client, queryKeys.tasks.proofs('task-a'))).toBe(true);
    // Unrelated families are never blocked by the proof delete.
    expect(isQueryKeyBusy(client, queryKeys.tasks.comments('task-a'))).toBe(false);

    await act(async () => {
      release();
      await pending;
    });
    expect(isQueryKeyBusy(client, queryKeys.tasks.proofs('task-a'))).toBe(false);
  });
});
