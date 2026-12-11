import { queryKeys } from '@/lib/query-keys';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { Conversation } from './chatTypes';
import {
  type ConversationListHooks,
  conversationListQueryFn,
  deleteMutationOptions,
  isConversationListMutating,
  renameMutationOptions,
  sortConversations,
} from './conversationListMutations';
import { SessionChangedError, createSessionGuard } from './sessionGuard';

const row = (id: string, updatedAt: string, title = `Title ${id}`): Conversation => ({
  id,
  context: 'unified',
  title,
  updatedAt,
});

const A = row('a', '2026-01-03T00:00:00.000Z');
const B = row('b', '2026-01-02T00:00:00.000Z');
const C = row('c', '2026-01-01T00:00:00.000Z');

type Held = { url: string; init: RequestInit | undefined; settle: (ok: boolean) => void };

function setup(userId = 'user-1', rows: Conversation[] = [A, B, C]) {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const listKey = queryKeys.unifiedChat.conversations(userId);
  queryClient.setQueryData(listKey, rows);
  const held: Held[] = [];
  const fetchImpl = vi.fn(
    (url: string, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        held.push({ url, init, settle: (ok) => resolve({ ok } as Response) });
      })
  ) as unknown as typeof fetch;
  const hooks: ConversationListHooks = {
    isCurrentUser: vi.fn(() => true),
    setRenaming: vi.fn(),
    setDeleting: vi.fn(),
    onTitleChanged: vi.fn(),
    onDeleted: vi.fn(),
    onError: vi.fn(),
  };
  const deps = {
    queryClient,
    userId,
    pathFor: (conversation: Conversation) => `/api/conv/${conversation.id}`,
    hooks,
    fetchImpl,
  };
  const list = () => queryClient.getQueryData<Conversation[]>(listKey);
  const ids = () => list()?.map((item) => item.id);
  const remove = (conversation: Conversation) =>
    new MutationObserver(queryClient, deleteMutationOptions(deps)).mutate(conversation);
  const rename = (conversation: Conversation, title: string) =>
    new MutationObserver(queryClient, renameMutationOptions(deps)).mutate({ conversation, title });
  const waitForRequests = (count: number) => vi.waitFor(() => expect(held).toHaveLength(count));
  return {
    queryClient,
    listKey,
    held,
    hooks,
    list,
    ids,
    remove,
    rename,
    waitForRequests,
    deps,
  };
}

describe('delete rollback', () => {
  it('restores two failed deletes in their stable order, in either failure order', async () => {
    const { held, ids, remove, waitForRequests } = setup();
    const first = remove(B).catch(() => undefined);
    const second = remove(A).catch(() => undefined);
    await waitForRequests(2);
    expect(ids()).toEqual(['c']);

    // B fails first, then A: neither may be restored by a remembered index.
    held[0]?.settle(false);
    await first;
    expect(ids()).toEqual(['b', 'c']);
    held[1]?.settle(false);
    await second;
    expect(ids()).toEqual(['a', 'b', 'c']);
  });

  it('restores correctly when the later delete fails first', async () => {
    const { held, ids, remove, waitForRequests } = setup();
    const first = remove(B).catch(() => undefined);
    const second = remove(A).catch(() => undefined);
    await waitForRequests(2);
    held[1]?.settle(false);
    await second;
    expect(ids()).toEqual(['a', 'c']);
    held[0]?.settle(false);
    await first;
    expect(ids()).toEqual(['a', 'b', 'c']);
  });

  it('keeps a successful delete removed while another delete rolls back', async () => {
    const { held, ids, remove, waitForRequests } = setup();
    const first = remove(B);
    const second = remove(A).catch(() => undefined);
    await waitForRequests(2);
    held[0]?.settle(true);
    await first;
    held[1]?.settle(false);
    await second;
    expect(ids()).toEqual(['a', 'c']);
  });

  it('restores the original title when rename and delete of one row both fail (rename first)', async () => {
    const { held, list, remove, rename, waitForRequests } = setup();
    const renamed = rename(A, 'Renamed').catch(() => undefined);
    await waitForRequests(1);
    expect(list()?.find((item) => item.id === 'a')?.title).toBe('Renamed');
    const deleted = remove(A).catch(() => undefined);
    await waitForRequests(2);
    expect(list()?.some((item) => item.id === 'a')).toBe(false);

    held[0]?.settle(false);
    await renamed;
    held[1]?.settle(false);
    await deleted;
    expect(list()?.find((item) => item.id === 'a')?.title).toBe(A.title);
  });

  it('restores the original title when rename and delete of one row both fail (delete first)', async () => {
    const { held, list, ids, remove, rename, waitForRequests } = setup();
    const renamed = rename(A, 'Renamed').catch(() => undefined);
    await waitForRequests(1);
    const deleted = remove(A).catch(() => undefined);
    await waitForRequests(2);

    held[1]?.settle(false);
    await deleted;
    expect(ids()).toEqual(['a', 'b', 'c']);
    held[0]?.settle(false);
    await renamed;
    expect(list()?.find((item) => item.id === 'a')?.title).toBe(A.title);
  });

  it('keeps the new title when the rename succeeds but the delete fails', async () => {
    const { held, list, remove, rename, waitForRequests } = setup();
    const renamed = rename(A, 'Renamed');
    await waitForRequests(1);
    const deleted = remove(A).catch(() => undefined);
    await waitForRequests(2);
    held[0]?.settle(true);
    await renamed;
    held[1]?.settle(false);
    await deleted;
    expect(list()?.find((item) => item.id === 'a')?.title).toBe('Renamed');
  });
});

