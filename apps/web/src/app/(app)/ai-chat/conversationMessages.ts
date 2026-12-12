import { queryKeys } from '@/lib/query-keys';
import type { QueryClient } from '@tanstack/react-query';
import { type Conversation, type Message, hasBsbContent, parseMessage } from './chatTypes';
import { type SessionGuard, noSessionGuard } from './sessionGuard';

/**
 * The period a thread was created with (`null` fields: not set yet, it is set by the first
 * reflection question). Absent on a read means the server did not say.
 */
export type ThreadPeriod = { periodKey: string | null; monthsBack: number | null };

/**
 * Server messages tagged with the fetch generation that started the read. `hasEarlier` is set when
 * the server says the thread has more history than one reload returns (`nextCursor`, see
 * `HISTORY_LIMIT`). `period` is the thread's stored reflection period when the server sent one.
 */
export type FetchedMessages = {
  messages: Message[];
  generation: number;
  hasEarlier?: true;
  period?: ThreadPeriod;
};

/**
 * A unified thread is read in one call with the largest page the server allows, so the screen and
 * the cache always hold the thread from one response (one final access verdict, one generation, no
 * partial thread). A thread longer than this keeps only its most recent turns and says so.
 */
export const HISTORY_LIMIT = 500;

/** Messages are kept briefly for an instant switch back; every switch revalidates. */
export const MESSAGES_GC_TIME = 5 * 60 * 1000;

/**
 * Orders reads against saved turns. The counter is bumped each time a streamed turn finishes; a
 * read records the value when it starts, so data from a read that began before the save (for
 * example a first load still in flight) can never be mistaken for data that includes the turn.
 */
export class FetchGeneration {
  private value = 0;
  current(): number {
    return this.value;
  }
  bump(): number {
    this.value += 1;
    return this.value;
  }
}

/**
 * The one counter for the whole app session. It must outlive the chat screen: cached reads keep the
 * generation they started under for up to the garbage-collection time, so a counter that restarted
 * at 0 on remount could be "covered" by an older cached generation and drop a brand-new turn.
 */
export const messageGenerations = new FetchGeneration();

/** A local turn may be dropped only by data from a read that started at or after its save. */
export function coversTurn(turnGeneration: number | null, dataGeneration: number | null): boolean {
  return turnGeneration !== null && dataGeneration !== null && dataGeneration >= turnGeneration;
}

/**
 * PR4's `conversation.reflectionPeriod`: `{ periodKey, monthsBack }` once stored, `null` while it
 * is unset, and absent when the server did not say (so it must not be read as "unset").
 */
function parsePeriod(conversation: unknown): ThreadPeriod | undefined {
  if (!conversation || typeof conversation !== 'object' || !('reflectionPeriod' in conversation)) {
    return undefined;
  }
  const stored = (conversation as { reflectionPeriod?: unknown }).reflectionPeriod;
  if (stored === null) return { periodKey: null, monthsBack: null };
  if (typeof stored !== 'object' || stored === undefined) return undefined;
  const { periodKey, monthsBack } = stored as { periodKey?: unknown; monthsBack?: unknown };
  if (typeof periodKey !== 'string') return undefined;
  return { periodKey, monthsBack: typeof monthsBack === 'number' ? monthsBack : null };
}

export function messagesQueryFn(
  conversation: Conversation,
  generations: FetchGeneration,
  fetchImpl: typeof fetch = fetch,
  guard: SessionGuard = noSessionGuard
) {
  const base = `/api/ai/unified-chat/conversations/${conversation.context}/${encodeURIComponent(conversation.id)}`;
  // Only a unified thread is paged; the older routes return the whole conversation.
  const url = conversation.context === 'unified' ? `${base}?limit=${HISTORY_LIMIT}` : base;
  return async ({ signal }: { signal: AbortSignal }): Promise<FetchedMessages> => {
    const generation = generations.current();
    return guard(async () => {
      const response = await fetchImpl(url, { signal });
      if (!response.ok) throw new Error('Could not load this conversation.');
      const payload = (await response.json()) as {
        data?: { messages?: unknown[]; nextCursor?: unknown; conversation?: unknown };
        ownerId?: unknown;
      };
      const messages = (payload.data?.messages ?? [])
        .map((item) => parseMessage(item, conversation.context))
        .filter((value): value is Message => value !== null);
      const next = payload.data?.nextCursor;
      const period = parsePeriod(payload.data?.conversation);
      return {
        ownerId: payload.ownerId,
        value: {
          messages,
          generation,
          ...(typeof next === 'string' && next !== '' ? { hasEarlier: true as const } : {}),
          ...(period ? { period } : {}),
        },
      };
    });
  };
}

/**
 * After a turn is saved: bump the generation, cancel any read already in flight (a first load that
 * has no data yet would otherwise be reused by the refetch) and start a fresh read. The partial
 * answer is never written to the cache.
 */
export async function refetchAfterSave(
  queryClient: QueryClient,
  key: readonly unknown[],
  generations: FetchGeneration
): Promise<number> {
  const generation = generations.bump();
  await queryClient.cancelQueries({ queryKey: key, exact: true });
  await queryClient.refetchQueries({ queryKey: key, exact: true });
  return generation;
}

/**
 * Business Second Brain excerpts are permission-sensitive: access can be revoked while a thread is
 * cached. A thread that holds any is removed from the cache when it is left, so coming back shows
 * the skeleton and a fresh, server-redacted read instead of the old excerpt. Returns whether it
 * removed the thread, so a caller that stays on it can rebind its query.
 */
export function removeMessagesIfBsb(queryClient: QueryClient, key: readonly unknown[]): boolean {
  const cached = queryClient.getQueryData<FetchedMessages>(key);
  if (!(cached && hasBsbContent(cached.messages))) return false;
  queryClient.removeQueries({ queryKey: key, exact: true });
  return true;
}

export function removeAllBsbMessages(queryClient: QueryClient, userId: string): void {
  for (const [key, cached] of queryClient.getQueriesData<FetchedMessages>({
    queryKey: queryKeys.unifiedChat.messagesFamily(userId),
  })) {
    if (cached && hasBsbContent(cached.messages)) {
      queryClient.removeQueries({ queryKey: key, exact: true });
    }
  }
}
