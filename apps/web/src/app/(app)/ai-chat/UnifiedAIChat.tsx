'use client';

import { ConfirmActionDialog } from '@/components/ConfirmActionDialog';
import { FilterDateInput } from '@/components/data-display/FilterControls';
import { useCanUseAIChat } from '@/contexts/AIChatAccessContext';
import { useAuth } from '@/contexts/AuthContext';
import { queryKeys } from '@/lib/query-keys';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  MarkdownContent,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Textarea,
  useFollowLatest,
} from '@hr-portal/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  ChevronRight,
  History,
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  SendHorizontal,
  Sparkles,
  Square,
} from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type ChatContext,
  type Citation,
  type Conversation,
  type Message,
  type SavedContext,
  conversationKey,
  hasBsbContent,
  isSameConversation,
} from './chatTypes';
import {
  conversationListQueryFn,
  deleteMutationOptions,
  isConversationListMutating,
  refreshConversationList,
  renameMutationOptions,
  sortConversations,
} from './conversationListMutations';
import {
  MESSAGES_GC_TIME,
  coversTurn,
  messageGenerations,
  messagesQueryFn,
  refetchAfterSave,
  removeAllBsbMessages,
  removeMessagesIfBsb,
} from './conversationMessages';
import {
  createSessionGuard,
  isSessionChangedError,
  retryUnlessSessionChanged,
} from './sessionGuard';

type StreamEvent = {
  type: string;
  text?: string;
  message?: string;
  context?: SavedContext | 'bsb' | 'combined';
  id?: string;
  conversationId?: string;
  sources?: Citation[];
  ephemeralContexts?: string[];
};

const contextNames: Record<ChatContext | 'combined' | 'unified', string> = {
  auto: 'All available knowledge',
  knowledge: 'Knowledge base',
  bsb: 'Business Second Brain',
  performance: '5% Reflections',
  combined: 'Multiple sources',
  unified: 'Mixed sources',
};

/**
 * Local state for turns being streamed. `base` freezes the server messages shown when the first
 * turn started, so a background refetch cannot change the screen mid-stream. `generation` is the
 * fetch generation recorded when the latest stream finished (null while one is running or after a
 * failure); the entry is dropped when data from a read that started at or after it arrives.
 */
type PendingTurn = { base: Message[]; items: Message[]; generation: number | null };

const NO_MESSAGES: Message[] = [];
const NO_CONVERSATIONS: Conversation[] = [];

