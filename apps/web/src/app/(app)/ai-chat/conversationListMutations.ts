import { queryKeys } from '@/lib/query-keys';
import type { QueryClient, UseMutationOptions } from '@tanstack/react-query';
import { type Conversation, conversationKey, isSameConversation } from './chatTypes';
import { type SessionGuard, noSessionGuard } from './sessionGuard';

/**
 * Concurrent optimistic mutations on the conversation list (rename, delete).
 *
 * Why: a refetch that was computed before a later DELETE committed would put that conversation
 * back on screen. So every list mutation shares one `mutationKey`, and the list is refetched only
 * when the last in-flight mutation settles, after every change has reached the server. Every key
 * includes the signed-in user's id, so one account's list can never be read by another.
 *
 * TEMPORARY LOCAL COPY. `fix/optimistic-concurrent-mutations` adds the shared helper in
 * `apps/web/src/lib/mutation-helpers.ts`; switch the guard functions to it once both branches merge.
 */
export function conversationListMutationKey(userId: string) {
  return queryKeys.unifiedChat.conversationMutations(userId);
}

/** True while any rename or delete on the user's conversation list is still in flight. */
export function isConversationListMutating(queryClient: QueryClient, userId: string): boolean {
  return queryClient.isMutating({ mutationKey: conversationListMutationKey(userId) }) > 0;
}

/**
 * Call from a list mutation's `onSettled`. The settling mutation still counts as in flight, so
 * `=== 1` means it is the last one. Fire and forget: awaiting the refetch would keep this mutation
 * "in flight" and make a mutation that settles meanwhile skip its own invalidation.
 */
export function invalidateConversationListIfLastMutation(
  queryClient: QueryClient,
  userId: string
): void {
  if (queryClient.isMutating({ mutationKey: conversationListMutationKey(userId) }) === 1) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.unifiedChat.conversations(userId) });
  }
}

/** Refresh the list from outside a list mutation (for example after a chat turn is saved). */
export function refreshConversationList(queryClient: QueryClient, userId: string): void {
  // A running mutation refreshes the list itself when it settles.
  if (!isConversationListMutating(queryClient, userId)) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.unifiedChat.conversations(userId) });
  }
}

/** Most recently updated first, then by id: the order the list is served in. */
export function compareConversations(a: Conversation, b: Conversation): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** The list as the screen shows it: one total order, so a rollback and a server reply agree. */
export function sortConversations(items: Conversation[]): Conversation[] {
  return [...items].sort(compareConversations);
}

export function conversationListQueryFn(
  guard: SessionGuard = noSessionGuard,
  fetchImpl: typeof fetch = fetch
) {
  return async ({ signal }: { signal: AbortSignal }): Promise<Conversation[]> =>
    guard(async () => {
      const response = await fetchImpl('/api/ai/unified-chat/conversations', { signal });
      if (!response.ok) throw new Error('Could not load conversation history.');
      const payload = (await response.json()) as { data?: Conversation[]; ownerId?: unknown };
      return { ownerId: payload.ownerId, value: payload.data ?? [] };
    });
}

/** Puts a row back where the stable order says it belongs, never by a remembered index. */
export function insertInStableOrder(items: Conversation[], row: Conversation): Conversation[] {
  if (items.some((item) => isSameConversation(item, row))) return items;
  const at = items.findIndex((item) => compareConversations(row, item) < 0);
  const next = [...items];
  next.splice(at === -1 ? next.length : at, 0, row);
  return next;
}

export type ConversationListHooks = {
  /** False once another account is signed in (or the screen unmounted): UI callbacks are skipped. */
  isCurrentUser: () => boolean;
  setRenaming: (key: string, on: boolean) => void;
  setDeleting: (key: string, on: boolean) => void;
  onTitleChanged: (conversation: Conversation, title: string) => void;
  onDeleted: (conversation: Conversation) => void;
  onError: (message: string) => void;
};

export type ConversationListMutationDeps = {
  queryClient: QueryClient;
  userId: string;
  pathFor: (conversation: Conversation) => string;
  hooks: ConversationListHooks;
  fetchImpl?: typeof fetch;
};

/**
 * A rename that failed while its row was removed by a pending delete cannot restore the title yet.
 * It is remembered here so that, if that delete also fails, the row comes back with its real title.
 */
const deferredTitleRollbacks = new Map<string, string>();
const rollbackId = (userId: string, conversation: Conversation) =>
  `${userId}|${conversationKey(conversation)}`;

type RenameVariables = { conversation: Conversation; title: string };

