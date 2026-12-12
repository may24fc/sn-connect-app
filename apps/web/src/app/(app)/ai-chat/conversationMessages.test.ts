import { queryKeys } from '@/lib/query-keys';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { Conversation, Message } from './chatTypes';
import {
  FetchGeneration,
  type FetchedMessages,
  MAX_HISTORY_PAGES,
  coversTurn,
  messageGenerations,
  messagesQueryFn,
  refetchAfterSave,
  removeAllBsbMessages,
  removeMessagesIfBsb,
} from './conversationMessages';
import { SessionChangedError, createSessionGuard } from './sessionGuard';

const conversation: Conversation = {
  id: 'c1',
  context: 'knowledge',
  title: 'Leave policy',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

type Deferred = { resolve: (rows: unknown[], ownerId?: unknown) => void };

/** A fetch whose every call is held until the test releases it. */
function heldFetch() {
  const calls: Deferred[] = [];
  const fetchImpl = vi.fn(
    (_url: string, _init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        calls.push({
          resolve: (rows, ownerId = 'user-1') =>
            resolve({
              ok: true,
              json: async () => ({ data: { messages: rows }, ownerId }),
            } as Response),
        });
      })
  ) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const turn = (id: string, role: 'user' | 'assistant') => ({ id, role, content: id });

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const generations = new FetchGeneration();
  const { fetchImpl, calls } = heldFetch();
  const key = queryKeys.unifiedChat.messages('user-1', conversation.context, conversation.id);
  const options = {
    queryKey: key,
    queryFn: messagesQueryFn(conversation, generations, fetchImpl),
    staleTime: 0,
  };
  // A subscribed observer keeps the query active, like the mounted chat screen does; without one
  // the query client treats the query as disabled and would not refetch it.
  const observer = new QueryObserver(queryClient, options);
  const subscribe = () => {
    observer.subscribe(() => undefined);
  };
  const cached = () => queryClient.getQueryData<FetchedMessages>(key);
  return { queryClient, generations, calls, key, subscribe, cached };
}

describe('coversTurn', () => {
  it('only data from a read that started at or after the save covers the turn', () => {
    expect(coversTurn(null, 3)).toBe(false);
    expect(coversTurn(2, null)).toBe(false);
    expect(coversTurn(2, 1)).toBe(false);
    expect(coversTurn(2, 2)).toBe(true);
    expect(coversTurn(2, 3)).toBe(true);
  });
});

describe('held first read plus a second send', () => {
  it('never lets an older read drop a newer local turn', async () => {
    const { queryClient, generations, calls, key, subscribe, cached } = setup();

    // The first history read starts (generation 0) and is held.
    subscribe();
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    // Send 1 finishes: the generation is bumped, the held read is cancelled and a new read starts.
    const turn1Generation = generations.current() + 1;
    const save1 = refetchAfterSave(queryClient, key, generations);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(turn1Generation).toBe(1);
    let pendingGeneration: number | null = turn1Generation;

    // The first read finally answers with only the old rows. It started before the save.
    calls[0]?.resolve([turn('u0', 'user'), turn('a0', 'assistant')]);
    await Promise.resolve();
    expect(coversTurn(pendingGeneration, cached()?.generation ?? null)).toBe(false);

    // Send 2 finishes before the second read answers: a newer save replaces the local turn marker.
    generations.bump();
    pendingGeneration = generations.current();
    const save2 = refetchAfterSave(queryClient, key, generations);
    await vi.waitFor(() => expect(calls).toHaveLength(3));

    // The second read (started under generation 1) answers late with turn 1 only.
    calls[1]?.resolve([
      turn('u0', 'user'),
      turn('a0', 'assistant'),
      turn('u1', 'user'),
      turn('a1', 'assistant'),
    ]);
    expect(coversTurn(pendingGeneration, cached()?.generation ?? null)).toBe(false);

    // Only the read that started after send 2 may drop the local turns, and it carries them.
    calls[2]?.resolve([
      turn('u0', 'user'),
      turn('a0', 'assistant'),
      turn('u1', 'user'),
      turn('a1', 'assistant'),
      turn('u2', 'user'),
      turn('a2', 'assistant'),
    ]);
    await Promise.all([save1, save2]);
    const data = cached();
    expect(coversTurn(pendingGeneration, data?.generation ?? null)).toBe(true);
    expect(data?.messages.map((message) => message.id)).toEqual([
      'u0',
      'a0',
      'u1',
      'a1',
      'u2',
      'a2',
    ]);
  });

  it('does not write the streamed answer to the cache before the server confirms it', async () => {
    const { queryClient, generations, calls, key, subscribe, cached } = setup();
    subscribe();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]?.resolve([]);
    await vi.waitFor(() => expect(cached()).toBeDefined());
    const save = refetchAfterSave(queryClient, key, generations);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    // Until the server answers, the cache still holds the pre-send rows (no streamed text).
    expect(cached()?.messages).toEqual([]);
    calls[1]?.resolve([turn('u1', 'user'), turn('a1', 'assistant')]);
    await save;
    expect(cached()?.generation).toBe(1);
    expect(cached()?.messages).toHaveLength(2);
  });
});

