'use client';

import { requestInvalidate } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Source citation matching the API response structure */
export interface SourceCitation {
  /** Numeric ID matching the [n] marker in the text (1-indexed) */
  id: number;
  /** UUID of the source document */
  sourceId: string;
  /** Display name of the source (e.g., "Employee Handbook.pdf") */
  sourceName: string;
  /** Verbatim excerpt from the source document */
  exactQuote: string;
  /** The actual text from the AI response that cited this source */
  citedText?: string;
  /** Similarity/relevance score (0-1) */
  relevanceScore: number;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** Citations for this message (for assistant messages) */
  citations?: Array<SourceCitation>;
  timestamp: Date;
  /** True while the assistant message is still being streamed. */
  isStreaming?: boolean;
}

export interface UseAIChatOptions {
  /** Seed the conversation with existing messages (e.g. a welcome message). */
  initialMessages?: Array<Message>;
  /** Conversation ID for database persistence. When set, messages are persisted via the API. */
  conversationId?: string | null;
  /** Called when a non-recoverable error occurs. */
  onError?: (error: Error) => void;
}

interface UseAIChatReturn {
  messages: Array<Message>;
  sendMessage: (content: string, overrideConversationId?: string | null, mode?: 'standard' | 'bsb') => Promise<void>;
  isLoading: boolean;
  error: Error | null;
  clearHistory: () => void;
  /** Abort an in-flight streaming response. */
  abort: () => void;
  /** Load messages from DB for a given conversation */
  loadMessages: (conversationId: string) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Stream chunk types (mirrors API contract)
// ---------------------------------------------------------------------------

interface StreamChunkContent {
  type: 'content';
  text: string;
}

interface StreamChunkSources {
  type: 'sources';
  sources: Array<SourceCitation>;
}

interface StreamChunkError {
  type: 'error';
  message: string;
}

interface StreamChunkDone {
  type: 'done';
}

type StreamChunk = StreamChunkContent | StreamChunkSources | StreamChunkError | StreamChunkDone;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function generateMessageId(): string {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Parse a single SSE `data:` line into a StreamChunk.
 * Returns null for keep-alive or unparseable lines.
 */
function parseSSELine(line: string): StreamChunk | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('data:')) {
    return null;
  }
  const payload = trimmed.slice(5).trim();
  if (payload === '[DONE]') {
    return { type: 'done' };
  }
  try {
    return JSON.parse(payload) as StreamChunk;
  } catch {
    return null;
  }
}

/**
 * Parse the completed AI response to extract the actual text around each [n]
 * citation marker. This lets the Sources panel display what the AI wrote when
 * referencing a source, instead of showing the raw document chunk.
 */
