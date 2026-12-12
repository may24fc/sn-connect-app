'use client';

import { ConfirmActionDialog } from '@/components/ConfirmActionDialog';
import { useCanUseAIChat } from '@/contexts/AIChatAccessContext';
import { useAuth } from '@/contexts/AuthContext';
import { queryKeys } from '@/lib/query-keys';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Skeleton,
  Textarea,
  useFollowLatest,
} from '@hr-portal/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  History,
  MessageSquarePlus,
  MoreHorizontal,
  SendHorizontal,
  Sparkles,
  Square,
} from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { AssistantAnswer } from './AssistantAnswer';
import { ReflectionPeriodPopover, periodSummary } from './ReflectionPeriodPopover';
import {
  appendDelta,
  applyStreamEvent,
  applyUsesBsb,
  failDraft,
  markUnsaved,
  stopAnswer,
} from './answerStream';
import {
  type ChatContext,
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
  type FetchedMessages,
  MESSAGES_GC_TIME,
  coversTurn,
  messageGenerations,
  messagesQueryFn,
  refetchAfterSave,
  removeAllBsbMessages,
  removeMessagesIfBsb,
} from './conversationMessages';
import { createDeltaBatcher } from './deltaBatcher';
import {
  createSessionGuard,
  isSessionChangedError,
  retryUnlessSessionChanged,
} from './sessionGuard';
import { type LegacyFrame, readChatFrames } from './streamFrames';

/** Labels for saved conversations in the history list. Answers label themselves (AssistantAnswer). */
const contextNames: Record<ChatContext | 'combined' | 'unified', string> = {
  auto: 'All available knowledge',
  knowledge: 'Knowledge base',
  bsb: 'Business Second Brain',
  performance: '5% Reflections',
  combined: 'Multiple sources',
  unified: 'Mixed sources',
};

/** Shown when the connection ends before the server finished validating the answer. */
const DROPPED_STREAM_MESSAGE = 'The connection was interrupted. Please try again.';

/** Shown when the server refuses a follow-up in an earlier-version conversation. */
const READ_ONLY_MESSAGE =
  'This conversation is read-only. Continue it in a new chat to ask a follow-up.';

/** The stable error code the server returns for a follow-up in a pre-unified conversation. */
const LEGACY_READ_ONLY_CODE = 'legacy_conversation_read_only';

/** Shown when a validated answer arrived but the server never confirmed it saved the turn. */
const NOT_SAVED_MESSAGE =
  "The answer is shown but couldn't be saved. It will be gone when you leave this conversation.";

/** A hint from a deep link (`?context=`); auto routing decides the source otherwise (D20). */
type ScopeHint = Exclude<ChatContext, 'auto'>;

/**
 * Local state for turns being streamed. `base` freezes the server messages shown when the first
 * turn started, so a background refetch cannot change the screen mid-stream. `generation` is the
 * fetch generation recorded when the latest stream finished (null while one is running or after a
 * failure); the entry is dropped when data from a read that started at or after it arrives.
 */
type PendingTurn = { base: Message[]; items: Message[]; generation: number | null };

const NO_MESSAGES: Message[] = [];
const NO_CONVERSATIONS: Conversation[] = [];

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

function isSavedContext(value: string): value is SavedContext {
  return value === 'unified' || value === 'knowledge' || value === 'performance';
}

function isScopeHint(value: string | null): value is ScopeHint {
  return value === 'knowledge' || value === 'bsb' || value === 'performance';
}