describe('Business Second Brain purge', () => {
  const bsbMessage: Message = { id: 'm1', role: 'assistant', content: 'x', context: 'bsb' };
  const plainMessage: Message = { id: 'm2', role: 'assistant', content: 'y', context: 'knowledge' };
  const citedMessage: Message = {
    id: 'm3',
    role: 'assistant',
    content: 'z',
    citations: [{ id: 1, sourceName: 's', exactQuote: 'q', context: 'bsb' }],
  };

  const seed = (qc: QueryClient, userId: string, id: string, messages: Message[]) => {
    const key = queryKeys.unifiedChat.messages(userId, 'unified', id);
    qc.setQueryData<FetchedMessages>(key, { messages, generation: 0 });
    return key;
  };

  it('removes a thread with BSB content when it is left, and keeps other threads', () => {
    const qc = new QueryClient();
    const bsb = seed(qc, 'u1', 'a', [bsbMessage]);
    const cited = seed(qc, 'u1', 'b', [citedMessage]);
    const plain = seed(qc, 'u1', 'c', [plainMessage]);
    removeMessagesIfBsb(qc, bsb);
    removeMessagesIfBsb(qc, cited);
    removeMessagesIfBsb(qc, plain);
    expect(qc.getQueryData(bsb)).toBeUndefined();
    expect(qc.getQueryData(cited)).toBeUndefined();
    expect(qc.getQueryData(plain)).toBeDefined();
  });

  it('removes a thread whose answer used meeting notes without citing one (catalog reply)', () => {
    const qc = new QueryClient();
    const uncited: Message = {
      id: 'm4',
      role: 'assistant',
      content: 'These notes exist: one, two.',
      v2: true,
      sources: [],
      validCitations: [],
      usesBsb: true,
    };
    const key = seed(qc, 'u1', 'd', [uncited]);
    const other = seed(qc, 'u1', 'e', [{ ...uncited, usesBsb: false }]);
    removeMessagesIfBsb(qc, key);
    removeMessagesIfBsb(qc, other);
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(qc.getQueryData(other)).toBeDefined();
    const again = seed(qc, 'u1', 'f', [uncited]);
    removeAllBsbMessages(qc, 'u1');
    expect(qc.getQueryData(again)).toBeUndefined();
  });

  it("removes only the signed-in user's BSB threads on unmount", () => {
    const qc = new QueryClient();
    const mine = seed(qc, 'u1', 'a', [bsbMessage]);
    const mineKept = seed(qc, 'u1', 'b', [plainMessage]);
    const theirs = seed(qc, 'u2', 'a', [bsbMessage]);
    removeAllBsbMessages(qc, 'u1');
    expect(qc.getQueryData(mine)).toBeUndefined();
    expect(qc.getQueryData(mineKept)).toBeDefined();
    expect(qc.getQueryData(theirs)).toBeDefined();
  });
});

