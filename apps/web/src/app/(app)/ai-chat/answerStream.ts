import type { SourceKind, StreamEvent } from '@/lib/ai/rag/stream-events';
import type { Message } from './chatTypes';

/**
 * How a v2 answer moves through its stream, as pure functions over one assistant `Message`.
 *
 * The streamed text is a draft. It becomes the answer only when `citations-final` arrives, because
 * that frame is how the server says which markers survived validation (D13) and, for an answer
 * with no valid citation, supplies the text that was actually persisted.
 *
 *   draft      `v2` and no `validCitations`: text may still change; no chips, links inert
 *   final      `validCitations` set: the server-validated answer
 *   failed     an `error` frame or a dropped stream before `citations-final`: the draft is cleared
 *   stopped    the user pressed Stop: the partial draft stays, labelled, and is never final
 */

/** True while the text is an unchecked draft (a v2 answer that `citations-final` has not closed). */
export function isDraft(message: Message): boolean {
  return message.v2 === true && message.validCitations === undefined;
}

/** Appends delta text. Ignored once the answer is final: nothing may follow `citations-final`. */
export function appendDelta(message: Message, text: string): Message {
  if (message.validCitations !== undefined || message.status === 'error') return message;
  const { statusLine: _statusLine, ...rest } = message;
  return { ...rest, v2: true, content: message.content + text };
}

/** Applies every v2 frame except `delta` (those go through the frame batcher). */
export function applyStreamEvent(message: Message, event: StreamEvent): Message {
  switch (event.type) {
    case 'status':
      return message.validCitations === undefined && !message.content
        ? { ...message, v2: true, statusLine: { phase: event.phase, label: event.label } }
        : message;
    case 'sources':
      // Once finalized the sources are frozen: a late frame must not change what the chips open.
      return message.validCitations === undefined
        ? { ...message, v2: true, sources: event.sources }
        : message;
    case 'citations-final': {
      // The first one closes the answer; a repeat cannot reopen or rewrite it.
      if (message.validCitations !== undefined) return message;
      const known = new Set((message.sources ?? []).map((source) => source.n));
      const { statusLine: _statusLine, ...rest } = message;
      return {
        ...rest,
        v2: true,
        // The server's replacement text is the persisted answer: it replaces the draft whole, so no
        // frame shows a mix of the two.
        content: event.replaceText ?? message.content,
        // A chip needs a source to open, so only numbers the server also sent are kept.
        validCitations: event.valid.filter((n) => known.has(n)),
      };
    }
    case 'error':
      return failDraft(message, event.message);
    default:
      // meta and done carry ids the caller reads; they do not change the message.
      return message;
  }
}

/**
 * A terminal failure. A draft is cleared, never kept as if it were an answer; a final answer keeps
 * its text (the failure came after it was validated).
 */
export function failDraft(message: Message, errorMessage: string): Message {
  const { statusLine: _statusLine, ...rest } = message;
  return {
    ...rest,
    status: 'error',
    errorMessage,
    content: isDraft(message) ? '' : message.content,
  };
}

/** The user pressed Stop: keep what was shown, mark it, and leave it an unchecked draft. */
export function stopAnswer(message: Message): Message {
  const { statusLine: _statusLine, ...rest } = message;
  return { ...rest, status: 'aborted' };
}

const KIND_LABELS: Record<SourceKind, string> = {
  knowledge: 'Documents',
  bsb: 'Meeting notes',
  performance: '5% Reflections',
};

export function sourceKindLabel(kind: SourceKind): string {
  return KIND_LABELS[kind];
}

/** "Documents · Meeting notes": the kinds an answer drew on, in the order they were first cited. */
export function answerKindsLabel(message: Message): string | null {
  if (!message.sources?.length) return null;
  const kinds: SourceKind[] = [];
  for (const source of message.sources) {
    if (!kinds.includes(source.kind)) kinds.push(source.kind);
  }
  return kinds.map(sourceKindLabel).join(' · ');
}

/** The stream ended after `citations-final` but the server never confirmed it saved the turn. */
export function markUnsaved(message: Message): Message {
  const { statusLine: _statusLine, ...rest } = message;
  return { ...rest, unsaved: true };
}

/** Records the server's meeting-notes flag on the answer (from `meta` or `done`). */
export function applyUsesBsb(message: Message, usesBsb: boolean | undefined): Message {
  return usesBsb === true && message.usesBsb !== true ? { ...message, usesBsb: true } : message;
}
