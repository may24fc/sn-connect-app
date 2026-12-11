import {
  beginOptimistic,
  canRollback,
  createOptimisticMutation,
  isQueryFamilyMutating,
  settleOptimistic,
} from '@/lib/mutation-helpers';
import { createQueryClient } from '@/lib/query-client';
import {
  MutationObserver,
  QueryClient,
  type QueryKey,
  QueryObserver,
  onlineManager,
} from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';

// A fake server and a real QueryClient. Each test drives two concurrent
// optimistic deletes with controllable responses and records every list value
// observers are notified with, so a deleted id reappearing for even one
// notification fails the test.

const FAMILY = ['items'] as const;
const LIST_KEY = [...FAMILY, 'list'] as const;

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(queryClient: QueryClient = new QueryClient()) {
  let server = ['a', 'b', 'c'];
  let fetchCount = 0;
  const notifications: Array<Array<string>> = [];
  const responses = new Map<string, Deferred>();

  const listObserver = new QueryObserver<Array<string>>(queryClient, {
    queryKey: LIST_KEY,
    queryFn: async () => {
      fetchCount += 1;
      return [...server];
    },
    staleTime: Number.POSITIVE_INFINITY,
  });
  const unsubscribe = listObserver.subscribe((result) => {
    if (result.data) notifications.push(result.data);
  });

  /** One observer per delete, as separate `useMutation` hooks would have. */
  function deleteItem(id: string) {
    const response = deferred();
    responses.set(id, response);
    const observer = new MutationObserver<
      void,
      Error,
      string,
      { previous?: Array<string>; token: number }
    >(queryClient, {
      mutationKey: FAMILY,
      mutationFn: async (target) => {
        await response.promise;
        server = server.filter((item) => item !== target);
      },
      onMutate: async (target) => {
        const token = beginOptimistic(queryClient, FAMILY);
        await queryClient.cancelQueries({ queryKey: FAMILY });
        const previous = queryClient.getQueryData<Array<string>>(LIST_KEY);
        queryClient.setQueryData<Array<string>>(LIST_KEY, (old) =>
          old?.filter((item) => item !== target)
        );
        return { previous, token };
      },
      onError: (_error, _target, context) => {
        if (context && canRollback(queryClient, FAMILY, context.token)) {
          queryClient.setQueryData(LIST_KEY, context.previous);
        }
      },
      onSettled: () => settleOptimistic(queryClient, FAMILY, [LIST_KEY]),
    });
    const settled = observer.mutate(id).catch(() => undefined);
    return settled;
  }

  return {
    queryClient,
    notifications,
    fetches: () => fetchCount,
    serverState: () => server,
    deleteItem,
    resolve: (id: string) => responses.get(id)?.resolve(),
    fail: (id: string) => responses.get(id)?.reject(new Error(`delete ${id} failed`)),
    /** Notifications recorded after `from`, i.e. after a delete was applied. */
    since: (from: number) => notifications.slice(from),
    unsubscribe,
  };
}

async function loaded(harness: ReturnType<typeof setup>) {
  await flush();
  expect(harness.notifications.at(-1)).toEqual(['a', 'b', 'c']);
  return harness;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  onlineManager.setOnline(true);
});

describe('settleOptimistic: concurrent optimistic deletes', () => {
  it('never shows a deleted id again and reconciles once, after the last delete settles', async () => {
    const h = await loaded(setup());
    cleanups.push(h.unsubscribe);
    const fetchesBefore = h.fetches();

    const deleteA = h.deleteItem('a');
    await flush();
    const afterA = h.notifications.length;
    const deleteB = h.deleteItem('b');
    await flush();
    const afterB = h.notifications.length;

    // A resolves first while B is still pending: no reconcile yet.
    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(fetchesBefore);

    h.resolve('b');
    await deleteB;
    await flush();

    expect(h.fetches()).toBe(fetchesBefore + 1);
    expect(h.notifications.at(-1)).toEqual(['c']);
    expect(h.since(afterA).every((list) => !list.includes('a'))).toBe(true);
    expect(h.since(afterB).every((list) => !list.includes('b'))).toBe(true);
  });

  it('a mid-flight invalidation from the first settler (the old behaviour) would have resurrected B', async () => {
    // Guard on the test itself: prove the harness detects the bug when the
    // first settler invalidates unconditionally.
    const h = await loaded(setup());
    cleanups.push(h.unsubscribe);
    const deleteA = h.deleteItem('a');
    const deleteB = h.deleteItem('b');
    await flush();
    const afterB = h.notifications.length;

    h.resolve('a');
    await deleteA;
    await h.queryClient.invalidateQueries({ queryKey: LIST_KEY });
    await flush();

    expect(h.since(afterB).some((list) => list.includes('b'))).toBe(true);
    h.resolve('b');
    await deleteB;
  });

  it('skips the rollback when a later delete is still pending, then reconciles to server truth', async () => {
    const h = await loaded(setup());
    cleanups.push(h.unsubscribe);

    const deleteA = h.deleteItem('a');
    const deleteB = h.deleteItem('b');
    await flush();
    const afterB = h.notifications.length;

    h.fail('a');
    await deleteA;
    await flush();
    // Restoring A's snapshot would bring B back while B is pending.
    expect(h.notifications.at(-1)).toEqual(['c']);

    h.resolve('b');
    await deleteB;
    await flush();

    expect(h.serverState()).toEqual(['a', 'c']);
    expect(h.notifications.at(-1)).toEqual(['a', 'c']);
    expect(h.since(afterB).every((list) => !list.includes('b'))).toBe(true);
  });

  it('skips the rollback when a later delete already succeeded, then reconciles to server truth', async () => {
    const h = await loaded(setup());
    cleanups.push(h.unsubscribe);
    const fetchesBefore = h.fetches();

    const deleteA = h.deleteItem('a');
    const deleteB = h.deleteItem('b');
    await flush();
    const afterB = h.notifications.length;

    h.resolve('b');
    await deleteB;
    await flush();
    expect(h.fetches()).toBe(fetchesBefore);

    h.fail('a');
    await deleteA;
    await flush();

    expect(h.fetches()).toBe(fetchesBefore + 1);
    expect(h.notifications.at(-1)).toEqual(['a', 'c']);
    expect(h.since(afterB).every((list) => !list.includes('b'))).toBe(true);
  });

  it('rolls back immediately when the failing delete is the latest in its family', async () => {
    const h = await loaded(setup());
    cleanups.push(h.unsubscribe);

    const deleteA = h.deleteItem('a');
    const deleteB = h.deleteItem('b');
    await flush();

    h.fail('b');
    await deleteB;
    await flush();
    // B's snapshot already excluded A, so restoring it keeps A deleted.
    expect(h.notifications.at(-1)).toEqual(['b', 'c']);

    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.notifications.at(-1)).toEqual(['b', 'c']);
  });
});