describe('user-scoped keys', () => {
  it('give two accounts different cache entries for the same conversation', () => {
    expect(queryKeys.unifiedChat.messages('u1', 'unified', 'a')).not.toEqual(
      queryKeys.unifiedChat.messages('u2', 'unified', 'a')
    );
    expect(queryKeys.unifiedChat.conversations('u1')).not.toEqual(
      queryKeys.unifiedChat.conversations('u2')
    );
  });
});

describe('remounting the chat screen', () => {
  it('a new mount can never be covered by a generation cached by an older mount', async () => {
    const queryClient = new QueryClient();
    const key = queryKeys.unifiedChat.messages('user-1', conversation.context, conversation.id);
    // First mount: two saves leave the cache holding data from generation 2 (kept up to 5 minutes).
    messageGenerations.bump();
    const cachedGeneration = messageGenerations.bump();
    queryClient.setQueryData<FetchedMessages>(key, { messages: [], generation: cachedGeneration });

    // The screen unmounts and mounts again. The counter is module-scoped, so it keeps counting.
    const firstSaveOfNewMount = messageGenerations.bump();
    expect(firstSaveOfNewMount).toBeGreaterThan(cachedGeneration);
    const cached = queryClient.getQueryData<FetchedMessages>(key);
    expect(coversTurn(firstSaveOfNewMount, cached?.generation ?? null)).toBe(false);

    // The bug this guards against: a counter that restarts per mount hands out 1, which the
    // cached generation 2 would "cover", dropping the new turn.
    const restarted = new FetchGeneration();
    expect(coversTurn(restarted.bump(), cached?.generation ?? null)).toBe(true);
  });
});

describe('Business Second Brain thread picked again while open', () => {
  it('drops the cached excerpt and re-reads behind an empty (loading) result', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const generations = new FetchGeneration();
    const { fetchImpl, calls } = heldFetch();
    const key = queryKeys.unifiedChat.messages('user-1', conversation.context, conversation.id);
    const options = {
      queryKey: key,
      queryFn: messagesQueryFn(conversation, generations, fetchImpl),
      staleTime: 0,
    };
    const observer = new QueryObserver(queryClient, options);
    observer.subscribe(() => undefined);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]?.resolve([{ id: 'b1', role: 'assistant', content: 'BSB excerpt', context: 'bsb' }]);
    await vi.waitFor(() => expect(observer.getCurrentResult().data?.messages).toHaveLength(1));

    // Same steps as picking the open thread again: purge, then the next render re-applies options.
    expect(removeMessagesIfBsb(queryClient, key)).toBe(true);
    observer.setOptions(options);
    expect(observer.getCurrentResult().data).toBeUndefined();
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    // A failed recheck must not bring the excerpt back either.
    calls[1]?.resolve([]);
    await vi.waitFor(() => expect(observer.getCurrentResult().data?.messages).toEqual([]));
  });

  it('keeps a non-BSB thread cached', () => {
    const queryClient = new QueryClient();
    const key = queryKeys.unifiedChat.messages('user-1', 'knowledge', 'x');
    queryClient.setQueryData<FetchedMessages>(key, {
      messages: [{ id: 'm', role: 'assistant', content: 'plain', context: 'knowledge' }],
      generation: 0,
    });
    expect(removeMessagesIfBsb(queryClient, key)).toBe(false);
    expect(queryClient.getQueryData(key)).toBeDefined();
  });
});

