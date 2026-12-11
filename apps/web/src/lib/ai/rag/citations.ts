import type { Nodes, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import type { CitationRecord, ContextSource } from './types';

/**
 * D13: the server streams deltas raw, then validates `[n]` markers once at the end. A marker is
 * kept only when n is a source that was actually sent this turn; every other marker is removed.
 *
 * #8 (round 2): markers are found with the renderer's own parse (mdast through remark-parse and
 * remark-gfm, the stack react-markdown and the shared `MarkdownContent` use), so validation sees
 * exactly what a reader sees. Only rendered text counts: text nodes, and numeric reference links
 * and definitions, which the renderer turns back into literal text. Code (fenced, indented, inline,
 * including code inside blockquotes and lists), link destinations and link titles are not prose. Link text and image alt text (the renderer shows images as their alt) are prose,
 * so `[see [9]](url)` and `![see [9]](x.png)` count. The eval scores with this function.
 */

export interface CitationValidation {
  /** The answer with invalid markers removed. */
  text: string;
  /** Distinct valid source numbers, in order of first use. */
  valid: Array<number>;
  /** Distinct removed numbers, in order of first appearance. */
  removed: Array<number>;
  /** How many marker numbers were removed in total (for the removed-marker rate). */
  removedCount: number;
  /** How many marker numbers appeared in total. */
  markerCount: number;
}

/**
 * A marker as written in the source of a rendered text span: `[1]`, `[ 1 ]`, `[1, 2]`, with the
 * brackets possibly escaped (`\[1\]`) or written as character references (`&#91;`, `&lbrack;`),
 * all of which render as a bracket.
 */
const OPEN = String.raw`(?:\\?\[|&#0*91;|&#[xX]0*5[bB];|&lbrack;|&lsqb;)`;
const CLOSE = String.raw`(?:\\?\]|&#0*93;|&#[xX]0*5[dD];|&rbrack;|&rsqb;)`;
const SOURCE_MARKER = new RegExp(
  `${OPEN}[ \\t]*(\\d+(?:[ \\t]*,[ \\t]*\\d+)*)[ \\t]*${CLOSE}`,
  'g'
);
const NUMERIC_LABEL = /^\d+$/;

const parser = unified().use(remarkParse).use(remarkGfm);

type Span = [number, number];

function spanOf(node: Nodes): Span | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return typeof start === 'number' && typeof end === 'number' ? [start, end] : null;
}

function isNumericReference(node: Nodes): boolean {
  return (
    (node.type === 'linkReference' || node.type === 'definition') &&
    NUMERIC_LABEL.test((node.identifier ?? '').trim())
  );
}

/**
 * An image's alt text, as a source span: the bracketed label after `![`. The shared renderer
 * shows images as their alt text, so alt text is prose.
 */
function altSpan(answer: string, node: Nodes): Span | null {
  const span = spanOf(node);
  if (!span || answer.slice(span[0], span[0] + 2) !== '![') return null;
  let depth = 0;
  for (let i = span[0] + 2; i < span[1]; i += 1) {
    const char = answer[i];
    if (char === '\\') i += 1;
    else if (char === '[') depth += 1;
    else if (char === ']') {
      if (depth === 0) return [span[0] + 2, i];
      depth -= 1;
    }
  }
  return null;
}

/** Source spans whose rendered output is literal text (where a marker is visible). */
function proseSpans(answer: string, node: Nodes, out: Array<Span>): void {
  if (node.type === 'image' || node.type === 'imageReference') {
    const alt = altSpan(answer, node);
    if (alt) out.push(alt);
    return;
  }
  if (node.type === 'text' || isNumericReference(node)) {
    // Numeric references and definitions render as their source text (remarkLiteralCitations).
    const span = spanOf(node);
    if (span) out.push(span);
    return;
  }
  // code, inlineCode, html, image and the like carry no prose children.
  if ('children' in node) {
    for (const child of node.children) proseSpans(answer, child as Nodes, out);
  }
}

/** Marker matches in rendered prose, as source offsets, in order. */
function findMarkers(
  answer: string
): Array<{ start: number; end: number; numbers: Array<number> }> {
  const tree = parser.parse(answer) as Root;
  const spans: Array<Span> = [];
  proseSpans(answer, tree, spans);
  spans.sort((a, b) => a[0] - b[0]);
  const found: Array<{ start: number; end: number; numbers: Array<number> }> = [];
  let covered = 0;
  for (const [start, end] of spans) {
    if (start < covered) continue; // nested spans are already covered by their parent
    covered = end;
    for (const match of answer.slice(start, end).matchAll(SOURCE_MARKER)) {
      const at = start + (match.index ?? 0);
      found.push({
        start: at,
        end: at + match[0].length,
        numbers: (match[1] ?? '').split(',').map((part) => Number(part.trim())),
      });
    }
  }
  return found;
}

export function validateCitations(
  answer: string,
  sentNumbers: Iterable<number>
): CitationValidation {
  const allowed = new Set(sentNumbers);
  const valid: Array<number> = [];
  const removed: Array<number> = [];
  let removedCount = 0;
  let markerCount = 0;

  const keep = (n: number): boolean => {
    markerCount += 1;
    if (allowed.has(n)) {
      if (!valid.includes(n)) valid.push(n);
      return true;
    }
    removedCount += 1;
    if (!removed.includes(n)) removed.push(n);
    return false;
  };

  let text = '';
  let last = 0;
  for (const marker of findMarkers(answer)) {
    const kept = marker.numbers.filter(keep);
    text += answer.slice(last, marker.start);
    text += kept.length > 0 ? `[${kept.join(', ')}]` : '\u0000';
    last = marker.end;
  }
  text += answer.slice(last);

  // A fully removed marker leaves a placeholder: drop it with one space before it, so
  // "a claim [9]." becomes "a claim." rather than "a claim ."
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matches our own placeholder
  text = text.replace(/ ?\u0000/g, '');

  return { text, valid, removed, removedCount, markerCount };
}

/**
 * Citation records for the valid numbers, in the shape the answer store accepts. Ids, offsets
 * and hashes only: never text.
 */
export function buildCitationRecords(
  valid: Array<number>,
  sources: Array<ContextSource>
): Array<CitationRecord> {
  const byNumber = new Map(sources.map((source) => [source.n, source]));
  const records: Array<CitationRecord> = [];
  for (const n of valid) {
    const source = byNumber.get(n);
    if (!source) continue;
    if (source.kind === 'knowledge') {
      records.push({
        n,
        kind: 'knowledge',
        sourceId: source.sourceId,
        chunkIndex: source.chunkIndex,
      });
      continue;
    }
    if (
      source.revision === null ||
      source.startOffset === null ||
      source.endOffset === null ||
      source.sha256 === null
    ) {
      // A meeting-note source without its snapshot identity can't be cited safely.
      continue;
    }
    records.push({
      n,
      kind: 'bsb',
      sourceId: source.sourceId,
      chunkIndex: source.chunkIndex,
      revision: source.revision,
      version: new Date(source.version).toISOString(),
      start: source.startOffset,
      end: source.endOffset,
      sha256: source.sha256,
    });
  }
  return records;
}
