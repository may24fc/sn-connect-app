import type { QueryClient, QueryKey } from '@tanstack/react-query';

/**
 * Reads a query so that the read is guaranteed to start after the caller's write committed.
 * Resolves true only if THAT read succeeded.
 *
 * A server-confirmed write must keep its row pending until the list shows the change. Two
 * shortcuts break that when writes overlap: cancelling the read in flight (the first write then
 * leaves pending before any read has landed) and joining it (it may have started before this
 * write committed, so it can miss it). So an in-flight read is allowed to finish, untouched, and
 * a fresh one is started after it. Callers that arrive while that fresh read runs join it, which
 * is correct: it started after their writes too.
 */
export async function readAfterWrite(
  client: QueryClient,
  queryKey: QueryKey,
  queryFn: () => Promise<unknown>
): Promise<boolean> {
  const inFlight = client.getQueryCache().find({ queryKey, exact: true });
  if (inFlight?.state.fetchStatus === 'fetching') {
    await inFlight.promise?.catch(() => undefined);
  }
  try {
    await client.fetchQuery({ queryKey, queryFn, staleTime: 0, retry: false });
    return true;
  } catch {
    return false;
  }
}