describe('session guard on the messages read', () => {
  const readerFor = (...ids: Array<string | null | undefined>) => {
    const queue = [...ids];
    return vi.fn(async () => queue.shift());
  };
  const read = (guard: ReturnType<typeof createSessionGuard>, fetchImpl: typeof fetch) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = queryKeys.unifiedChat.messages('user-1', conversation.context, conversation.id);
    const result = queryClient
      .fetchQuery({
        queryKey: key,
        queryFn: messagesQueryFn(conversation, new FetchGeneration(), fetchImpl, guard),
      })
      .catch((error: unknown) => error);
    return { queryClient, key, result };
  };

  it('rejects a response computed for another account even when the session checks agree', async () => {
    // The browser session reads as user-1 before the request (and would again afterwards: it
    // changed to user-2 and back mid-flight), yet the server authenticated user-2 for the request.
    const { fetchImpl, calls } = heldFetch();
    const { queryClient, key, result } = read(
      createSessionGuard('user-1', readerFor('user-1', 'user-1')),
      fetchImpl
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]?.resolve([turn('u1', 'user')], 'user-2');
    expect(await result).toBeInstanceOf(SessionChangedError);
    expect(queryClient.getQueryData(key)).toBeUndefined();
  });

  it('rejects a response that carries no owner', async () => {
    const noOwner = vi.fn(
      async () => ({ ok: true, json: async () => ({ data: { messages: [] } }) }) as Response
    ) as unknown as typeof fetch;
    const { queryClient, key, result } = read(
      createSessionGuard('user-1', readerFor('user-1')),
      noOwner
    );
    expect(await result).toBeInstanceOf(SessionChangedError);
    expect(queryClient.getQueryData(key)).toBeUndefined();
  });

  it('does not even send the request when the session already changed', async () => {
    const { fetchImpl, calls } = heldFetch();
    const { result } = read(createSessionGuard('user-1', readerFor('user-2')), fetchImpl);
    expect(await result).toBeInstanceOf(SessionChangedError);
    expect(calls).toHaveLength(0);
  });

  it('passes data through when the owner is the user, whether or not the session can be read', async () => {
    for (const reader of [readerFor('user-1'), readerFor(undefined)]) {
      const { fetchImpl, calls } = heldFetch();
      const run = messagesQueryFn(
        conversation,
        new FetchGeneration(),
        fetchImpl,
        createSessionGuard('user-1', reader)
      )({ signal: new AbortController().signal });
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      calls[0]?.resolve([turn('u1', 'user')]);
      expect((await run).messages).toHaveLength(1);
    }
  });
});

