import { type StreamSource, streamSourceSchema } from '@/lib/ai/rag/stream-events';
import { z } from 'zod';

export type ChatContext = 'auto' | 'knowledge' | 'bsb' | 'performance';
export type SavedContext = 'unified' | 'knowledge' | 'performance';
export type Conversation = {
  id: string;
  context: SavedContext;
  title: string;
  updatedAt: string;
  periodKey?: string;
  monthsBack?: number;
};
export type Citation = { id: number; sourceName: string; exactQuote: string; context?: string };
export type Message = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  citations?: Citation[];
  status?: string;
  context?: ChatContext | 'combined';
  redacted?: boolean;
  /**
   * v2 answers (the streamed or reloaded RAG pipeline). `sources` are what the server sent for the
   * turn; `validCitations` is set by `citations-final` (or on reload) and its absence means the
   * text is still an unchecked draft: no chips, no live links.
   */
  v2?: true;
  sources?: StreamSource[];
  validCitations?: number[];
  /** The latest status frame, shown only until the first text arrives. */
  statusLine?: { phase: string; label: string };
  /** A fixed server message when the turn failed (v2 `error` frame). */
  errorMessage?: string;
};

const reloadedSourcesSchema = z.array(streamSourceSchema).max(50);
const validCitationsSchema = z.array(z.number().int().min(1)).max(200);

export function parseMessage(value: unknown, fallbackContext: SavedContext): Message | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.role !== 'user' && row.role !== 'assistant') return null;
  return {
    id: String(row.id ?? crypto.randomUUID()),
    role: row.role,
    content: String(row.content ?? ''),
    ...(Array.isArray(row.citations) ? { citations: row.citations as Citation[] } : {}),
    ...(typeof row.status === 'string' ? { status: row.status } : {}),
    ...(typeof row.context === 'string'
      ? { context: row.context as ChatContext | 'combined' }
      : fallbackContext !== 'unified'
        ? { context: fallbackContext }
        : {}),
    ...(row.redacted === true ? { redacted: true } : {}),
    ...parseV2Fields(row),
  };
}

/**
 * A reloaded v2 turn carries `answerVersion: 2`, its `sources`, and optionally `validCitations`.
 * The server stored the text after validating its markers, so when `validCitations` is absent every
 * source number counts as valid.
 */
function parseV2Fields(row: Record<string, unknown>): Partial<Message> {
  if (row.answerVersion !== 2) return {};
  const parsedSources = reloadedSourcesSchema.safeParse(row.sources ?? []);
  const sources = parsedSources.success ? parsedSources.data : [];
  const parsedValid = validCitationsSchema.safeParse(row.validCitations);
  return {
    v2: true,
    sources,
    validCitations: parsedValid.success ? parsedValid.data : sources.map((source) => source.n),
  };
}

/** True when any message is Business Second Brain content, which is permission-sensitive. */
export function hasBsbContent(messages: Message[]): boolean {
  return messages.some(
    (item) =>
      item.context === 'bsb' ||
      item.citations?.some((citation) => citation.context === 'bsb') ||
      item.sources?.some((source) => source.kind === 'bsb')
  );
}

export function conversationKey(conversation: Pick<Conversation, 'id' | 'context'>): string {
  return `${conversation.context}:${conversation.id}`;
}

export function isSameConversation(
  a: Pick<Conversation, 'id' | 'context'> | null | undefined,
  b: Pick<Conversation, 'id' | 'context'>
): boolean {
  return a?.id === b.id && a.context === b.context;
}
