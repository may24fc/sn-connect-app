'use client';

import * as React from 'react';

export type MarkdownBlock =
  | { type: 'paragraph'; lines: string[] }
  | { type: 'list'; items: string[] }
  | { type: 'heading'; level: 2 | 3 | 4; text: string }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'code'; code: string; lang?: string };

/**
 * Legacy line parser, used by `CitedContent` (it splices citation chips into these blocks).
 * Supports paragraphs, `-`/`*` lists, `##`-`####` headings, blockquotes and fenced code.
 * New AI answer rendering goes through `MarkdownContent` instead.
 * Handles blank-line separation and inline `- ` / `* ` list items.
 */
export function parseMarkdownBlocks(content: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const lines = content.replace(/\r/g, '').split('\n');
  let paragraphLines: string[] = [];
  let listItems: string[] = [];
  let quoteLines: string[] = [];
  let codeFenceLang: string | undefined;
  let codeLines: string[] = [];

  function flushParagraph(): void {
    if (paragraphLines.length > 0) {
      blocks.push({ type: 'paragraph', lines: [...paragraphLines] });
      paragraphLines = [];
    }
  }

  function flushList(): void {
    if (listItems.length > 0) {
      blocks.push({ type: 'list', items: [...listItems] });
      listItems = [];
    }
  }

  function flushQuote(): void {
    if (quoteLines.length > 0) {
      blocks.push({ type: 'blockquote', lines: [...quoteLines] });
      quoteLines = [];
    }
  }

  function flushAll(): void {
    flushParagraph();
    flushList();
    flushQuote();
  }

  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();

    if (codeFenceLang !== undefined) {
      if (/^```/.test(trimmedLine)) {
        blocks.push(
          codeFenceLang
            ? { type: 'code', code: codeLines.join('\n'), lang: codeFenceLang }
            : { type: 'code', code: codeLines.join('\n') }
        );
        codeFenceLang = undefined;
        codeLines = [];
      } else {
        codeLines.push(rawLine);
      }
      continue;
    }

    if (/^```/.test(trimmedLine)) {
      flushAll();
      const langCandidate = trimmedLine.replace(/^```\s*/, '').trim();
      codeFenceLang = langCandidate === '' ? '' : langCandidate;
      codeLines = [];
      continue;
    }

    if (trimmedLine === '') {
      flushAll();
      continue;
    }

    const headingMatch = trimmedLine.match(/^(#{2,4})\s+(.+)$/);
    if (headingMatch) {
      flushAll();
      const headingHashes = headingMatch[1] ?? '##';
      const headingText = headingMatch[2] ?? '';
      blocks.push({
        type: 'heading',
        level: headingHashes.length as 2 | 3 | 4,
        text: headingText.trim(),
      });
      continue;
    }

    if (/^>\s?/.test(trimmedLine)) {
      flushParagraph();
      flushList();
      quoteLines.push(trimmedLine.replace(/^>\s?/, '').trim());
      continue;
    }

    if (/^[-*]\s+/.test(trimmedLine)) {
      flushParagraph();
      flushQuote();
      listItems.push(trimmedLine.replace(/^[-*]\s+/, ''));
      continue;
    }

    flushList();
    flushQuote();
    paragraphLines.push(trimmedLine);
  }

  if (codeFenceLang !== undefined) {
    blocks.push(
      codeFenceLang
        ? { type: 'code', code: codeLines.join('\n'), lang: codeFenceLang }
        : { type: 'code', code: codeLines.join('\n') }
    );
  }

  flushAll();
  return blocks;
}

/** Renders **bold** inline markdown within a plain text string. */
export function renderInlineRich(text: string): React.ReactNode {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  if (parts.length === 1) return text;
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith('**') && part.endsWith('**')) {
          return (
            <strong key={i} className="font-semibold">
              {part.slice(2, -2)}
            </strong>
          );
        }
        if (part.startsWith('`') && part.endsWith('`')) {
          return (
            <code key={i} className="rounded bg-muted/30 px-1 py-[2px] font-mono text-[0.92em]">
              {part.slice(1, -1)}
            </code>
          );
        }
        return part ? <React.Fragment key={i}>{part}</React.Fragment> : null;
      })}
    </>
  );
}

/**
 * The AI answer renderer (react-markdown + GFM). The line parser above stays for
 * `CitedContent`, which splices citation chips into its blocks.
 */
export {
  MarkdownContent,
  type MarkdownCitations,
  type MarkdownContentProps,
  type MarkdownLinkPolicy,
} from './markdown-content';
