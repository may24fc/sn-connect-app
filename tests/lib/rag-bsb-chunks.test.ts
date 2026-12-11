// @vitest-environment node
import { createHash } from 'node:crypto';
import {
  CHUNK_MAX_CHARS,
  CHUNK_MIN_CHARS,
  chunkBsbNote,
  embeddingInput,
} from '@/lib/ai/rag/bsb-chunks';
import { describe, expect, it } from 'vitest';

/** PR2 (D2): the chunker drops the recorder header and keeps every chunk a verbatim slice. */

const HEADER = [
  'Date: 2026-03-10',
  'Recorded by: Fictional Recorder App',
  'File ID: rec-000-fictional',
  'ASR engine: fictional-asr-2',
  'Language: en-AU',
  '',
].join('\n');

function sentences(count: number, prefix = 'The fictional team agreed item'): string {
  return Array.from(
    { length: count },
    (_, i) => `${prefix} ${i + 1} after a short discussion.`
  ).join(' ');
}

function paragraphs(count: number, perParagraph: number): string {
  return Array.from({ length: count }, (_, p) =>
    sentences(perParagraph, `Paragraph ${p + 1} point`)
  ).join('\n\n');
}

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe('chunkBsbNote', () => {
  it('drops the recorder header: no chunk contains a header token', () => {
    const text = `${HEADER}\n${paragraphs(3, 5)}`;
    const chunks = chunkBsbNote(text);
    expect(chunks.length).toBeGreaterThan(0);
    for (const chunk of chunks) {
      expect(chunk.text).not.toMatch(/Recorded by|File ID|ASR engine|rec-000-fictional/);
    }
    expect(chunks[0]?.startOffset).toBe(text.indexOf('Paragraph 1'));
  });

  it('keeps every chunk a verbatim slice with its SHA-256', () => {
    const text = `${HEADER}\n${paragraphs(24, 14)}`;
    const chunks = chunkBsbNote(text);
    expect(chunks.length).toBeGreaterThan(3);
    chunks.forEach((chunk, i) => {
      expect(chunk.chunkIndex).toBe(i);
      expect(text.slice(chunk.startOffset, chunk.endOffset)).toBe(chunk.text);
      expect(chunk.sha256).toBe(sha(chunk.text));
      expect(chunk.text).toBe(chunk.text.trim());
    });
  });

  it('sizes chunks near 800 tokens, overlaps them, and covers the whole kept text', () => {
    const body = paragraphs(20, 14);
    const text = `${HEADER}\n${body}`;
    const chunks = chunkBsbNote(text);
    for (const chunk of chunks.slice(0, -1)) {
      expect(chunk.text.length).toBeLessThanOrEqual(CHUNK_MAX_CHARS);
      expect(chunk.text.length).toBeGreaterThanOrEqual(CHUNK_MIN_CHARS - 2);
    }
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1];
      const next = chunks[i];
      if (!(prev && next)) continue;
      // Overlap: the next chunk starts before the previous one ends, and always moves forward.
      expect(next.startOffset).toBeLessThan(prev.endOffset);
      expect(next.startOffset).toBeGreaterThan(prev.startOffset);
      expect(next.endOffset).toBeGreaterThan(prev.endOffset);
    }
    expect(chunks[chunks.length - 1]?.endOffset).toBe(text.trimEnd().length);
  });

  it('breaks at a paragraph or sentence, never mid-word, when it can', () => {
    const text = paragraphs(10, 14);
    for (const chunk of chunkBsbNote(text)) {
      expect(chunk.text).toMatch(/[.!?]$/);
      expect(/\s/.test(text[chunk.startOffset - 1] ?? ' ')).toBe(true);
    }
  });

  it('cuts text with no spaces at the size limit without splitting a surrogate pair', () => {
    const text = '😀'.repeat(4_000); // 8,000 UTF-16 units, no whitespace
    const chunks = chunkBsbNote(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(text.slice(chunk.startOffset, chunk.endOffset)).toBe(chunk.text);
      expect(/^[\uDC00-\uDFFF]/.test(chunk.text)).toBe(false);
      expect(/[\uD800-\uDBFF]$/.test(chunk.text)).toBe(false);
    }
  });

  it.each(['a😀', 'ab😀', '😀a😀', 'abc😀😀'])(
    'never starts or ends a chunk inside a surrogate pair (mixed widths, no whitespace: %s)',
    (unit) => {
      // Odd and even periods move the overlap start onto every alignment, low halves included.
      const text = unit.repeat(Math.ceil(9_000 / unit.length));
      const chunks = chunkBsbNote(text);
      expect(chunks.length).toBeGreaterThan(2);
      for (const chunk of chunks) {
        expect(text.slice(chunk.startOffset, chunk.endOffset)).toBe(chunk.text);
        expect(/^[\uDC00-\uDFFF]/.test(chunk.text)).toBe(false);
        expect(/[\uD800-\uDBFF]$/.test(chunk.text)).toBe(false);
        expect(chunk.text.isWellFormed()).toBe(true);
      }
    }
  );

  it('returns no chunks when nothing but the header remains', () => {
    expect(chunkBsbNote(HEADER)).toEqual([]);
  });

  it('keeps a short note as one chunk', () => {
    const text = 'A short fictional note about the garden roster for next week.';
    expect(chunkBsbNote(text)).toEqual([
      expect.objectContaining({ chunkIndex: 0, startOffset: 0, endOffset: text.length, text }),
    ]);
  });
});

describe('embeddingInput', () => {
  it('prefixes the title and the day (D2c); the stored chunk text stays unprefixed', () => {
    const input = embeddingInput('Fictional  Roster\nMeeting', '2026-03-10T09:00:00+00:00', {
      text: 'Body.',
    });
    expect(input).toBe('Fictional Roster Meeting — 2026-03-10\n\nBody.');
  });
});
