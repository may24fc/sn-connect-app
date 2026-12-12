'use client';

import type { StreamSource } from '@/lib/ai/rag/stream-events';
import { Badge, Button, MarkdownContent, TextShimmer } from '@hr-portal/ui';
import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { allowedLegacyLinkHrefs, allowedLinkHrefs } from './answerLinks';
import { answerKindsLabel, isDraft, sourceKindLabel } from './answerStream';
import type { ChatContext, Citation, Message } from './chatTypes';

/** Per-answer label for turns saved before the v2 pipeline (they have no source kinds). */
const legacyContextNames: Record<ChatContext | 'combined', string> = {
  auto: 'All available knowledge',
  knowledge: 'Knowledge base',
  bsb: 'Business Second Brain',
  performance: '5% Reflections',
  combined: 'Multiple sources',
};

const legacySourceContextNames: Record<string, string> = {
  knowledge: 'Knowledge base',
  bsb: 'Business Second Brain',
  performance: '5% Reflections',
};

/** Collapsible "Sources (n)" list under an answer. A citation chip opens it and marks its source. */
function AnswerSources({
  messageId,
  sources,
  citations,
  selected,
  onSelectedHandled,
}: {
  messageId: string;
  sources: ReadonlyArray<StreamSource>;
  citations: ReadonlyArray<Citation>;
  /** A source number a chip asked to show; the list opens and scrolls to it. */
  selected: { n: number; tick: number } | null;
  onSelectedHandled: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState<number | null>(null);
  const regionId = useId();
  const items = useRef(new Map<number, HTMLLIElement>());

  useEffect(() => {
    if (!selected) return;
    setOpen(true);
    setHighlighted(selected.n);
    onSelectedHandled();
  }, [selected, onSelectedHandled]);

  // Once the list is visible, bring the chosen source into view and give it focus.
  useEffect(() => {
    if (!(open && highlighted !== null)) return;
    const node = items.current.get(highlighted);
    node?.scrollIntoView({ block: 'nearest' });
    node?.focus({ preventScroll: true });
  }, [open, highlighted]);

  const count = sources.length || citations.length;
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
        Sources ({count})
      </Button>
      <section id={regionId} aria-label="Sources" hidden={!open}>
        <ul className="mt-2 space-y-2">
          {sources.map((source) => (
            <li
              key={`${messageId}:${source.n}`}
              ref={(node) => {
                if (node) items.current.set(source.n, node);
                else items.current.delete(source.n);
              }}
              tabIndex={-1}
              data-source-n={source.n}
              className={`rounded-md px-1.5 py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                highlighted === source.n ? 'bg-primary-muted ring-1 ring-primary/30' : ''
              }`}
            >
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-medium tabular-nums text-muted-foreground">[{source.n}]</span>
                <Badge variant="outline" className="px-2 py-0 text-[0.6875rem]">
                  {sourceKindLabel(source.kind)}
                </Badge>
                <strong className="min-w-0 break-words">{source.title}</strong>
              </span>
              {source.locator ? (
                <span className="mt-0.5 block break-words text-muted-foreground">
                  {source.locator}
                </span>
              ) : null}
            </li>
          ))}
          {sources.length === 0
            ? citations.map((citation) => (
                <li key={`${messageId}:${citation.id}`}>
                  <strong>{citation.sourceName}</strong>
                  {citation.context ? (
                    <span className="ml-2 text-muted-foreground">
                      {legacySourceContextNames[citation.context] ?? citation.context}
                    </span>
                  ) : null}
                  <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                    {citation.exactQuote}
                  </p>
                </li>
              ))
            : null}
        </ul>
      </section>
    </div>
  );
}

/** "Thinking…" and, when the server sent one, the status line; shown only until the first text. */
function WaitingState({ item, streaming }: { item: Message; streaming: boolean }) {
  if (!streaming || item.status === 'error') return null;
  return (
    <div className="space-y-1">
      <TextShimmer status>Thinking…</TextShimmer>
      {item.statusLine ? (
        <div>
          <TextShimmer as="p" className="text-xs">
            {item.statusLine.label}
          </TextShimmer>
        </div>
      ) : null}
    </div>
  );
}