// Rollback restores only the affected row, never an older snapshot of the whole list: another list
// mutation may be in flight, and an older snapshot would resurrect what it already removed.
export function renameMutationOptions(
  deps: ConversationListMutationDeps
): UseMutationOptions<void, Error, RenameVariables, { previousTitle: string }> {
  const { queryClient, userId, hooks } = deps;
  const listKey = queryKeys.unifiedChat.conversations(userId);
  const send = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const ui = (run: () => void) => {
    if (hooks.isCurrentUser()) run();
  };
  return {
    mutationKey: conversationListMutationKey(userId),
    mutationFn: async ({ conversation, title }) => {
      const response = await send(deps.pathFor(conversation), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      if (!response.ok) throw new Error('Could not rename the conversation.');
    },
    onMutate: async ({ conversation, title }) => {
      await queryClient.cancelQueries({ queryKey: listKey });
      // Snapshot the cached row after the cancel, not the row the screen captured earlier.
      const cached = queryClient
        .getQueryData<Conversation[]>(listKey)
        ?.find((item) => isSameConversation(item, conversation));
      const previousTitle = cached?.title ?? conversation.title;
      queryClient.setQueryData<Conversation[]>(listKey, (items) =>
        items?.map((item) => (isSameConversation(item, conversation) ? { ...item, title } : item))
      );
      ui(() => {
        hooks.setRenaming(conversationKey(conversation), true);
        hooks.onTitleChanged(conversation, title);
      });
      return { previousTitle };
    },
    onError: (cause, { conversation }, snapshot) => {
      const previousTitle = snapshot?.previousTitle ?? conversation.title;
      let restored = false;
      queryClient.setQueryData<Conversation[]>(listKey, (items) =>
        items?.map((item) => {
          if (!isSameConversation(item, conversation)) return item;
          restored = true;
          return { ...item, title: previousTitle };
        })
      );
      if (!restored) deferredTitleRollbacks.set(rollbackId(userId, conversation), previousTitle);
      ui(() => {
        hooks.onTitleChanged(conversation, previousTitle);
        hooks.onError(cause.message || 'Could not rename the conversation.');
      });
    },
    onSettled: (_data, _error, { conversation }) => {
      ui(() => hooks.setRenaming(conversationKey(conversation), false));
      invalidateConversationListIfLastMutation(queryClient, userId);
    },
  };
}

export function deleteMutationOptions(
  deps: ConversationListMutationDeps
): UseMutationOptions<void, Error, Conversation, { row: Conversation }> {
  const { queryClient, userId, hooks } = deps;
  const listKey = queryKeys.unifiedChat.conversations(userId);
  const send = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const ui = (run: () => void) => {
    if (hooks.isCurrentUser()) run();
  };
  return {
    mutationKey: conversationListMutationKey(userId),
    mutationFn: async (conversation) => {
      const response = await send(deps.pathFor(conversation), { method: 'DELETE' });
      if (!response.ok) throw new Error('Could not delete the conversation.');
    },
    onMutate: async (conversation) => {
      await queryClient.cancelQueries({ queryKey: listKey });
      // Snapshot the cached row after the cancel (it carries any optimistic rename).
      const row =
        queryClient
          .getQueryData<Conversation[]>(listKey)
          ?.find((item) => isSameConversation(item, conversation)) ?? conversation;
      queryClient.setQueryData<Conversation[]>(listKey, (items) =>
        items?.filter((item) => !isSameConversation(item, conversation))
      );
      ui(() => hooks.setDeleting(conversationKey(conversation), true));
      return { row };
    },
    onError: (cause, conversation, snapshot) => {
      const id = rollbackId(userId, conversation);
      const title = deferredTitleRollbacks.get(id);
      deferredTitleRollbacks.delete(id);
      const base = snapshot?.row ?? conversation;
      const row = title === undefined ? base : { ...base, title };
      queryClient.setQueryData<Conversation[]>(listKey, (items) =>
        items ? insertInStableOrder(items, row) : items
      );
      ui(() => hooks.onError(cause.message || 'Could not delete the conversation.'));
    },
    onSuccess: (_data, conversation) => {
      deferredTitleRollbacks.delete(rollbackId(userId, conversation));
      queryClient.removeQueries({
        queryKey: queryKeys.unifiedChat.messages(userId, conversation.context, conversation.id),
        exact: true,
      });
      ui(() => hooks.onDeleted(conversation));
    },
    onSettled: (_data, _error, conversation) => {
      ui(() => hooks.setDeleting(conversationKey(conversation), false));
      invalidateConversationListIfLastMutation(queryClient, userId);
    },
  };
}