describe('list refresh after the last mutation', () => {
  it('invalidates once, only after the last in-flight mutation settles', async () => {
    const { queryClient, held, remove, waitForRequests, listKey } = setup();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const first = remove(B);
    const second = remove(A);
    await waitForRequests(2);

    held[1]?.settle(true);
    await second;
    expect(invalidate).not.toHaveBeenCalled();

    held[0]?.settle(true);
    await first;
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: listKey });
  });

  it('reports in-flight list mutations per user', async () => {
    const { queryClient, held, remove, waitForRequests } = setup('user-1');
    const pending = remove(A);
    await waitForRequests(1);
    expect(isConversationListMutating(queryClient, 'user-1')).toBe(true);
    expect(isConversationListMutating(queryClient, 'user-2')).toBe(false);
    held[0]?.settle(true);
    await pending;
    expect(isConversationListMutating(queryClient, 'user-1')).toBe(false);
  });
});

describe('delete success and account changes', () => {
  it('removes the deleted thread messages from the cache and tells the screen', async () => {
    const { queryClient, held, hooks, remove, waitForRequests } = setup();
    const messagesKey = queryKeys.unifiedChat.messages('user-1', 'unified', 'a');
    queryClient.setQueryData(messagesKey, { messages: [], generation: 0 });
    const done = remove(A);
    await waitForRequests(1);
    held[0]?.settle(true);
    await done;
    expect(queryClient.getQueryData(messagesKey)).toBeUndefined();
    expect(hooks.onDeleted).toHaveBeenCalledWith(A);
  });

  it('does not touch the screen once another account is current', async () => {
    const { held, hooks, remove, waitForRequests } = setup();
    vi.mocked(hooks.isCurrentUser).mockReturnValue(false);
    const done = remove(A);
    await waitForRequests(1);
    held[0]?.settle(true);
    await done;
    expect(hooks.onDeleted).not.toHaveBeenCalled();
    expect(hooks.setDeleting).not.toHaveBeenCalled();
    expect(hooks.onError).not.toHaveBeenCalled();
  });

  it("never changes another user's list", async () => {
    const { queryClient, held, remove, waitForRequests } = setup('user-1');
    const otherKey = queryKeys.unifiedChat.conversations('user-2');
    queryClient.setQueryData(otherKey, [A, B]);
    const done = remove(A);
    await waitForRequests(1);
    held[0]?.settle(true);
    await done;
    expect(queryClient.getQueryData<Conversation[]>(otherKey)?.map((item) => item.id)).toEqual([
      'a',
      'b',
    ]);
  });
});

describe('list order', () => {
  it('orders ties on updatedAt by id, the same order a rollback uses', () => {
    const tieA = row('a', '2026-01-05T00:00:00.000Z');
    const tieB = row('b', '2026-01-05T00:00:00.000Z');
    const older = row('z', '2026-01-01T00:00:00.000Z');
    expect(sortConversations([older, tieB, tieA]).map((item) => item.id)).toEqual(['a', 'b', 'z']);
    expect(sortConversations([tieA, older, tieB]).map((item) => item.id)).toEqual(['a', 'b', 'z']);
  });

  it('does not change the cached array it is given', () => {
    const input = [C, A, B];
    sortConversations(input);
    expect(input.map((item) => item.id)).toEqual(['c', 'a', 'b']);
  });
});

describe('session guard on the list read', () => {
  const listFetch = (ownerId: unknown) =>
    vi.fn(
      async () => ({ ok: true, json: async () => ({ data: [A], ownerId }) }) as Response
    ) as unknown as typeof fetch;
  const signal = new AbortController().signal;

  it("rejects another account's list even when the session checks agree", async () => {
    // Session reads as user-1 before the request, but the server authenticated user-2.
    const guard = createSessionGuard('user-1', async () => 'user-1');
    await expect(
      conversationListQueryFn(guard, listFetch('user-2'))({ signal })
    ).rejects.toBeInstanceOf(SessionChangedError);
  });

  it('rejects a list that carries no owner', async () => {
    const guard = createSessionGuard('user-1', async () => 'user-1');
    await expect(
      conversationListQueryFn(guard, listFetch(undefined))({ signal })
    ).rejects.toBeInstanceOf(SessionChangedError);
  });

  it('does not send the request when the session already changed', async () => {
    const fetchImpl = listFetch('user-1');
    const guard = createSessionGuard('user-1', async () => 'user-2');
    await expect(conversationListQueryFn(guard, fetchImpl)({ signal })).rejects.toBeInstanceOf(
      SessionChangedError
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns the rows when the owner is the user', async () => {
    const guard = createSessionGuard('user-1', async () => 'user-1');
    expect(await conversationListQueryFn(guard, listFetch('user-1'))({ signal })).toEqual([A]);
  });
});
