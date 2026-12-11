import type { CitationRecord, ContextSource } from './types';

/**
 * D13: the server streams deltas raw, then validates `[n]` markers once at the end. A marker is
 * kept only when n is a source that was actually sent this turn; every other marker is removed.
 * Markers inside code (backtick or tilde fences, inline code spans) and bracketed link text
 * (`[1](...)`) are not citations and are left alone. The eval scores with this same function.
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
 * A prose marker as the shared renderer shows it: `[1]`, `[ 1 ]`, `[1, 2]`, any number of digits
 * (the renderer keeps numeric references and `[n]: url` definitions literal). Not `[1](url)`,
 * which renders as link text rather than a citation.
 */
const MARKER = /\[[ \t]*(\d+(?:[ \t]*,[ \t]*\d+)*)[ \t]*\](?!\()/g;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const INLINE_CODE = /(?<!`)(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])*?)(?<!`)\1(?!`)/g;

type Range = [number, number];

/** An opening fence, or null. A backtick fence's info string can't contain a backtick. */
function openingFence(line: string): { char: string; length: number } | null {
  const fence = FENCE_OPEN.exec(line);
  const run = fence?.[1];
  if (!run || (run[0] === '`' && (fence[2] ?? '').includes('`'))) return null;
  return { char: run[0] ?? '`', length: run.length };
}

function closesFence(line: string, open: { char: string; length: number }): boolean {
  const run = FENCE_CLOSE.exec(line)?.[1];
  return Boolean(run && run[0] === open.char && run.length >= open.length);
}

/** Fenced code blocks (backtick or tilde, closed by a same-char fence at least as long). */
function fencedRanges(answer: string): { code: Array<Range>; prose: Array<Range> } {
  const code: Array<Range> = [];
  const prose: Array<Range> = [];
  let offset = 0;
  let proseStart = 0;
  let open: { char: string; length: number; start: number } | null = null;
  for (const line of answer.split('\n')) {
    const end = Math.min(offset + line.length + 1, answer.length);
    if (open && closesFence(line, open)) {
      code.push([open.start, end]);
      open = null;
      proseStart = end;
    } else if (!open) {
      const fence = openingFence(line);
      if (fence) {
        prose.push([proseStart, offset]);
        open = { ...fence, start: offset };
      }
    }
    offset = end;
  }
  // An unclosed fence runs to the end, as in the renderer.
  if (open) code.push([open.start, answer.length]);
  else prose.push([proseStart, answer.length]);
  return { code, prose };
}

/**
 * Code ranges as CommonMark sees them: fenced blocks, then inline code spans (a backtick run
 * closed by a run of the same length, not crossing a blank line) in the prose between them.
 * Anything not recognised as code stays prose, so an odd construct only makes validation stricter.
 */
function codeRanges(answer: string): Array<Range> {
  const { code, prose } = fencedRanges(answer);
  for (const [start, end] of prose) {
    for (const match of answer.slice(start, end).matchAll(INLINE_CODE)) {
      const index = start + (match.index ?? 0);
      code.push([index, index + match[0].length]);
    }
  }
  return code.sort((x, y) => x[0] - y[0]);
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
  const cleanProse = (prose: string): string =>
    prose.replace(MARKER, (_match, group: string) => {
      const kept = group
        .split(',')
        .map((part) => Number(part.trim()))
        .filter(keep);
      return kept.length > 0 ? `[${kept.join(', ')}]` : '\u0000';
    });

  let text = '';
  let last = 0;
  for (const [start, end] of codeRanges(answer)) {
    text += cleanProse(answer.slice(last, start)) + answer.slice(start, end);
    last = end;
  }
  text += cleanProse(answer.slice(last));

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
