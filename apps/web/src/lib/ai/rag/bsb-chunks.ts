import 'server-only';
import { createHash } from 'node:crypto';
import { type TextRange, stripBoilerplate } from './boilerplate';

/**
 * D2: meeting-note chunks for the index. The recorder header is dropped (`stripBoilerplate`, the
 * same function summarize uses), then each kept range is cut into chunks of about 800 tokens with
 * about 50 tokens of overlap, breaking at a paragraph, then a sentence, then a word. Every chunk is
 * a verbatim slice `sourceText.slice(start, end)` in UTF-16 units, with its SHA-256, so retrieval
 * and reload can check a chunk against the note at its offsets.
 *
 * `chunkDocument` (packages/ai) uses the same sizes but rebuilds its chunk text from split units,
 * so its offsets don't map back to the source verbatim; this splitter works on offsets directly.
 */

/** About 800 tokens at 4 characters per token (chunkDocument's sizing). */
export const CHUNK_MAX_CHARS = 3_200;
/** About 50 tokens of overlap between consecutive chunks. */
export const CHUNK_OVERLAP_CHARS = 200;
/** About 100 tokens: a break is never taken before this many characters. */
export const CHUNK_MIN_CHARS = 400;
/** The database's own cap on a chunk (`bsb_note_chunks.chunk_text`). */
const DB_CHUNK_MAX_CHARS = 12_000;

export interface BsbChunk {
  chunkIndex: number;
  startOffset: number;
  endOffset: number;
  text: string;
  sha256: string;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char);

/** Never cut between the two halves of a surrogate pair. */
function safeCut(text: string, at: number): number {
  const code = text.charCodeAt(at - 1);
  return code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
}

/** Never start inside a surrogate pair: a start on a low half moves past it. */
function safeStart(text: string, at: number): number {
  const code = text.charCodeAt(at);
  const before = text.charCodeAt(at - 1);
  return code >= 0xdc00 && code <= 0xdfff && before >= 0xd800 && before <= 0xdbff ? at + 1 : at;
}

/** The best break in (from, to]: a blank line, then a sentence end, then any whitespace. */
function findBreak(text: string, from: number, to: number): number {
  const window = text.slice(from, to);
  const paragraph = window.lastIndexOf('\n\n');
  if (paragraph >= 0) return from + paragraph + 2;
  let sentence = -1;
  for (const match of window.matchAll(/[.!?…][)"'”’]?\s+|\n/g)) {
    sentence = match.index + match[0].length;
  }
  if (sentence > 0) return from + sentence;
  for (let i = window.length - 1; i > 0; i -= 1) {
    if (isSpace(window[i])) return from + i + 1;
  }
  return safeCut(text, to);
}

/** Trims whitespace off both ends of [start, end) by moving the offsets, never the text. */
function trimmed(text: string, start: number, end: number): TextRange {
  let s = start;
  let e = end;
  while (s < e && isSpace(text[s])) s += 1;
  while (e > s && isSpace(text[e - 1])) e -= 1;
  return { start: s, end: e };
}

/** Moves an overlap start forward to the next word start, so a chunk never opens mid-word. */
function wordStart(text: string, at: number, limit: number): number {
  if (at === 0 || isSpace(text[at - 1])) return at;
  let i = at;
  while (i < limit && !isSpace(text[i])) i += 1;
  return i < limit ? i : at;
}

function chunkRange(text: string, range: TextRange): Array<TextRange> {
  const out: Array<TextRange> = [];
  let start = range.start;
  while (start < range.end) {
    let end: number;
    if (range.end - start <= CHUNK_MAX_CHARS + CHUNK_MIN_CHARS) {
      // Take the tail whole rather than leave a fragment below the minimum.
      end = range.end;
    } else {
      end = findBreak(text, start + CHUNK_MIN_CHARS, start + CHUNK_MAX_CHARS);
    }
    const piece = trimmed(text, start, end);
    if (piece.end > piece.start) out.push(piece);
    if (end >= range.end) break;
    const back = Math.max(end - CHUNK_OVERLAP_CHARS, start + 1);
    start = safeStart(text, wordStart(text, back, end));
  }
  return out;
}

/**
 * Chunks a note's `okf.sourceText`. Returns no chunks when nothing but the header remains.
 */
export function chunkBsbNote(sourceText: string): Array<BsbChunk> {
  const ranges = stripBoilerplate(sourceText);
  const pieces = ranges.flatMap((range) => chunkRange(sourceText, range));
  return pieces.map((piece, chunkIndex) => {
    const text = sourceText.slice(piece.start, piece.end);
    if (text.length > DB_CHUNK_MAX_CHARS) throw new Error('chunk exceeds the stored maximum');
    return {
      chunkIndex,
      startOffset: piece.start,
      endOffset: piece.end,
      text,
      sha256: sha256Hex(text),
    };
  });
}

/** D2(c): the embedding input carries the title and date; the stored chunk text does not. */
export function embeddingInput(title: string, date: string, chunk: Pick<BsbChunk, 'text'>): string {
  const day = date.slice(0, 10);
  const heading = title.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `${heading} — ${day}\n\n${chunk.text}`;
}
