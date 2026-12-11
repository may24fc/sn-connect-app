import {
  createOptimisticMutation,
  installOrRefetch,
  invalidateAndWait,
  isQueryKeyBusy,
  requestInvalidate,
  rollbackOrRefetch,
} from '@/lib/mutation-helpers';
import { createQueryClient } from '@/lib/query-client';
import {
  MutationObserver,
  type QueryClient,
  type QueryKey,
  QueryObserver,
  onlineManager,
} from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

// A fake server and a real QueryClient (from createQueryClient, so the
// coordinator listener is attached). Each test drives concurrent mutations with
// controllable responses and records every list value observers are notified
// with, so a deleted id reappearing for even one notification fails the test.

const ROOT = ['items'] as const;
const LIST_KEY = [...ROOT, 'list'] as const;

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

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  onlineManager.setOnline(true);
});

function setup(queryClient: QueryClient = createQueryClient()) {
  let server = ['a', 'b', 'c'];
  let fetchCount = 0;
  const notifications: Array<Array<string>> = [];
  const gates = new Map<string, Deferred>();

  const listObserver = new QueryObserver<Array<string>>(queryClient, {
    queryKey: LIST_KEY,
    queryFn: async () => {
      fetchCount += 1;
      return [...server];
    },
    staleTime: Number.POSITIVE_INFINITY,
  });
  cleanups.push(
    listObserver.subscribe((result) => {
      if (result.data) notifications.push(result.data);
    })
  );

  function gate(name: string): Deferred {
    const created = deferred();
    gates.set(name, created);
    return created;
  }

  /** An optimistic delete, one observer per call, as separate hooks would have. */
  function deleteItem(id: string, affects: ReadonlyArray<QueryKey> = [LIST_KEY]) {
    const response = gate(id);
    const observer = new MutationObserver<void, Error, string, { previous?: Array<string> }>(
      queryClient,
      {
        meta: { affects },
        mutationFn: async (target) => {
          await response.promise;
          server = server.filter((item) => item !== target);
        },
        onMutate: async (target) => {
          await queryClient.cancelQueries({ queryKey: LIST_KEY });
          const previous = queryClient.getQueryData<Array<string>>(LIST_KEY);
          queryClient.setQueryData<Array<string>>(LIST_KEY, (old) =>
            old?.filter((item) => item !== target)
          );
          return { previous };
        },
        onError: (_error, _target, context) => {
          rollbackOrRefetch(queryClient, affects, () =>
            queryClient.setQueryData(LIST_KEY, context?.previous)
          );
        },
        onSettled: () => requestInvalidate(queryClient, [LIST_KEY]),
      }
    );
    return observer.mutate(id).catch(() => undefined);
  }

  /**
   * A mutation that declares `affects` (as a full-response installer does) but,
   * like the hooks flagged in review, reconciles only in `onSuccess`.
   */
  function serverConfirmed(name: string) {
    const response = gate(name);
    return new MutationObserver<void, Error, void>(queryClient, {
      meta: { affects: [ROOT] },
      mutationFn: () => response.promise,
      onSuccess: () => requestInvalidate(queryClient, [ROOT]),
    })
      .mutate()
      .catch(() => undefined);
  }

  return {
    queryClient,
    notifications,
    fetches: () => fetchCount,
    deleteItem,
    serverConfirmed,
    resolve: (name: string) => gates.get(name)?.resolve(),
    fail: (name: string) => gates.get(name)?.reject(new Error(`${name} failed`)),
    since: (from: number) => notifications.slice(from),
  };
}

async function loaded(queryClient?: QueryClient) {
  const harness = setup(queryClient);
  await flush();
  expect(harness.notifications.at(-1)).toEqual(['a', 'b', 'c']);
  return harness;
}

const neverShows = (lists: Array<Array<string>>, id: string) =>
  lists.every((list) => !list.includes(id));