function extractCitedTextsFromResponse(response: string): Map<number, string> {
  const citedTexts = new Map<number, string[]>();

  // Split into sentences — handles period/exclamation/question + newlines
  const sentences = response.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim());

  for (const sentence of sentences) {
    const matches = [...sentence.matchAll(/\[(\d+)\]/g)];
    for (const match of matches) {
      const citId = Number.parseInt(match[1] ?? '0', 10);
      // Remove ALL citation markers for a clean display sentence
      const cleanText = sentence.replace(/\s*\[\d+\]/g, '').trim();
      if (cleanText) {
        if (!citedTexts.has(citId)) {
          citedTexts.set(citId, []);
        }
        citedTexts.get(citId)?.push(cleanText);
      }
    }
  }

  const result = new Map<number, string>();
  for (const [id, texts] of citedTexts) {
    // Deduplicate and show up to 3 cited sentences joined by ellipsis
    const unique = [...new Set(texts)].slice(0, 3);
    result.set(id, unique.join(' … '));
  }

  return result;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useAIChat(options?: UseAIChatOptions): UseAIChatReturn {
  const { initialMessages = [], conversationId, onError } = options ?? {};

  const [messages, setMessages] = useState<Array<Message>>(initialMessages);
  const [error, setError] = useState<Error | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const conversationIdRef = useRef<string | null | undefined>(conversationId);
  conversationIdRef.current = conversationId;
  const queryClient = useQueryClient();

  // -----------------------------------------------------------------------
  // Core streaming logic wrapped in useMutation for TanStack Query integration
  // -----------------------------------------------------------------------
  const mutation = useMutation<void, Error, { content: string; conversationId?: string | null; mode?: 'standard' | 'bsb' }>({
    mutationFn: async ({ content, conversationId: overrideConversationId, mode }) => {
      setError(null);

      // Append the user message immediately (optimistic).
      const userMessage: Message = {
        id: generateMessageId(),
        role: 'user',
        content,
        timestamp: new Date(),
      };

      const assistantMessageId = generateMessageId();
      const assistantMessage: Message = {
        id: assistantMessageId,
        role: 'assistant',
        content: '',
        timestamp: new Date(),
        isStreaming: true,
      };

      setMessages((prev) => [...prev, userMessage, assistantMessage]);

      // Build the conversation history to send to the API.
      // Use the current messages state + the new user message.
      const historyForApi = [...messages, userMessage].map((m) => ({
        role: m.role,
        content: m.content,
      }));

      // Set up abort controller for cancellation support.
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const response = await fetch(mode === 'bsb' ? '/api/bsb/chat' : '/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: historyForApi,
          ...(mode !== 'bsb' && (overrideConversationId ?? conversationIdRef.current)
            ? { conversationId: overrideConversationId ?? conversationIdRef.current }
            : {}),
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorBody = await response.json().catch(() => null);
        const errorMessage =
          (errorBody as { error?: string } | null)?.error ??
          `Chat request failed (${response.status})`;
        throw new Error(errorMessage);
      }

      const body = response.body;
      if (!body) {
        throw new Error('Response body is empty');
      }

      // Read the stream.
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let collectedCitations: Array<SourceCitation> | undefined;
      let fullResponseText = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });

          // SSE lines are separated by double newlines, but individual
          // `data:` lines are separated by single newlines.
          const lines = buffer.split('\n');
          // Keep the last (potentially incomplete) line in the buffer.
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const chunk = parseSSELine(line);
            if (!chunk) continue;

            switch (chunk.type) {
              case 'content': {
                // Track the full response for cited-text extraction later.
                fullResponseText += chunk.text;
                // Append streamed text to the assistant message.
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === assistantMessageId ? { ...m, content: m.content + chunk.text } : m
                  )
                );
                break;
              }
              case 'sources': {
                collectedCitations = chunk.sources;
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === assistantMessageId ? { ...m, citations: chunk.sources } : m
                  )
                );
                break;
              }
              case 'error': {
                throw new Error(chunk.message);
              }
              case 'done': {
                // Stream finished; mark the message as no longer streaming.
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === assistantMessageId
                      ? {
                          ...m,
                          isStreaming: false,
                          ...(collectedCitations ? { citations: collectedCitations } : {}),
                        }
                      : m
                  )
                );
                break;
              }
            }
          }
        }

        // Handle any remaining buffer content after stream ends.
        if (buffer.trim()) {
          const chunk = parseSSELine(buffer);
          if (chunk?.type === 'content') {
            fullResponseText += chunk.text;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMessageId ? { ...m, content: m.content + chunk.text } : m
              )
            );
          }
        }

        // Extract which sentences in the response cite each source.
        // This lets the Sources panel show what the AI actually wrote when
        // referencing a particular source, instead of the raw document chunk.
        if (fullResponseText && collectedCitations?.length) {
          const citedTextMap = extractCitedTextsFromResponse(fullResponseText);
          if (citedTextMap.size > 0) {
            const updatedCitations = collectedCitations.map((c) => {
              const citedText = citedTextMap.get(c.id);
              return {
                ...c,
                ...(citedText !== undefined && { citedText }),
              };
            });
            collectedCitations = updatedCitations;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMessageId ? { ...m, citations: updatedCitations } : m
              )
            );
          }
        }

        // Ensure the streaming flag is cleared even if no explicit `done` chunk was sent.
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantMessageId ? { ...m, isStreaming: false } : m))
        );
      } finally {
        reader.releaseLock();
        abortControllerRef.current = null;
      }
    },

    onError: (err: Error) => {
      // If the request was intentionally aborted, don't surface it as an error.
      if (err.name === 'AbortError') {
        // Mark any streaming message as finished.
        setMessages((prev) => prev.map((m) => (m.isStreaming ? { ...m, isStreaming: false } : m)));
        return;
      }

      setError(err);
      onError?.(err);

      // Remove the empty assistant placeholder on error.
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (last?.role === 'assistant' && last.isStreaming && !last.content) {
          return prev.slice(0, -1);
        }
        // If the assistant had partial content, keep it but mark as not streaming.
        return prev.map((m) => (m.isStreaming ? { ...m, isStreaming: false } : m));
      });
    },

    onSettled: () => {
      requestInvalidate(queryClient, [queryKeys.aiKnowledge.chat()]);
    },
  });

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  const sendMessage = useCallback(
    async (content: string, overrideConversationId?: string | null, mode: 'standard' | 'bsb' = 'standard'): Promise<void> => {
      const trimmed = content.trim();
      if (!trimmed) return;
      if (mutation.isPending) return;

      await mutation.mutateAsync({ content: trimmed, conversationId: overrideConversationId ?? null, mode });
    },
    [mutation]
  );

  const clearHistory = useCallback((): void => {
    // Abort any in-flight request.
    abortControllerRef.current?.abort();
    setMessages(initialMessages);
    setError(null);
  }, [initialMessages]);

  const abort = useCallback((): void => {
    abortControllerRef.current?.abort();
  }, []);

  const loadMessages = useCallback(async (convId: string): Promise<void> => {
    try {
      const res = await fetch(`/api/ai/conversations/${convId}/messages`);
      if (!res.ok) {
        throw new Error('Failed to load messages');
      }
      const json = await res.json();
      const loaded: Array<Message> = (json.data ?? []).map(
        (m: { id: string; role: 'user' | 'assistant'; content: string; citations?: unknown; created_at: string }) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          citations: m.citations as Array<SourceCitation> | undefined,
          timestamp: new Date(m.created_at),
        })
      );
      setMessages(loaded);
    } catch (e) {
      onError?.(e instanceof Error ? e : new Error('Failed to load messages'));
    }
  }, [onError]);

  return {
    messages,
    sendMessage,
    isLoading: mutation.isPending,
    error,
    clearHistory,
    abort,
    loadMessages,
  };
}
