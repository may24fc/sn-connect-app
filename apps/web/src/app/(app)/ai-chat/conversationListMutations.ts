import { queryKeys } from '@/lib/query-keys';
import type { QueryClient } from '@tanstack/react-query';

/**
 * Concurrent optimistic mutations on the conversation list (rename, delete).
 *
 * Why: a refetch that was computed before a later DELETE committed would put that conversation
 * back on screen. So every list mutation shares one `mutationKey`, and the list is refetched only
 * when the last in-flight mutation settles, after every change has reached the server.
 *
 * TEMPORARY LOCAL COPY. `fix/optimistic-concurrent-mutations` adds the shared helper in
 * `apps/web/src/lib/mutation-helpers.ts`; switch these functions to it once both branches merge.
 */
export const conversationListMutationKey = queryKeys.unifiedChat.conversationMutations();

/** True while any rename or delete on the conversation list is still in flight. */
export function isConversationListMutating(queryClient: QueryClient): boolean {
  return queryClient.isMutating({ mutationKey: conversationListMutationKey }) > 0;
}

/**
 * Call from a list mutation's `onSettled`. The settling mutation still counts as in flight, so
 * `=== 1` means it is the last one. Fire and forget: awaiting the refetch would keep this mutation
 * "in flight" and make a mutation that settles meanwhile skip its own invalidation.
 */
export function invalidateConversationListIfLastMutation(queryClient: QueryClient): void {
  if (queryClient.isMutating({ mutationKey: conversationListMutationKey }) === 1) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.unifiedChat.conversations() });
  }
}

/** Refresh the list from outside a list mutation (for example after a chat turn is saved). */
export function refreshConversationList(queryClient: QueryClient): void {
  // A running mutation refreshes the list itself when it settles.
  if (!isConversationListMutating(queryClient)) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.unifiedChat.conversations() });
  }
}
