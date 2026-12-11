import { renderCatalog, renderTopicCatalog } from '@/lib/ai/rag/catalog';
import { abstentionAnswer } from '@/lib/ai/rag/generate';
import { escapeInlineMarkdown } from '@/lib/ai/rag/markdown-escape';
import { renderTargetOptions } from '@/lib/ai/rag/summarize';
import type { RetrievedChunk } from '@/lib/ai/rag/types';
import { MarkdownContent } from '@hr-portal/ui/utils/markdown';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

/**
 * #11 and S2: server-written answers that embed document text (catalog, topic view, abstention,
 * disambiguation) must render it as literal text in the shared renderer: no anchors, images or
 * formatting from a title, description or snippet. Inputs are fictional.
 */

const HOSTILE = [
  'Visit https://exfil.example/a?q=1 now',
  'see www.exfil.example/path',
  'mail someone@exfil.example today',
  '**bold** _em_ ~~gone~~ `code`',
  '[click](https://exfil.example) ![img](https://exfil.example/i.png)',
  '<b>tag</b> <img src=x>',
  '1986. Looks like a list',
  '- also a list',
];

function renderMd(content: string): HTMLElement {
  return render(<MarkdownContent content={content} />).container;
}

/** Formatting the server itself writes (dates in italics, a numbered topic list). */
function expectLiteral(container: HTMLElement, allowed: { em?: number; ol?: number } = {}): void {
  expect(container.querySelectorAll('a').length).toBe(0);
  expect(container.querySelectorAll('img').length).toBe(0);
  expect(container.querySelectorAll('del, code').length).toBe(0);
  expect(container.querySelectorAll('em').length).toBe(allowed.em ?? 0);
  expect(container.querySelectorAll('ol').length).toBe(allowed.ol ?? 0);
  expect(container.querySelectorAll('ul ul, ol ol, li ol, li ul').length).toBe(0);
}

/** Visible text, without the invisible word joiners that break autolinks. */
function textOf(container: HTMLElement): string {
  return (container.textContent ?? '').replaceAll('\u2060', '');
}

function chunk(title: string, text: string, n: number): RetrievedChunk {
  return {
    kind: 'knowledge',
    chunkId: `0e1a3c51-5555-4f55-9f55-${String(n).padStart(12, '0')}`,
    sourceId: `0e1a3c51-5555-4f55-9f55-${String(100 + n).padStart(12, '0')}`,
    sourceTitle: title,
    sourceVersion: '2026-10-01T00:00:00+00:00',
    sourceRevision: null,
    chunkIndex: 0,
    chunkText: text,
    metadata: null,
    startOffset: null,
    endOffset: null,
    contentSha256: null,
    similarity: 0.5,
    vectorRank: 1,
    ftsRank: 1,
    rrfScore: 1 / (60 + n),
  };
}

describe('escapeInlineMarkdown in the shared renderer', () => {
  it.each(HOSTILE)('renders %s as literal text', (input) => {
    const container = renderMd(`- **${escapeInlineMarkdown(input)}** — x`);
    expectLiteral(container);
    // Only the wrapping bold the server wrote.
    expect(container.querySelectorAll('strong').length).toBe(1);
    expect(textOf(container)).toContain(
      input
        .replace(/<[^>]*>/g, '')
        .trim()
        .slice(0, 6)
    );
  });
});

describe('server-written answers render document text literally', () => {
  it('catalog: titles and descriptions (#11)', () => {
    const md = renderCatalog({
      documents: {
        total: HOSTILE.length,
        items: HOSTILE.map((text, i) => ({
          title: `Doc ${i} ${text}`,
          description: text,
          tags: [],
          updatedAt: '2026-10-01T00:00:00+00:00',
        })),
      },
      notes: null,
    });
    const container = renderMd(md);
    expectLiteral(container, { em: HOSTILE.length });
    expect(container.querySelectorAll('strong').length).toBe(HOSTILE.length);
    expect(textOf(container)).toContain('https://exfil.example/a?q=1');
  });

  it('topic view: titles, snippets and the echoed topic (#11)', () => {
    const groups = HOSTILE.map((text, i) => ({ chunk: chunk(text, text, i), hits: 1 }));
    const container = renderMd(renderTopicCatalog('https://exfil.example/topic', groups));
    expectLiteral(container, { ol: 1 });
    expect(container.querySelectorAll('strong').length).toBe(HOSTILE.length);
    expect(textOf(container)).toContain('www.exfil.example/path');
  });

  it('abstention suggestions (S2)', () => {
    const container = renderMd(abstentionAnswer(HOSTILE.slice(0, 3)));
    expectLiteral(container);
    expect(container.querySelectorAll('strong').length).toBe(0);
    expect(textOf(container)).toContain('someone@exfil.example');
  });

  it('abstention suggestions: formatting in a title stays literal (S2)', () => {
    const container = renderMd(abstentionAnswer(HOSTILE.slice(3, 6)));
    expectLiteral(container);
    expect(container.querySelectorAll('strong').length).toBe(0);
    expect(textOf(container)).toContain('**bold**');
  });

  it('disambiguation options', () => {
    const md = renderTargetOptions(
      HOSTILE.map((title, i) => ({
        kind: 'knowledge' as const,
        sourceId: `id-${i}`,
        title,
        score: 0.5,
      })),
      escapeInlineMarkdown
    );
    const container = renderMd(md);
    expect(container.querySelectorAll('a, img, em, del, code').length).toBe(0);
    expect(container.querySelectorAll('strong').length).toBe(0);
  });
});
