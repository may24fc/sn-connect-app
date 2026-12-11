import { queryKeys } from '@/lib/query-keys';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { Conversation, Message } from './chatTypes';
import {
  FetchGeneration,
  type FetchedMessages,
  coversTurn,
  messagesQueryFn,
  refetchAfterSave,
  removeAllBsbMessages,
  removeMessagesIfBsb,
} from './conversationMessages';

const conversation: Conversation = {
  id: 'c1',
  context: 'knowledge',
  title: 'Leave policy',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

type Deferred = { resolve: (rows: unknown[]) => void };

/** A fetch whose every call is held until the test releases it. */
function heldFetch() {
  const calls: Deferred[] = [];
  const fetchImpl = vi.fn(
    (_url: string, _init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        calls.push({
          resolve: (rows) =>
            resolve({ ok: true, json: async () => ({ data: { messages: rows } }) } as Response),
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
