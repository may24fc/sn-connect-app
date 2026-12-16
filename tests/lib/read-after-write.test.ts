import { readAfterWrite } from '@/lib/read-after-write';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

const KEY = ['grants'];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('readAfterWrite', () => {
  it('resolves true and installs the data when its own read succeeds', async () => {
    const client = new QueryClient();
    expect(await readAfterWrite(client, KEY, async () => ['alex'])).toBe(true);
    expect(client.getQueryData(KEY)).toEqual(['alex']);
  });

  it('resolves false when its own read fails, even right after a successful one', async () => {
    const client = new QueryClient();
    client.setQueryData(KEY, ['older']);
    expect(
      await readAfterWrite(client, KEY, async () => {
        throw new Error('offline');
      })
    ).toBe(false);
    expect(client.getQueryData(KEY)).toEqual(['older']);
  });

  it('lets a read already in flight finish, then reads again: it never cancels it or counts it', async () => {
    const client = new QueryClient();
    const first = deferred<Array<string>>();
    const second = deferred<Array<string>>();
    const queryFn = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    // A read that started before the write committed (for example another write's read).
    const background = client.fetchQuery({ queryKey: KEY, queryFn, staleTime: 0 });
    let settled = false;
    const mine = readAfterWrite(client, KEY, queryFn).then((value) => {
      settled = true;
      return value;
    });

    await Promise.resolve();
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    first.resolve(['before-write']);
    await background;
    // It waited for the earlier read, but did not settle on it: it starts its own.
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    expect(settled).toBe(false);

    second.resolve(['after-write']);
    expect(await mine).toBe(true);
    expect(client.getQueryData(KEY)).toEqual(['after-write']);
  });

  it('survives the read in flight being cancelled or failing', async () => {
    const client = new QueryClient();
    const first = deferred<Array<string>>();
    const queryFn = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(['fresh']);
    void client
      .fetchQuery({ queryKey: KEY, queryFn, staleTime: 0, retry: false })
      .catch(() => undefined);
    const mine = readAfterWrite(client, KEY, queryFn);
    first.reject(new Error('boom'));
    expect(await mine).toBe(true);
    expect(client.getQueryData(KEY)).toEqual(['fresh']);
  });
});