function UnifiedAIChatForUser() {
  const params = useSearchParams();
  const { user } = useAuth();
  const canUseChat = useCanUseAIChat();
  const userId = user?.id ?? 'anonymous';
  const isAdmin = user?.role === 'admin' || user?.role === 'super_admin';
  const requestedContext = params.get('context');
  const [scopeHint, setScopeHint] = useState<ScopeHint | null>(
    isScopeHint(requestedContext) ? requestedContext : null
  );
  const [streamedBsb, setStreamedBsb] = useState(false);
  const [periodKey, setPeriodKey] = useState(params.get('periodKey') ?? currentMonth());
  const [monthsBack, setMonthsBack] = useState(0);
  // The period is only sent once it matters: a reflection thread or hint, or a choice by the user.
  const [periodChosen, setPeriodChosen] = useState(params.get('periodKey') !== null);
  const [active, setActive] = useState<Conversation | null>(null);
  // A thread the server refused a follow-up in (`legacy_conversation_read_only`): read-only too.
  const [readOnlyKey, setReadOnlyKey] = useState<string | null>(null);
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
      : (): FetchedMessages => ({ messages: NO_MESSAGES, generation: generations.current() }),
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
  // Conversations from before the unified assistant open read-only: the server only takes a
  // follow-up in a unified thread. `readOnlyKey` covers a thread the server refused (stable code).
  const activeReadOnly =
    active !== null && (active.context !== 'unified' || conversationKey(active) === readOnlyKey);
  // The period on record for the open thread: a summary, `null` when it is not set yet, and
  // `undefined` when the server did not say.
  const threadPeriod =
    active === null
      ? undefined
      : (messagesQuery.data?.period ??
        (active.reflectionPeriod === undefined
          ? undefined
          : active.reflectionPeriod === null
            ? { periodKey: null, monthsBack: null }
            : active.reflectionPeriod));
  const storedPeriod =
    threadPeriod === undefined
      ? undefined
      : threadPeriod.periodKey === null
        ? null
        : periodSummary(threadPeriod.periodKey, threadPeriod.monthsBack ?? 0);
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
    if (user && !isAdmin && (scopeHint === 'bsb' || scopeHint === 'performance'))
      setScopeHint(null);
  }, [user, isAdmin, scopeHint]);

  const messagesKeyFor = (conversation: Conversation) =>
    queryKeys.unifiedChat.messages(userId, conversation.context, conversation.id);

  // Leaving a thread that holds Business Second Brain content drops it from the cache.
  const leaveActive = () => {
    const previous = activeRef.current;
    if (previous) removeMessagesIfBsb(queryClient, messagesKeyFor(previous));
  };

  const resetToNewChat = () => {
    leaveActive();
    // On a narrow screen this closes the drawer that holds the focused control: refocus after.
    if (historyOpenRef.current) refocusHeaderOnClose.current = true;
    setActive(null);
    setPending(null);
    setStreamedBsb(false);
    setScopeHint(null);
    setError(null);
    setHistoryOpen(false);
  };

  // A read-only conversation stays as it is; the follow-up starts a new unified thread, carrying the
  // source hint (and the reflection period) of the conversation it continues.
  const continueInNewChat = () => {
    if (isStreaming) return;
    const previous = activeRef.current;
    resetToNewChat();
    if (previous?.context === 'knowledge') setScopeHint('knowledge');
    if (previous?.context === 'performance') {
      setScopeHint('performance');
      if (previous.periodKey) {
        setPeriodKey(previous.periodKey);
        setMonthsBack(previous.monthsBack ?? 0);
        setPeriodChosen(true);
      }
    }
    setError(null);
  };

  const startNew = () => {
    if (isStreaming) return;
    resetToNewChat();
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
    setScopeHint(null);
    setStreamedBsb(false);
    if (conversation.periodKey) setPeriodKey(conversation.periodKey);
    if (typeof conversation.monthsBack === 'number') setMonthsBack(conversation.monthsBack);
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
    const updateAnswer = (change: (answer: Message) => Message) =>
      updateTurn((items) => items.map((item) => (item.id === assistantId ? change(item) : item)));
    // v2 text arrives as many small deltas: render them once per animation frame, not per delta.
    const batcher = createDeltaBatcher((text) =>
      updateAnswer((answer) => appendDelta(answer, text))
    );
    const controller = new AbortController();
    abortRef.current = controller;
    // Stop takes effect at once: text still waiting for its animation frame is dropped, not shown
    // after the user pressed the button.
    controller.signal.addEventListener('abort', () => batcher.cancel(), { once: true });
    // Assigned from frame handlers; the casts keep the declared union (TS would narrow `null`).
    let nextContext = null as SavedContext | 'bsb' | 'combined' | null;
    let savedContext = null as SavedContext | null;
    let nextConversationId = null as string | null;
    let streamError = null as string | null;
    // One protocol per response, decided by the first frame that belongs to only one of them.
    let protocol = null as 1 | 2 | null;
    let sawFinal = false;
    // v1: `done` freezes the answer. v2: `citations-final` does (`sawFinal`).
    let legacyDone = false;
    // The turn this response belongs to, and whether its `done` matched it (the server's word that
    // the turn is saved).
    let turn = null as { threadId: string; turnId: string } | null;
    let confirmed = false;
    // The save outcome depends only on a matching receipt. Server-confirmed: the partial answer is
    // never written to the cache; the generation of this save is recorded, and the local turn is
    // dropped only by data from a read that starts at or after it.
    const finishSaved = () => {
      const persistentContext =
        savedContext ??
        (nextContext === 'unified' || nextContext === 'knowledge' || nextContext === 'performance'
          ? nextContext
          : null);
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
    };
    // v1 frames (until PR6): one `content` frame, `unified_context`, citations with excerpts.
    const applyLegacyFrame = (frame: LegacyFrame) => {
      // A finished answer is frozen: late text or sources cannot change it.
      if (legacyDone && (frame.type === 'content' || frame.type === 'sources')) return;
      if (frame.ephemeralContexts?.includes('bsb')) setStreamedBsb(true);
      switch (frame.type) {
        case 'unified_context': {
          const frameContext = frame.context;
          nextContext = frameContext as SavedContext | 'bsb' | 'combined';
          if (frameContext !== 'unified') {
            updateAnswer((answer) => ({ ...answer, context: frameContext as ChatContext }));
          }
          return;
        }
        case 'unified_conversation':
          if (isSavedContext(frame.context)) {
            nextConversationId = frame.id;
            savedContext = frame.context;
          }
          return;
        case 'conversation':
        case 'done':
          if (frame.type === 'done') legacyDone = true;
          if (frame.conversationId) nextConversationId = frame.conversationId;
          if (frame.context && isSavedContext(frame.context)) savedContext = frame.context;
          return;
        case 'content': {
          const text = frame.text;
          if (text) updateAnswer((answer) => ({ ...answer, content: answer.content + text }));
          return;
        }
        case 'sources': {
          const citations = frame.sources;
          updateAnswer((answer) => ({ ...answer, citations }));
          return;
        }
        case 'error':
          streamError = frame.message ?? 'The AI could not answer.';
          return;
      }
    };
    try {
      const response = await fetch('/api/ai/unified-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          // v1 reads `context`; v2 reads `scopeHint`. Auto routing picks the source either way.
          context: scopeHint ?? 'auto',
          ...(scopeHint ? { scopeHint } : {}),
          // Only a unified thread takes a follow-up. A pre-unified conversation is read-only (the
          // composer is replaced), so a bare `conversationId` is never sent.
          ...(active ? { threadId: active.id } : {}),
          // A new thread takes the period; an open thread keeps the one it started with (the server
          // ignores a new one).
          ...(isAdmin && !active && (periodChosen || scopeHint === 'performance')
            ? { periodKey, monthsBack }
            : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const payload = (await response.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
        };
        if (payload.code === LEGACY_READ_ONLY_CODE || payload.error === LEGACY_READ_ONLY_CODE) {
          const open = activeRef.current;
          if (open) setReadOnlyKey(conversationKey(open));
          throw new Error(READ_ONLY_MESSAGE);
        }
        throw new Error(payload.error ?? `AI request failed (${response.status}).`);
      }
      for await (const frame of readChatFrames(response.body)) {
        if (controller.signal.aborted)
          throw new DOMException('The request was stopped.', 'AbortError');
        if (frame.protocol === null) continue;
        if (protocol === null) protocol = frame.protocol;
        else if (frame.protocol !== protocol) continue;
        if (frame.protocol === 1) {
          applyLegacyFrame(frame.frame);
          continue;
        }
        // Once the turn is confirmed saved, nothing may change the answer.
        if (confirmed) continue;
        const event = frame.event;
        if (event.type === 'delta') {
          if (!sawFinal) batcher.push(event.text);
          continue;
        }
        // Any other frame must see the text that came before it.
        batcher.flush();
        if (event.type === 'meta') {
          turn = { threadId: event.threadId, turnId: event.turnId };
          nextConversationId = event.threadId;
          savedContext = 'unified';
          continue;
        }
        if (event.type === 'done') {
          // The save receipt: the turn counts as saved only for this turn, after `citations-final`.
          if (event.usesBsb) setStreamedBsb(true);
          updateAnswer((answer) => applyUsesBsb(answer, event.usesBsb));
          if (
            sawFinal &&
            turn &&
            event.threadId === turn.threadId &&
            event.turnId === turn.turnId
          ) {
            // A matching receipt is terminal: later frames or a transport failure change nothing.
            confirmed = true;
            break;
          }
          continue;
        }
        if (event.type === 'sources' && event.sources.some((source) => source.kind === 'bsb')) {
          setStreamedBsb(true);
        }
        if (event.type === 'citations-final') sawFinal = true;
        if (event.type === 'error') {
          // After `citations-final` the answer is validated and only the save failed: that is
          // handled as "not saved" below, not as a failed answer.
          if (!sawFinal) {
            streamError = event.message;
            updateAnswer((answer) => applyStreamEvent(answer, event));
          }
          break;
        }
        updateAnswer((answer) => applyStreamEvent(answer, event));
      }
      batcher.flush();
      if (confirmed) {
        finishSaved();
        return;
      }
      if (streamError) throw new Error(streamError);
      // A stream with no answer frames, or a v2 stream that ends before `citations-final`, was cut
      // off: the draft is not an answer.
      if (protocol === null || (protocol === 2 && !sawFinal))
        throw new Error(DROPPED_STREAM_MESSAGE);
      // Persistence happens between `citations-final` and `done`. Without a `done` for this turn
      // (or with an `error` frame instead) the answer was validated but may not be saved: keep it on
      // screen, say so, and do not select the thread or refetch (a read could replace the local
      // exchange with a history without it).
      if (protocol === 2) {
        updateAnswer(markUnsaved);
        setError(NOT_SAVED_MESSAGE);
        return;
      }
      finishSaved();
    } catch (cause) {
      // A matching receipt already said the turn is saved; a transport failure after it is moot.
      if (confirmed) {
        finishSaved();
        return;
      }
      setQuestion(message);
      if (!controller.signal.aborted) {
        // A TypeError is the browser's own network failure; its text is not for the user.
        const failure =
          cause instanceof TypeError
            ? DROPPED_STREAM_MESSAGE
            : cause instanceof Error
              ? cause.message
              : 'The AI could not answer.';
        setError(failure);
        // A draft is cleared, never left looking like an answer.
        updateAnswer((answer) => failDraft(answer, failure));
      } else {
        updateAnswer(stopAnswer);
      }
    } finally {
      batcher.cancel();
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
          <div className="flex flex-wrap items-center gap-2 border-b px-3 py-3 sm:px-5 lg:hidden">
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
          </div>
          {hasEphemeralBsb ? (
            <p className="border-b px-4 py-2 text-xs text-muted-foreground">
              Approved note excerpts are checked live. They are shown again only while access and
              source version remain valid.
            </p>
          ) : null}
          {active && active.context !== 'unified' ? (
            <p className="border-b px-4 py-2 text-xs text-muted-foreground">
              Continue this saved conversation to bring it into the unified history. New questions
              then search all of your available knowledge within the same thread.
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
                  Ask a question and the assistant searches the knowledge you can access. Your saved
                  conversations are kept in the conversation list.
                </p>
              </div>
            ) : null}
            {messagesQuery.data?.hasEarlier ? (
              <p className="text-center text-xs text-muted-foreground" data-testid="history-capped">
                Only the most recent messages in this conversation are shown.
              </p>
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
                  <AssistantAnswer
                    item={item}
                    streaming={isStreaming && index === messages.length - 1}
                    onRender={index === messages.length - 1 ? scrollToLatest : undefined}
                  />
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
          {activeReadOnly ? (
            <div className="border-t bg-background p-3 sm:p-4" data-testid="read-only-notice">
              <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-3">
                <p className="min-w-0 flex-1 text-sm text-muted-foreground">
                  This conversation was started in an earlier version of the assistant and is
                  read-only.
                </p>
                <Button type="button" onClick={continueInNewChat} disabled={isStreaming}>
                  <MessageSquarePlus className="h-4 w-4" aria-hidden="true" /> Continue in a new
                  chat
                </Button>
              </div>
            </div>
          ) : null}
          <form
            onSubmit={handleSubmit}
            className="border-t bg-background p-3 sm:p-4"
            hidden={activeReadOnly}
          >
            <div className="mx-auto flex max-w-3xl items-end gap-2">
              {isAdmin ? (
                <ReflectionPeriodPopover
                  periodKey={periodKey}
                  monthsBack={monthsBack}
                  existingThread={active !== null}
                  storedPeriod={storedPeriod}
                  onPeriodKeyChange={(value) => {
                    setPeriodKey(value);
                    setPeriodChosen(true);
                  }}
                  onMonthsBackChange={(value) => {
                    setMonthsBack(value);
                    setPeriodChosen(true);
                  }}
                  disabled={isStreaming}
                />
              ) : null}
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
              {/* Stop and Send are separate elements (keys): reusing one DOM node would let the abort
                  turn this button into a submit button before the click's default action runs, and
                  that submit would send the restored question again. */}
              {isStreaming ? (
                <Button
                  key="stop"
                  type="button"
                  variant="outline"
                  onClick={(event) => {
                    event.preventDefault();
                    abortRef.current?.abort();
                  }}
                  aria-label="Stop answering"
                >
                  <Square className="h-4 w-4" aria-hidden="true" />
                </Button>
              ) : (
                <Button
                  key="send"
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