describe('coordinator: concurrent optimistic deletes', () => {
  it('never shows a deleted id again and reconciles once, after the last delete settles', async () => {
    const h = await loaded();
    const before = h.fetches();

    const deleteA = h.deleteItem('a');
    await flush();
    const afterA = h.notifications.length;
    const deleteB = h.deleteItem('b');
    await flush();
    const afterB = h.notifications.length;

    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(before);

    h.resolve('b');
    await deleteB;
    await flush();

    expect(h.fetches()).toBe(before + 1);
    expect(h.notifications.at(-1)).toEqual(['c']);
    expect(neverShows(h.since(afterA), 'a')).toBe(true);
    expect(neverShows(h.since(afterB), 'b')).toBe(true);
  });

  it('reconciles when both mutations settle in the same turn (B1)', async () => {
    const h = await loaded();
    const before = h.fetches();
    const deleteA = h.deleteItem('a');
    const deleteB = h.deleteItem('b');
    await flush();

    // Release both responses before awaiting either mutation.
    h.resolve('a');
    h.resolve('b');
    await Promise.all([deleteA, deleteB]);
    await flush();

    expect(h.fetches()).toBe(before + 1);
    expect(h.notifications.at(-1)).toEqual(['c']);
  });

  it('drains deferred work when the last pending mutation is a server-confirmed failure (B2)', async () => {
    const h = await loaded();
    const before = h.fetches();
    const confirm = h.serverConfirmed('confirm');
    const deleteA = h.deleteItem('a');
    await flush();

    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(before);

    // Its onSuccess never runs, but the status transition still drains.
    h.fail('confirm');
    await confirm;
    await flush();
    expect(h.fetches()).toBe(before + 1);
    expect(h.notifications.at(-1)).toEqual(['b', 'c']);
  });

  it('treats a pending child key as overlapping a parent invalidation, and vice versa', async () => {
    const h = await loaded();
    const before = h.fetches();

    // Child-first: a mutation on the list blocks an invalidation of the root.
    const deleteA = h.deleteItem('a', [LIST_KEY]);
    await flush();
    expect(isQueryKeyBusy(h.queryClient, ROOT)).toBe(true);
    requestInvalidate(h.queryClient, [ROOT]);
    await flush();
    expect(h.fetches()).toBe(before);
    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(before + 1);

    // Parent-first: a mutation on the root blocks the list.
    const deleteB = h.deleteItem('b', [ROOT]);
    await flush();
    expect(isQueryKeyBusy(h.queryClient, LIST_KEY)).toBe(true);
    h.resolve('b');
    await deleteB;
    await flush();
    expect(h.notifications.at(-1)).toEqual(['c']);
  });

  it('defers a realtime invalidation that arrives during a pending mutation (B5)', async () => {
    const h = await loaded();
    const before = h.fetches();
    const deleteA = h.deleteItem('a');
    await flush();
    const afterA = h.notifications.length;

    // A realtime handler fires while the delete is pending.
    requestInvalidate(h.queryClient, [ROOT]);
    await flush();
    expect(h.fetches()).toBe(before);

    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(before + 1);
    expect(neverShows(h.since(afterA), 'a')).toBe(true);
  });

  it('runs a realtime invalidation immediately when nothing overlapping is pending', async () => {
    const h = await loaded();
    const before = h.fetches();
    requestInvalidate(h.queryClient, [ROOT]);
    await flush();
    expect(h.fetches()).toBe(before + 1);
  });

  it('invalidates a batch once, skipping duplicates and keys a broader key covers (N1)', async () => {
    const h = await loaded();
    const invalidate = vi.spyOn(h.queryClient, 'invalidateQueries');
    const before = h.fetches();
    requestInvalidate(h.queryClient, [LIST_KEY, ROOT, LIST_KEY]);
    await flush();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ROOT });
    expect(h.fetches()).toBe(before + 1);
  });

  it('invalidateAndWait reports refreshed when idle, and deferred at once when busy', async () => {
    const h = await loaded();
    let before = h.fetches();
    await expect(invalidateAndWait(h.queryClient, [LIST_KEY])).resolves.toEqual({
      refreshed: true,
      deferred: false,
    });
    // Awaiting it means the refetch already ran.
    expect(h.fetches()).toBe(before + 1);

    const deleteA = h.deleteItem('a', [ROOT]);
    await flush();
    before = h.fetches();
    // Deferred behind the pending delete: nothing fetched yet, the promise did not wait,
    // and the outcome says so instead of claiming a refresh.
    await expect(invalidateAndWait(h.queryClient, [ROOT])).resolves.toEqual({
      refreshed: false,
      deferred: true,
    });
    expect(h.fetches()).toBe(before);
    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(before + 1);
  });

  it('passes cancelRefetch: false through, also when the request was deferred (N2)', async () => {
    const h = await loaded();
    const invalidate = vi.spyOn(h.queryClient, 'invalidateQueries');
    requestInvalidate(h.queryClient, [LIST_KEY], { cancelRefetch: false });
    expect(invalidate).toHaveBeenLastCalledWith({ queryKey: LIST_KEY }, { cancelRefetch: false });

    const deleteA = h.deleteItem('a', [ROOT]);
    await flush();
    invalidate.mockClear();
    requestInvalidate(h.queryClient, [ROOT], { cancelRefetch: false });
    expect(invalidate).not.toHaveBeenCalled();
    h.resolve('a');
    await deleteA;
    await flush();
    // The delete's own settle asked for the list with the default (cancel), and
    // the deferred realtime request for the root without; the root covers both.
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ROOT }, { cancelRefetch: false });
  });
});