/** Collapsible "Sources (n)" list under an answer. Content is unchanged from the old <details>. */
function SourcesToggle({ messageId, citations }: { messageId: string; citations: Citation[] }) {
  const [open, setOpen] = useState(false);
  const regionId = useId();
  return (
    <div className="rounded-lg border p-3 text-xs">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-auto gap-1.5 px-1 py-0.5 text-xs font-medium"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronRight
          className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
        Sources ({citations.length})
      </Button>
      <section id={regionId} aria-label="Sources" hidden={!open}>
        <ul className="mt-2 space-y-2">
          {citations.map((citation) => (
            <li key={`${messageId}:${citation.id}`}>
              <strong>{citation.sourceName}</strong>
              {citation.context ? (
                <span className="ml-2 text-muted-foreground">
                  {contextNames[citation.context as ChatContext] ?? citation.context}
                </span>
              ) : null}
              <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                {citation.exactQuote}
              </p>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function deleteWarning(conversation: Conversation): string {
  return conversation.context === 'performance'
    ? `Delete "${conversation.title}"? It disappears now and its saved answers are permanently erased after 30 days.`
    : conversation.context === 'unified'
      ? `Delete "${conversation.title}"? It disappears now. Any 5% Reflection answers in it are permanently erased after 30 days.`
      : `Delete "${conversation.title}"?`;
}

function currentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function isChatContext(value: string | null): value is ChatContext {
  return value === 'auto' || value === 'knowledge' || value === 'bsb' || value === 'performance';
}

function UnifiedAIChatForUser() {
  const params = useSearchParams();
  const { user } = useAuth();
  const canUseChat = useCanUseAIChat();
  const userId = user?.id ?? 'anonymous';
  const isAdmin = user?.role === 'admin' || user?.role === 'super_admin';
  const requestedContext = params.get('context');
  const [context, setContext] = useState<ChatContext>(
    isChatContext(requestedContext) ? requestedContext : 'auto'
  );
  const [resolvedContext, setResolvedContext] = useState<SavedContext | 'bsb' | 'combined' | null>(
    null
  );
  const [streamedBsb, setStreamedBsb] = useState(false);
  const [periodKey, setPeriodKey] = useState(params.get('periodKey') ?? currentMonth());
  const [monthsBack, setMonthsBack] = useState(0);
  const [active, setActive] = useState<Conversation | null>(null);
  const [pending, setPending] = useState<PendingTurn | null>(null);
  const [question, setQuestion] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [pendingDelete, setPendingDelete] = useState<Conversation | null>(null);
  const pendingDeleteKey = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const { endRef, onScroll: onMessagesScroll, scrollToLatest } = useFollowLatest();
  const queryClient = useQueryClient();
  const listKey = queryKeys.unifiedChat.conversations(userId);
  // Mutation callbacks keep the closure they were created with, so read these through refs.
  const activeRef = useRef<Conversation | null>(null);
  activeRef.current = active;
  const mountedRef = useRef(true);
  // One counter for the whole app session (see messageGenerations): a remount must not restart it.
  const generations = messageGenerations;
  const guard = useMemo(() => createSessionGuard(userId), [userId]);
  const [renaming, setRenaming] = useState<Record<string, number>>({});
  const [deleting, setDeleting] = useState<Record<string, number>>({});
  const actionButtons = useRef(new Map<string, HTMLButtonElement | null>());
  const newConversationRef = useRef<HTMLButtonElement | null>(null);
  const headerNewConversationRef = useRef<HTMLButtonElement | null>(null);
  const historyOpenRef = useRef(false);
  const refocusHeaderOnClose = useRef(false);
  historyOpenRef.current = historyOpen;
  const focusAfterDialog = useRef<'row' | 'new'>('row');

  // The saved-conversation list is a query too, so concurrent renames and deletes cannot be
  // overwritten by a slower response (see conversationListMutations.ts). It does not refetch on
  // focus, mount or reconnect while a list mutation is in flight; the last one to settle refreshes.
  const conversationsQuery = useQuery({
    queryKey: listKey,
    queryFn: conversationListQueryFn(guard),
    // The same total order the optimistic rollback uses, so ties on updatedAt never reorder.
    select: sortConversations,
    retry: retryUnlessSessionChanged,
    enabled: canUseChat,
    staleTime: 0,
    gcTime: MESSAGES_GC_TIME,
    refetchOnWindowFocus: () => !isConversationListMutating(queryClient, userId),
    refetchOnMount: () => !isConversationListMutating(queryClient, userId),
    refetchOnReconnect: () => !isConversationListMutating(queryClient, userId),
  });
  const conversations = conversationsQuery.data ?? NO_CONVERSATIONS;
  // A read refused because the browser session changed is not shown as a failure: this screen is
  // about to be replaced for the new account, so it keeps its loading state meanwhile.
  const historySessionChanged = isSessionChangedError(conversationsQuery.error);
  const isLoadingHistory = conversationsQuery.isLoading || historySessionChanged;
  const historyError =
    conversationsQuery.isError && !historySessionChanged
      ? 'Could not load conversation history.'
      : null;

  // The active conversation's saved messages are a cached read keyed by (context, id). `data` is
  // undefined for a key that was never loaded (no placeholder), so another conversation's messages
  // can never render under this one. staleTime 0 revalidates on every switch, so a revoked BSB
  // note is redacted by the server on the next visit; gcTime keeps the cache short-lived.
  const activeConversation = active;
  const messagesQuery = useQuery({
    queryKey: queryKeys.unifiedChat.messages(
      userId,
      activeConversation?.context ?? 'none',
      activeConversation?.id ?? 'none'
    ),
    queryFn: activeConversation
      ? messagesQueryFn(activeConversation, generations, undefined, guard)
      : () => ({ messages: NO_MESSAGES, generation: generations.current() }),
    retry: retryUnlessSessionChanged,
    enabled: activeConversation !== null,
    staleTime: 0,
    gcTime: MESSAGES_GC_TIME,
  });
  const serverMessages = messagesQuery.data?.messages ?? NO_MESSAGES;
  const dataGeneration = messagesQuery.data?.generation ?? null;
  const messages = useMemo(
    () => (pending ? [...pending.base, ...pending.items] : serverMessages),
    [pending, serverMessages]
  );
  const messagesSessionChanged = isSessionChangedError(messagesQuery.error);
  const isLoadingMessages = (messagesQuery.isLoading || messagesSessionChanged) && !pending;
  const hasEphemeralBsb = streamedBsb || hasBsbContent(messages);
  const loadError =
    messagesQuery.isError && !pending && !messagesSessionChanged
      ? 'Could not load this conversation.'
      : null;

  // Drop the local turns once data from a read that started at or after the latest save arrives.
  // A read that began earlier (for example a first load still in flight) cannot satisfy this.
  useEffect(() => {
    if (pending && coversTurn(pending.generation, dataGeneration)) setPending(null);
  }, [pending, dataGeneration]);

  // When the drawer closes because a conversation was deleted or a new chat started, focus moves
  // to the chat panel's compact New conversation button instead of a control that is now hidden.
  useEffect(() => {
    if (historyOpen || !refocusHeaderOnClose.current) return;
    refocusHeaderOnClose.current = false;
    headerNewConversationRef.current?.focus();
  }, [historyOpen]);

  // Leaving the screen (or switching accounts, which remounts it) aborts a running stream and
  // removes cached Business Second Brain threads so they are re-read, and re-checked, next time.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      removeAllBsbMessages(queryClient, userId);
    };
  }, [queryClient, userId]);

  // A new turn or another thread always jumps to the end. Streamed text only follows while
  // the reader is at the bottom; the answer's own re-renders follow through `onRender`.
  // biome-ignore lint/correctness/useExhaustiveDependencies: message count and thread id are re-run triggers
  useEffect(() => {
    scrollToLatest({ force: true });
  }, [messages.length, active?.id, scrollToLatest]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each message update is a re-run trigger
  useEffect(() => {
    scrollToLatest();
  }, [messages, scrollToLatest]);
  useEffect(() => {
    if (user && !isAdmin && (context === 'bsb' || context === 'performance')) setContext('auto');
  }, [user, isAdmin, context]);

  const messagesKeyFor = (conversation: Conversation) =>
    queryKeys.unifiedChat.messages(userId, conversation.context, conversation.id);

  // Leaving a thread that holds Business Second Brain content drops it from the cache.
  const leaveActive = () => {
    const previous = activeRef.current;
    if (previous) removeMessagesIfBsb(queryClient, messagesKeyFor(previous));
  };

  const resetToNewChat = (nextContext: ChatContext = 'auto') => {
    leaveActive();
    // On a narrow screen this closes the drawer that holds the focused control: refocus after.
    if (historyOpenRef.current) refocusHeaderOnClose.current = true;
    setActive(null);
    setPending(null);
    setResolvedContext(null);
    setStreamedBsb(false);
    setContext(nextContext);
    setError(null);
    setHistoryOpen(false);
  };

  const startNew = (nextContext: ChatContext = 'auto') => {
    if (isStreaming) return;
    resetToNewChat(nextContext);
  };

  const selectConversation = (conversation: Conversation) => {
    if (isStreaming) return;
    const isActive = isSameConversation(active, conversation);
    // Picking the open thread again re-reads it. If it holds BSB content its cached excerpt is
    // dropped first (same as leaving it), so the recheck runs behind the skeleton, not over it.
    const droppedBsb = isActive
      ? removeMessagesIfBsb(queryClient, messagesKeyFor(conversation))
      : false;
    if (!isActive) leaveActive();
    // A fresh object makes the screen re-render so the observer binds to the rebuilt query.
    setActive(droppedBsb ? { ...conversation } : conversation);
    setPending(null);
    setContext(conversation.context === 'unified' ? 'auto' : conversation.context);
    setResolvedContext(conversation.context === 'unified' ? null : conversation.context);
    setStreamedBsb(false);
    if (conversation.periodKey) setPeriodKey(conversation.periodKey);
    if (conversation.monthsBack !== undefined) setMonthsBack(conversation.monthsBack);
    setHistoryOpen(false);
    setError(null);
    // A new key revalidates on mount; picking the open conversation again refreshes (or retries) it.
    if (isActive && !droppedBsb) {
      void queryClient.invalidateQueries({ queryKey: messagesKeyFor(conversation), exact: true });
    }
  };

  const conversationPath = (conversation: Conversation) =>
    conversation.context === 'performance'
      ? `/api/performance/insights/conversations/${encodeURIComponent(conversation.id)}`
      : conversation.context === 'unified'
        ? `/api/ai/unified-chat/conversations/unified/${encodeURIComponent(conversation.id)}`
        : `/api/ai/conversations/${encodeURIComponent(conversation.id)}`;

  // Rename and delete are optimistic with rollback (docs/apps/web/architecture/optimistic-ui.md);
  // the option builders live in conversationListMutations.ts so they can be unit tested.
  const bump = (set: typeof setRenaming) => (key: string, on: boolean) =>
    set((counts) => {
      const next = { ...counts };
      const count = (counts[key] ?? 0) + (on ? 1 : -1);
      if (count <= 0) delete next[key];
      else next[key] = count;
      return next;
    });
  const listMutationDeps = {
    queryClient,
    userId,
    pathFor: conversationPath,
    hooks: {
      isCurrentUser: () => mountedRef.current,
      setRenaming: bump(setRenaming),
      setDeleting: bump(setDeleting),
      onTitleChanged: (conversation: Conversation, title: string) =>
        setActive((current) =>
          current && isSameConversation(current, conversation) ? { ...current, title } : current
        ),
      onDeleted: (conversation: Conversation) => {
        // The deleted thread must not stay selected, even mid-stream: stop the stream first.
        if (!isSameConversation(activeRef.current, conversation)) return;
        abortRef.current?.abort();
        resetToNewChat();
      },
      onError: setError,
    },
  };
  const renameMutation = useMutation(renameMutationOptions(listMutationDeps));
  const deleteMutation = useMutation(deleteMutationOptions(listMutationDeps));

  const isRowBusy = (conversation: Conversation) =>
    Boolean(renaming[conversationKey(conversation)] || deleting[conversationKey(conversation)]);
  const activeDeleting = active ? Boolean(deleting[conversationKey(active)]) : false;

  const renameConversation = (conversation: Conversation) => {
    const title = editingTitle.trim();
    setEditingId(null);
    if (!title || title === conversation.title) return;
    renameMutation.mutate({ conversation, title });
  };

  // Delete is optimistic: the dialog closes on confirm and the thread leaves the list at once, so
  // a second delete can follow immediately; a failure restores it with an error message.
  const confirmDelete = () => {
    const conversation = pendingDelete;
    // After confirming, the row is gone, so focus goes to a stable control instead.
    focusAfterDialog.current = 'new';
    setPendingDelete(null);
    if (conversation) deleteMutation.mutate(conversation);
  };

  const returnFocusAfterDialog = (event: Event) => {
    event.preventDefault();
    const target =
      focusAfterDialog.current === 'new'
        ? newConversationRef.current
        : pendingDeleteKey.current
          ? actionButtons.current.get(pendingDeleteKey.current)
          : null;
    target?.focus();
  };

  const send = async () => {
    const message = question.trim();
    if (!message || isStreaming || activeDeleting) return;
    setQuestion('');
    setError(null);
    setIsStreaming(true);
    const userMessageId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    const turnKey = active ? messagesKeyFor(active) : null;
    setPending((existing) => ({
      base: existing?.base ?? serverMessages,
      items: [
        ...(existing?.items ?? []),
        { id: userMessageId, role: 'user', content: message },
        { id: assistantId, role: 'assistant', content: '' },
      ],
      generation: null,
    }));
    const updateTurn = (change: (items: Message[]) => Message[]) =>
      setPending((existing) =>
        existing ? { ...existing, items: change(existing.items) } : existing
      );
    const controller = new AbortController();
    abortRef.current = controller;
    let nextContext: SavedContext | 'bsb' | 'combined' | null = null;
    let savedContext: SavedContext | null = null;
    let nextConversationId: string | null = null;
    let streamError: string | null = null;
    try {
      const response = await fetch('/api/ai/unified-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          context,
          ...(active?.context === 'unified'
            ? { threadId: active.id }
            : active
              ? { conversationId: active.id }
              : {}),
          ...(context === 'performance' ? { periodKey, monthsBack } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `AI request failed (${response.status}).`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const applyEvent = (event: StreamEvent) => {
        if (event.ephemeralContexts?.includes('bsb')) setStreamedBsb(true);
        if (event.type === 'unified_context' && event.context) {
          nextContext = event.context;
          setResolvedContext(event.context);
          if (event.context !== 'unified') {
            const answerContext = event.context;
            updateTurn((items) =>
              items.map((item) =>
                item.id === assistantId ? { ...item, context: answerContext } : item
              )
            );
          }
        } else if (
          event.type === 'unified_conversation' &&
          event.id &&
          (event.context === 'unified' ||
            event.context === 'knowledge' ||
            event.context === 'performance')
        ) {
          nextConversationId = event.id;
          savedContext = event.context;
        } else if (event.type === 'conversation' || event.type === 'done') {
          if (event.conversationId) nextConversationId = event.conversationId;
          if (
            event.context === 'unified' ||
            event.context === 'knowledge' ||
            event.context === 'performance'
          )
            savedContext = event.context;
        } else if (event.type === 'content' && event.text) {
          updateTurn((items) =>
            items.map((item) =>
              item.id === assistantId ? { ...item, content: item.content + event.text } : item
            )
          );
        } else if (event.type === 'sources' && event.sources) {
          const citations = event.sources;
          updateTurn((items) =>
            items.map((item) => (item.id === assistantId ? { ...item, citations } : item))
          );
        } else if (event.type === 'error') {
          streamError = event.message ?? 'The AI could not answer.';
        }
      };
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          if (!frame.startsWith('data:')) continue;
          try {
            applyEvent(JSON.parse(frame.slice(5).trim()) as StreamEvent);
          } catch {
            /* Keep reading valid frames. */
          }
        }
      }
      if (streamError) throw new Error(streamError);
      const persistentContext =
        savedContext ??
        (nextContext === 'unified' || nextContext === 'knowledge' || nextContext === 'performance'
          ? nextContext
          : null);
      // Server-confirmed: the partial answer is never written to the cache. Record the generation
      // of this save; the local turn is dropped only by data from a read that starts at or after it.
      const generation = generations.bump();
      setPending((existing) => (existing ? { ...existing, generation } : existing));
      let savedKey = turnKey;
      if (nextConversationId && persistentContext) {
        savedKey = queryKeys.unifiedChat.messages(userId, persistentContext, nextConversationId);
        setActive({
          id: nextConversationId,
          context: persistentContext,
          title: message.slice(0, 60),
          updatedAt: new Date().toISOString(),
          ...(persistentContext === 'performance' ? { periodKey, monthsBack } : {}),
        });
      }
      // Cancel any read already in flight (even a first load with no data yet) and start a fresh one.
      if (savedKey) void refetchAfterSave(queryClient, savedKey, generations);
      refreshConversationList(queryClient, userId);
    } catch (cause) {
      setQuestion(message);
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : 'The AI could not answer.');
        updateTurn((items) =>
          items.map((item) => (item.id === assistantId ? { ...item, status: 'error' } : item))
        );
      } else {
        updateTurn((items) =>
          items.map((item) => (item.id === assistantId ? { ...item, status: 'aborted' } : item))
        );
      }
    } finally {
      abortRef.current = null;
      setIsStreaming(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void send();
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };
  const visibleContext = resolvedContext ?? context;

  if (!canUseChat) {
    return (
      <div role="alert" className="rounded-lg border p-6 text-sm">
        AI chat is available to super-admins only.
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="unified-ai-chat">
      <h1 className="sr-only">AI assistant</h1>
      <div className="flex min-h-0 flex-1 overflow-hidden rounded-xl border bg-card">
        <aside
          className={`${historyOpen ? 'flex' : 'hidden'} w-full shrink-0 flex-col border-r bg-background sm:w-64 lg:flex`}
          aria-label="Conversation history"
        >
          <div className="border-b p-3">
            <Button
              ref={newConversationRef}
              className="w-full"
              onClick={() => startNew()}
              disabled={isStreaming}
            >
              <MessageSquarePlus className="h-4 w-4" aria-hidden="true" /> New conversation
            </Button>
          </div>
          <div className="flex items-center justify-between px-4 pb-1 pt-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Conversations{' '}
            <Button
              variant="ghost"
              size="sm"
              className="lg:hidden"
              onClick={() => setHistoryOpen(false)}
            >
              Back to chat
            </Button>
          </div>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
            {isLoadingHistory ? <Skeleton className="h-10 w-full" /> : null}
            {!isLoadingHistory && conversations.length === 0 ? (
              <p className="p-2 text-sm text-muted-foreground">No saved conversations yet.</p>
            ) : null}
            {conversations.map((conversation) => (
              <div
                key={`${conversation.context}:${conversation.id}`}
                className="flex min-w-0 items-center gap-1"
              >
                {editingId === conversation.id ? (
                  <div className="flex min-w-0 flex-1 items-center gap-1">
                    <Input
                      aria-label="Conversation title"
                      value={editingTitle}
                      onChange={(event) => setEditingTitle(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') renameConversation(conversation);
                        if (event.key === 'Escape') setEditingId(null);
                      }}
                      maxLength={100}
                      autoFocus
                    />
                    <Button size="sm" onClick={() => renameConversation(conversation)}>
                      Save
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditingId(null)}>
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <>
                    <Button
                      variant={
                        active?.id === conversation.id && active.context === conversation.context
                          ? 'secondary'
                          : 'ghost'
                      }
                      className="h-auto min-w-0 flex-1 justify-start px-3 py-2 text-left"
                      onClick={() => selectConversation(conversation)}
                      disabled={isStreaming || isRowBusy(conversation)}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm">{conversation.title}</span>
                        <span className="block text-xs text-muted-foreground">
                          {contextNames[conversation.context]}
                        </span>
                      </span>
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          ref={(node) => {
                            const key = conversationKey(conversation);
                            if (node) actionButtons.current.set(key, node);
                            else actionButtons.current.delete(key);
                          }}
                          variant="ghost"
                          size="icon"
                          aria-label={`Actions for ${conversation.title}`}
                          disabled={isStreaming || isRowBusy(conversation)}
                        >
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          onSelect={() => {
                            setEditingId(conversation.id);
                            setEditingTitle(conversation.title);
                          }}
                        >
                          Rename
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => {
                            focusAfterDialog.current = 'row';
                            pendingDeleteKey.current = conversationKey(conversation);
                            setPendingDelete(conversation);
                          }}
                          className="text-destructive"
                        >
                          Delete
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                )}
              </div>
            ))}
          </div>
          {isAdmin ? (
            <div className="border-t p-3">
              <Button asChild variant="ghost" className="w-full justify-start">
                <Link
                  href={
                    user?.role === 'super_admin'
                      ? '/super-admin/ai-knowledge'
                      : '/admin/ai-knowledge'
                  }
                >
                  <BookOpen aria-hidden="true" /> AI Knowledge
                </Link>
              </Button>
            </div>
          ) : null}
        </aside>
        <section
          className={`${historyOpen ? 'hidden lg:flex' : 'flex'} min-w-0 flex-1 flex-col`}
          aria-label="AI conversation"
        >
          <div className="flex flex-wrap items-center gap-2 border-b px-3 py-3 sm:px-5">
            <Button
              variant="outline"
              size="sm"
              className="lg:hidden"
              onClick={() => setHistoryOpen((open) => !open)}
              aria-expanded={historyOpen}
              aria-label="Show conversation history"
            >
              <History className="h-4 w-4" />
            </Button>
            <Button
              ref={headerNewConversationRef}
              variant="outline"
              size="icon"
              className="lg:hidden"
              onClick={() => startNew()}
              disabled={isStreaming}
              aria-label="New conversation"
            >
              <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Badge variant="outline">{contextNames[visibleContext]}</Badge>
            {isAdmin && (!active || active.context === 'unified') ? (
              <Select
                value={context}
                onValueChange={(value) => {
                  setContext(value as ChatContext);
                  setResolvedContext(null);
                }}
                disabled={isStreaming}
              >
                <SelectTrigger className="ml-auto w-auto min-w-36" aria-label="Choose AI sources">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">All available knowledge</SelectItem>
                  <SelectItem value="knowledge">Knowledge base</SelectItem>
                  <SelectItem value="bsb">Business Second Brain</SelectItem>
                  <SelectItem value="performance">5% Reflections</SelectItem>
                </SelectContent>
              </Select>
            ) : null}
          </div>
          {(!active || active.context === 'unified') && context === 'performance' && isAdmin ? (
            <div className="flex flex-wrap items-center gap-3 border-b px-4 py-2 text-sm sm:px-5">
              <FilterDateInput
                type="month"
                label="Reflection month"
                value={periodKey}
                onChange={setPeriodKey}
                isScope
              />
              <Select
                value={String(monthsBack)}
                onValueChange={(value) => setMonthsBack(Number(value))}
                disabled={isStreaming}
              >
                <SelectTrigger className="w-48" aria-label="Earlier months to include">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[0, 1, 2, 3, 4, 5, 6].map((count) => (
                    <SelectItem key={count} value={String(count)}>
                      {count === 0
                        ? 'Selected month only'
                        : `+${count} earlier month${count === 1 ? '' : 's'}`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {hasEphemeralBsb ? (
            <p className="border-b px-4 py-2 text-xs text-muted-foreground">
              Approved note excerpts are checked live. They are shown again only while access and
              source version remain valid.
            </p>
          ) : null}
          {active && active.context !== 'unified' ? (
            <p className="border-b px-4 py-2 text-xs text-muted-foreground">
              Continue this saved conversation to bring it into the unified history. You can then
              switch sources within the same thread.
            </p>
          ) : null}
          <div
            className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-8"
            onScroll={onMessagesScroll}
            aria-live="polite"
            aria-busy={isStreaming}
          >
            {isLoadingMessages ? (
              <>
                <Skeleton className="ml-auto h-12 w-2/3" />
                <Skeleton className="h-24 w-full" />
              </>
            ) : null}
            {!isLoadingMessages && messages.length === 0 ? (
              <div className="mx-auto flex h-full max-w-xl flex-col items-center justify-center gap-3 text-center">
                <Sparkles className="h-8 w-8 text-primary" aria-hidden="true" />
                <h2 className="text-xl font-semibold">What can I help with?</h2>
                <p className="text-sm text-muted-foreground">
                  Choose a source or ask across your available knowledge. Your saved conversations
                  appear on the left.
                </p>
              </div>
            ) : null}
            {messages.map((item, index) => (
              <div
                key={item.id}
                className={`mx-auto max-w-3xl ${item.role === 'user' ? 'flex justify-end' : ''}`}
              >
                {item.role === 'user' ? (
                  <p className="max-w-[90%] whitespace-pre-wrap rounded-2xl bg-primary px-4 py-2.5 text-sm text-primary-foreground">
                    {item.content}
                  </p>
                ) : (
                  <div className="space-y-2 text-sm">
                    {item.context && item.context !== 'auto' ? (
                      <Badge variant="outline">{contextNames[item.context]}</Badge>
                    ) : null}
                    {item.content ? (
                      <MarkdownContent
                        content={item.content}
                        streaming={isStreaming && index === messages.length - 1}
                        onRender={index === messages.length - 1 ? scrollToLatest : undefined}
                      />
                    ) : isStreaming ? (
                      <p className="flex items-center gap-2 text-muted-foreground">
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Thinking…
                      </p>
                    ) : null}
                    {item.redacted ? <Badge variant="outline">Source access changed</Badge> : null}
                    {item.status === 'error' ? (
                      <Badge variant="destructive">Answer failed</Badge>
                    ) : null}
                    {item.status === 'aborted' ? <Badge variant="outline">Stopped</Badge> : null}
                    {item.citations?.length ? (
                      <SourcesToggle messageId={item.id} citations={item.citations} />
                    ) : null}
                  </div>
                )}
              </div>
            ))}
            <div ref={endRef} />
          </div>
          {(error ?? loadError ?? historyError) ? (
            <p role="alert" className="border-t px-4 py-2 text-sm text-destructive">
              {error ?? loadError ?? historyError}
            </p>
          ) : null}
          <form onSubmit={handleSubmit} className="border-t bg-background p-3 sm:p-4">
            <div className="mx-auto flex max-w-3xl items-end gap-2">
              <label className="sr-only" htmlFor="unified-ai-question">
                Ask the AI assistant
              </label>
              <div className="min-w-0 flex-1">
                <Textarea
                  id="unified-ai-question"
                  value={question}
                  onChange={(event) => setQuestion(event.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="Ask a question…"
                  rows={2}
                  maxLength={2000}
                  showCounter={false}
                  className="max-h-40 min-h-12 w-full resize-none"
                  disabled={isStreaming || isLoadingMessages || activeDeleting}
                />
              </div>
              {isStreaming ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => abortRef.current?.abort()}
                  aria-label="Stop answering"
                >
                  <Square className="h-4 w-4" aria-hidden="true" />
                </Button>
              ) : (
                <Button
                  type="submit"
                  disabled={!question.trim() || isLoadingMessages || activeDeleting}
                  aria-label="Send question"
                >
                  <SendHorizontal className="h-4 w-4" aria-hidden="true" />
                </Button>
              )}
            </div>
            <p className="mx-auto mt-2 max-w-3xl text-xs text-muted-foreground">
              AI can make mistakes. Check important answers against their source.
            </p>
          </form>
        </section>
      </div>
      <ConfirmActionDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title="Delete conversation?"
        description={pendingDelete ? deleteWarning(pendingDelete) : ''}
        confirmLabel="Delete"
        onConfirm={confirmDelete}
        onCloseAutoFocus={returnFocusAfterDialog}
      />
    </div>
  );
}

/**
 * The chat caches conversations per signed-in user. Keying the component by user id gives every
 * account a fresh state tree (selected conversation, local turns, mutation guards) when the
 * session changes in the same tab.
 */
export function UnifiedAIChat() {
  const { user } = useAuth();
  return <UnifiedAIChatForUser key={user?.id ?? 'anonymous'} />;
}