describe('nested families', () => {
  it('drains a parent family queue when a pending child-family mutation settles last', async () => {
    const queryClient = new QueryClient();
    const parent: QueryKey = ['uhp'];
    const child: QueryKey = ['uhp', 'volume-points'];
    const invalidated: Array<string> = [];
    const parentGate = deferred();
    const childGate = deferred();

    const run = (mutationKey: QueryKey, gate: Deferred, label: string) =>
      new MutationObserver(queryClient, {
        mutationKey,
        mutationFn: () => gate.promise,
        onSettled: () =>
          settleOptimistic(queryClient, mutationKey, () => {
            invalidated.push(label);
          }),
      }).mutate();

    const parentDone = run(parent, parentGate, 'parent');
    const childDone = run(child, childGate, 'child');
    await flush();

    parentGate.resolve();
    await parentDone;
    expect(invalidated).toEqual([]);

    childGate.resolve();
    await childDone;
    expect(invalidated.sort()).toEqual(['child', 'parent']);
  });
});

describe('createOptimisticMutation', () => {
  it('declares the family mutationKey and defers invalidation until the family is idle', async () => {
    const h = await loaded(setup());
    cleanups.push(h.unsubscribe);
    const fetchesBefore = h.fetches();
    const gate = deferred();

    const options = createOptimisticMutation<void, string>(h.queryClient, {
      mutationKey: FAMILY,
      queryKey: LIST_KEY,
      mutationFn: () => gate.promise,
      optimisticUpdate: (current, target) =>
        Array.isArray(current) ? current.filter((item) => item !== target) : undefined,
    });
    expect(options.mutationKey).toEqual(FAMILY);

    const helperDelete = new MutationObserver(h.queryClient, options).mutate('c');
    const deleteA = h.deleteItem('a');
    await flush();

    gate.resolve();
    await helperDelete;
    await flush();
    expect(h.fetches()).toBe(fetchesBefore);

    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(fetchesBefore + 1);
  });
});

describe('background refetch while the family is mutating', () => {
  it('isQueryFamilyMutating matches queries under a pending family key', async () => {
    const h = await loaded(setup());
    cleanups.push(h.unsubscribe);
    expect(isQueryFamilyMutating(h.queryClient, LIST_KEY)).toBe(false);

    const deleteA = h.deleteItem('a');
    await flush();
    expect(isQueryFamilyMutating(h.queryClient, LIST_KEY)).toBe(true);
    expect(isQueryFamilyMutating(h.queryClient, ['other', 'list'])).toBe(false);

    h.resolve('a');
    await deleteA;
    expect(isQueryFamilyMutating(h.queryClient, LIST_KEY)).toBe(false);
  });

  it('createQueryClient skips reconnect refetches for a family with a pending mutation', async () => {
    const h = await loaded(setup(createQueryClient()));
    cleanups.push(h.unsubscribe);
    // Mark the list stale so a reconnect would normally refetch it.
    await h.queryClient.invalidateQueries({ queryKey: LIST_KEY, refetchType: 'none' });
    const fetchesBefore = h.fetches();

    const deleteA = h.deleteItem('a');
    await flush();
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await flush();
    expect(h.fetches()).toBe(fetchesBefore);
    expect(h.notifications.at(-1)).toEqual(['b', 'c']);

    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.notifications.at(-1)).toEqual(['b', 'c']);
  });
});