describe('coordinator: rollback', () => {
  it('rolls back immediately when no other overlapping mutation is pending', async () => {
    const h = await loaded();
    const deleteA = h.deleteItem('a');
    await flush();
    expect(h.notifications.at(-1)).toEqual(['b', 'c']);

    h.fail('a');
    await deleteA;
    expect(h.notifications.at(-1)).toEqual(['a', 'b', 'c']);
  });

  it('skips the rollback while another delete is pending, then refetches once idle', async () => {
    const h = await loaded();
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
    expect(h.notifications.at(-1)).toEqual(['a', 'c']);
    expect(neverShows(h.since(afterB), 'b')).toBe(true);
  });

  it('skips the rollback when a later delete already succeeded and owes a refetch', async () => {
    const h = await loaded();
    const before = h.fetches();
    const deleteA = h.deleteItem('a');
    const deleteB = h.deleteItem('b');
    await flush();
    const afterB = h.notifications.length;

    h.resolve('b');
    await deleteB;
    await flush();
    expect(h.fetches()).toBe(before);

    h.fail('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(before + 1);
    expect(h.notifications.at(-1)).toEqual(['a', 'c']);
    expect(neverShows(h.since(afterB), 'b')).toBe(true);
  });

  it('refetches once idle when overlapping mutations both fail (B4)', async () => {
    const h = await loaded();
    const before = h.fetches();
    const deleteA = h.deleteItem('a');
    const deleteB = h.deleteItem('b');
    await flush();

    h.fail('a');
    await deleteA;
    await flush();
    h.fail('b');
    await deleteB;
    await flush();

    // Neither failed delete stays applied: server truth is restored.
    expect(h.fetches()).toBe(before + 1);
    expect(h.notifications.at(-1)).toEqual(['a', 'b', 'c']);
  });
});

describe('coordinator: full-response writes', () => {
  it('does not install an older full response over a newer pending write; refetches once idle', async () => {
    const queryClient = createQueryClient();
    const key = ['tree', 'current'] as const;
    let fetched = 0;
    const observer = new QueryObserver<string>(queryClient, {
      queryKey: key,
      queryFn: async () => {
        fetched += 1;
        return 'server';
      },
      staleTime: Number.POSITIVE_INFINITY,
    });
    cleanups.push(observer.subscribe(() => undefined));
    await flush();
    fetched = 0;

    const older = deferred();
    const newer = deferred();
    const write = (gate: Deferred, response: string, optimistic: string) =>
      new MutationObserver<string, Error, void>(queryClient, {
        meta: { affects: [key] },
        mutationFn: async () => {
          await gate.promise;
          return response;
        },
        onMutate: () => {
          queryClient.setQueryData(key, optimistic);
        },
        onSuccess: (data) => {
          installOrRefetch(queryClient, key, data);
        },
      }).mutate();

    const olderDone = write(older, 'older-response', 'older-optimistic');
    const newerDone = write(newer, 'newer-response', 'newer-optimistic');
    await flush();

    older.resolve();
    await olderDone;
    expect(queryClient.getQueryData(key)).toBe('newer-optimistic');

    newer.resolve();
    await newerDone;
    await flush();
    expect(fetched).toBe(1);
    expect(queryClient.getQueryData(key)).toBe('server');
  });
});

describe('createOptimisticMutation', () => {
  it('declares meta.affects and reconciles once the overlapping mutations settle', async () => {
    const h = await loaded();
    const before = h.fetches();
    const gate = deferred();

    const options = createOptimisticMutation<void, string>(h.queryClient, {
      queryKey: LIST_KEY,
      mutationFn: () => gate.promise,
      optimisticUpdate: (current, target) =>
        Array.isArray(current) ? current.filter((item) => item !== target) : undefined,
    });
    expect(options.meta.affects).toEqual([LIST_KEY]);

    const helperDelete = new MutationObserver(h.queryClient, options).mutate('c');
    const deleteA = h.deleteItem('a');
    await flush();

    gate.resolve();
    await helperDelete;
    await flush();
    expect(h.fetches()).toBe(before);

    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(before + 1);
  });
});

describe('createQueryClient: reconnect refetches', () => {
  it('refetches on reconnect when idle, and skips it while an overlapping mutation is pending', async () => {
    const queryClient = createQueryClient();
    // Mounting subscribes the client to the online manager.
    queryClient.mount();
    cleanups.push(() => queryClient.unmount());
    const h = await loaded(queryClient);

    // Idle control: a stale query must refetch on reconnect.
    await queryClient.invalidateQueries({ queryKey: LIST_KEY, refetchType: 'none' });
    let before = h.fetches();
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await flush();
    expect(h.fetches()).toBe(before + 1);

    // Pending mutation: the same reconnect is skipped.
    await queryClient.invalidateQueries({ queryKey: LIST_KEY, refetchType: 'none' });
    before = h.fetches();
    const deleteA = h.deleteItem('a');
    await flush();
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await flush();
    expect(h.fetches()).toBe(before);
    expect(h.notifications.at(-1)).toEqual(['b', 'c']);

    h.resolve('a');
    await deleteA;
    await flush();
    expect(h.fetches()).toBe(before + 1);
    expect(h.notifications.at(-1)).toEqual(['b', 'c']);
  });
});

describe('createQueryClient: mount refetches (S2)', () => {
  it('runs a skipped stale mount refetch once the overlapping mutation settles', async () => {
    const h = await loaded();
    const DETAIL_KEY = [...ROOT, 'detail'] as const;
    let detailFetches = 0;
    const detailOptions = {
      queryKey: DETAIL_KEY,
      queryFn: async () => {
        detailFetches += 1;
        return `detail-${detailFetches}`;
      },
      staleTime: 0,
    };
    // Cached but stale detail data, with no observer yet.
    h.queryClient.setQueryData(DETAIL_KEY, 'cached');
    await h.queryClient.invalidateQueries({ queryKey: DETAIL_KEY, refetchType: 'none' });

    // The delete declares the whole family but settles only the list.
    const deleteA = h.deleteItem('a', [ROOT]);
    await flush();
    cleanups.push(new QueryObserver(h.queryClient, detailOptions).subscribe(() => undefined));
    await flush();
    expect(detailFetches).toBe(0);

    h.resolve('a');
    await deleteA;
    await flush();
    expect(detailFetches).toBe(1);
  });

  it('does not queue a refetch for fresh data skipped on mount', async () => {
    const h = await loaded();
    const DETAIL_KEY = [...ROOT, 'detail'] as const;
    let detailFetches = 0;
    h.queryClient.setQueryData(DETAIL_KEY, 'fresh');
    const deleteA = h.deleteItem('a', [ROOT]);
    await flush();
    cleanups.push(
      new QueryObserver(h.queryClient, {
        queryKey: DETAIL_KEY,
        queryFn: async () => {
          detailFetches += 1;
          return 'refetched';
        },
        staleTime: Number.POSITIVE_INFINITY,
      }).subscribe(() => undefined)
    );
    h.resolve('a');
    await deleteA;
    await flush();
    expect(detailFetches).toBe(0);
  });
});
