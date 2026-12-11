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
};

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
  };
}

/** True when any message is Business Second Brain content, which is permission-sensitive. */
export function hasBsbContent(messages: Message[]): boolean {
  return messages.some(
    (item) =>
      item.context === 'bsb' || item.citations?.some((citation) => citation.context === 'bsb')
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
