import type { CitationRecord, ContextSource } from './types';

/**
 * D13: the server streams deltas raw, then validates `[n]` markers once at the end. A marker is
 * kept only when n is a source that was actually sent this turn; every other marker is removed.
 * Markers inside code (fenced blocks or inline code) and bracketed link text (`[1](...)`) are
 * not citations and are left alone.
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

// Fenced code blocks first, then inline code spans.
const CODE_SEGMENT = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
// [1] or [1, 2] (one to three digits each), not followed by "(" (that would be link text).
const MARKER = /\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\](?!\()/g;

export function validateCitations(
  answer: string,
  sentNumbers: Iterable<number>
): CitationValidation {
  const allowed = new Set(sentNumbers);
  const valid: Array<number> = [];
  const removed: Array<number> = [];
  let removedCount = 0;
  let markerCount = 0;

  const cleanProse = (prose: string): string =>
    prose.replace(MARKER, (_match, group: string) => {
      const numbers = group.split(',').map((part) => Number(part.trim()));
      const kept: Array<number> = [];
      for (const n of numbers) {
        markerCount += 1;
        if (allowed.has(n)) {
          kept.push(n);
          if (!valid.includes(n)) valid.push(n);
        } else {
          removedCount += 1;
          if (!removed.includes(n)) removed.push(n);
        }
      }
      return kept.length > 0 ? `[${kept.join(', ')}]` : '\u0000';
    });

  let text = '';
  let last = 0;
  for (const match of answer.matchAll(CODE_SEGMENT)) {
    const index = match.index ?? 0;
    text += cleanProse(answer.slice(last, index)) + match[0];
    last = index + match[0].length;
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