/** Says that the text is still a draft: while it streams, or when Stop cut it short. */
function DraftNote({ item, streaming }: { item: Message; streaming: boolean }) {
  if (!(item.content && isDraft(item))) return null;
  const stopped = item.status === 'aborted';
  if (!(streaming || stopped)) return null;
  return (
    <p className="text-xs text-muted-foreground" data-testid="draft-note">
      {stopped
        ? 'Stopped before its sources were checked: treat this as an unchecked draft.'
        : 'Draft: sources and links are checked when the answer finishes.'}
    </p>
  );
}

/**
 * One assistant answer: the waiting state, the (draft or final) text, its kind label and sources.
 * v1 turns render as they always did; v2 turns add the status line, a draft note, citation chips
 * and link validation.
 */
export function AssistantAnswer({
  item,
  streaming,
  onRender,
}: {
  item: Message;
  /** This is the answer being streamed right now. */
  streaming: boolean;
  onRender?: (() => void) | undefined;
}) {
  const [selected, setSelected] = useState<{ n: number; tick: number } | null>(null);
  const tick = useRef(0);
  const sources = item.sources;
  const draft = isDraft(item);
  const kindsLabel = item.v2
    ? answerKindsLabel(item)
    : item.context && item.context !== 'auto'
      ? legacyContextNames[item.context]
      : null;

  const validSet = useMemo(
    () => (item.v2 && !draft ? new Set(item.validCitations ?? []) : null),
    [item.v2, draft, item.validCitations]
  );
  const titles = useMemo(
    () => new Map((sources ?? []).map((source) => [source.n, source.title])),
    [sources]
  );
  const labelFor = useCallback(
    (n: number) => (titles.has(n) ? `Source ${n}: ${titles.get(n)}` : `Source ${n}`),
    [titles]
  );
  const onSelect = useCallback((n: number) => {
    tick.current += 1;
    setSelected({ n, tick: tick.current });
  }, []);
  const clearSelected = useCallback(() => setSelected(null), []);
  const citations = useMemo(
    () => (item.v2 ? { valid: validSet, onSelect, labelFor } : undefined),
    [item.v2, validSet, onSelect, labelFor]
  );
  const legacyCitations = item.citations;
  // Every answer, v1 and saved ones included, only links to a URL that a source of its own turn
  // names. A v2 draft and a v1 answer that is still streaming have no checked sources yet: inert.
  const linkPolicy = useMemo(
    () =>
      item.v2
        ? draft
          ? ('inert' as const)
          : { allowedHrefs: allowedLinkHrefs(sources ?? []) }
        : streaming
          ? ('inert' as const)
          : { allowedHrefs: allowedLegacyLinkHrefs(legacyCitations ?? []) },
    [item.v2, draft, sources, streaming, legacyCitations]
  );

  return (
    <div className="space-y-2 text-sm">
      {kindsLabel ? <Badge variant="outline">{kindsLabel}</Badge> : null}
      {item.content ? (
        <MarkdownContent
          content={item.content}
          // Throttled parsing is for a draft only. The moment the answer is validated (or its text is
          // replaced) text, chips and link policy must change in the same render.
          streaming={streaming && draft}
          onRender={onRender}
          citations={citations}
          linkPolicy={linkPolicy}
        />
      ) : (
        <WaitingState item={item} streaming={streaming} />
      )}
      <DraftNote item={item} streaming={streaming} />
      {item.redacted ? <Badge variant="outline">Source access changed</Badge> : null}
      {item.status === 'error' ? <Badge variant="destructive">Answer failed</Badge> : null}
      {item.status === 'aborted' ? <Badge variant="outline">Stopped</Badge> : null}
      {item.unsaved ? <Badge variant="outline">Not saved</Badge> : null}
      {item.content && (sources?.length || item.citations?.length) ? (
        <AnswerSources
          messageId={item.id}
          sources={sources ?? []}
          citations={item.citations ?? []}
          selected={selected}
          onSelectedHandled={clearSelected}
        />
      ) : null}
    </div>
  );
}