describe('paged unified history', () => {
  const unified: Conversation = {
    id: 'u1',
    context: 'unified',
    title: 'Long thread',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const cursorOf = (createdAt: string, id: string) => btoa(JSON.stringify({ c: createdAt, i: id }));

  /** A fake of the reload route: newest page first, `(created_at, id)` order, opaque cursor. */
  function serverOf(turns: Array<{ id: string; createdAt: string }>, limit = 50) {
    const ordered = [...turns].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
    );
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      const before = new URL(url, 'http://x').searchParams.get('before');
      let upper = ordered.length;
      if (before) {
        const cursor = JSON.parse(atob(before)) as { c: string; i: string };
        upper = ordered.findIndex((turn) => turn.createdAt === cursor.c && turn.id === cursor.i);
      }
      const start = Math.max(0, upper - limit);
      const page = ordered.slice(start, upper);
      const oldest = page[0];
      const messages = page.flatMap((turn) => [
        { id: `${turn.id}:question`, role: 'user', content: `Q ${turn.id}` },
        { id: `${turn.id}:answer`, role: 'assistant', content: `A ${turn.id}` },
      ]);
      return {
        ok: true,
        json: async () => ({
          data: {
            messages,
            nextCursor: start > 0 && oldest ? cursorOf(oldest.createdAt, oldest.id) : null,
          },
          ownerId: 'user-1',
        }),
      } as Response;
    }) as unknown as typeof fetch;
    return { fetchImpl, urls };
  }

  const read = (fetchImpl: typeof fetch) =>
    messagesQueryFn(
      unified,
      new FetchGeneration(),
      fetchImpl
    )({ signal: new AbortController().signal });

  it('loads every page of a 51-turn thread, oldest first, with one extra request', async () => {
    const turns = Array.from({ length: 51 }, (_, index) => ({
      id: `t${String(index).padStart(2, '0')}`,
      createdAt: `2026-01-01T00:${String(index).padStart(2, '0')}:00.000Z`,
    }));
    const { fetchImpl, urls } = serverOf(turns);
    const { messages, hasEarlier } = await read(fetchImpl);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('before=');
    expect(messages).toHaveLength(102);
    expect(messages[0]?.id).toBe('t00:question');
    expect(messages[101]?.id).toBe('t50:answer');
    expect(hasEarlier).toBeUndefined();
  });

  it('keeps every turn and the server order across a timestamp tie at the page boundary', async () => {
    // Three turns share one timestamp; the page boundary falls inside the tie.
    const same = '2026-01-01T00:00:00.000Z';
    const turns = [
      { id: 'a', createdAt: '2025-12-31T00:00:00.000Z' },
      { id: 'b', createdAt: same },
      { id: 'c', createdAt: same },
      { id: 'd', createdAt: same },
      { id: 'e', createdAt: '2026-01-02T00:00:00.000Z' },
    ];
    const { fetchImpl, urls } = serverOf(turns, 2);
    const { messages } = await read(fetchImpl);
    expect(urls).toHaveLength(3);
    expect(messages.filter((item) => item.role === 'user').map((item) => item.id)).toEqual([
      'a:question',
      'b:question',
      'c:question',
      'd:question',
      'e:question',
    ]);
  });

  it('stops when the cursor does not move, and drops a repeated message', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return {
        ok: true,
        json: async () => ({
          data: { messages: [{ id: 'same', role: 'user', content: 'q' }], nextCursor: 'stuck' },
          ownerId: 'user-1',
        }),
      } as Response;
    }) as unknown as typeof fetch;
    const { messages } = await read(fetchImpl);
    expect(calls).toHaveLength(2);
    expect(messages).toHaveLength(1);
  });

  it('caps the pages one read follows and says earlier history is not loaded', async () => {
    let page = 0;
    const fetchImpl = (async () => {
      page += 1;
      return {
        ok: true,
        json: async () => ({
          data: {
            messages: [{ id: `m${page}`, role: 'user', content: 'q' }],
            nextCursor: `cursor-${page}`,
          },
          ownerId: 'user-1',
        }),
      } as Response;
    }) as unknown as typeof fetch;
    const { messages, hasEarlier } = await read(fetchImpl);
    expect(page).toBe(MAX_HISTORY_PAGES);
    expect(messages).toHaveLength(MAX_HISTORY_PAGES);
    expect(hasEarlier).toBe(true);
  });

  it('fails the whole read if a later page belongs to another account', async () => {
    let page = 0;
    const fetchImpl = (async () => {
      page += 1;
      return {
        ok: true,
        json: async () => ({
          data: {
            messages: [{ id: `m${page}`, role: 'user', content: 'q' }],
            nextCursor: page === 1 ? 'c' : null,
          },
          ownerId: page === 1 ? 'user-1' : 'user-2',
        }),
      } as Response;
    }) as unknown as typeof fetch;
    const guard = createSessionGuard('user-1', async () => undefined);
    await expect(
      messagesQueryFn(
        unified,
        new FetchGeneration(),
        fetchImpl,
        guard
      )({ signal: new AbortController().signal })
    ).rejects.toBeInstanceOf(SessionChangedError);
  });

  it('fails the read, instead of showing a partial thread, when a later page fails', async () => {
    let page = 0;
    const fetchImpl = (async () => {
      page += 1;
      if (page === 2) return { ok: false, json: async () => ({}) } as Response;
      return {
        ok: true,
        json: async () => ({ data: { messages: [], nextCursor: 'c' }, ownerId: 'user-1' }),
      } as Response;
    }) as unknown as typeof fetch;
    await expect(read(fetchImpl)).rejects.toThrow('Could not load');
  });

  it('reads a thread without a cursor (legacy contexts) with one request', async () => {
    const { fetchImpl, urls } = serverOf([{ id: 'only', createdAt: '2026-01-01T00:00:00.000Z' }]);
    const { messages } = await read(fetchImpl);
    expect(urls).toHaveLength(1);
    expect(messages).toHaveLength(2);
  });
});
