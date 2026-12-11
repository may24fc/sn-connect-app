// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { keptText, stripBoilerplate } from '@/lib/ai/rag/boilerplate';
import {
  MAX_SECTIONS,
  SECTION_CHARS,
  type TitleCandidate,
  decideTarget,
  loadBsbText,
  planSections,
  runMapPass,
  stitchChunks,
  titleScore,
} from '@/lib/ai/rag/summarize';
import { fakeSupabase } from '../eval/unified-rag/fake-supabase';
import { HEADER_TOKENS, NOTES, noteRow } from '../eval/unified-rag/fixtures';

function paragraphs(totalChars: number): string {
  const parts: Array<string> = [];
  let length = 0;
  let i = 0;
  while (length < totalChars) {
    const part = `Paragraph ${i}. ${'word '.repeat(100)}`.trim();
    parts.push(part);
    length += part.length + 2;
    i += 1;
  }
  return parts.join('\n\n');
}

describe('stripBoilerplate', () => {
  it('drops the recorder header and keeps the rest verbatim', () => {
    const note = NOTES[0];
    if (!note) throw new Error('fixture missing');
    const ranges = stripBoilerplate(note.sourceText);
    const kept = keptText(note.sourceText, ranges);
    for (const token of HEADER_TOKENS) expect(kept).not.toContain(token);
    expect(kept.startsWith('Daycare Operations Meeting, March')).toBe(true);
    expect(note.sourceText.slice(ranges[0]?.start, ranges[0]?.end)).toBe(kept);
  });

  it('leaves a note without a header alone and ignores key: value lines later on', () => {
    const text = 'Agenda\n\nDate: this line is content, not a header.';
    expect(stripBoilerplate(text)).toEqual([{ start: 0, end: text.length }]);
  });

  it('returns nothing when the note is only metadata', () => {
    expect(stripBoilerplate('Recorder: X1\nLanguage: en\n\n')).toEqual([]);
  });
});

describe('planSections', () => {
  it('splits at paragraph boundaries into sections of at most 12k', () => {
    const text = paragraphs(70_000);
    const plan = planSections(text);
    expect(plan.uncoveredFrom).toBeNull();
    for (const section of plan.sections) {
      expect(section.end - section.start).toBeLessThanOrEqual(SECTION_CHARS);
    }
    for (const section of plan.sections.slice(0, -1)) {
      expect(text.slice(section.end - 2, section.end)).toBe('\n\n');
    }
    expect(plan.sections.at(-1)?.end).toBe(text.length);
  });

  it('caps at 12 sections near the 144k limit and reports the rest', () => {
    const text = paragraphs(150_000);
    const plan = planSections(text);
    expect(plan.sections).toHaveLength(MAX_SECTIONS);
    expect(plan.uncoveredFrom).toBe(plan.sections.at(-1)?.end);
    expect(plan.uncoveredFrom).toBeLessThanOrEqual(MAX_SECTIONS * SECTION_CHARS);
  });
});

describe('runMapPass', () => {
  it('stops sending sections once the source is no longer eligible (B2)', async () => {
    const mapCall = vi.fn(async () => '- point');
    let checks = 0;
    const result = await runMapPass({
      title: 'Plan',
      text: paragraphs(70_000),
      mapCall,
      concurrency: 1,
      beforeSection: async () => {
        checks += 1;
        return checks <= 2;
      },
    });
    expect(mapCall).toHaveBeenCalledTimes(2);
    expect(result.withdrawn).toBe(true);
    expect(result.deadlineHit).toBe(false);
  });

  it('runs at most 4 sections at once and keeps section order', async () => {
    let active = 0;
    let peak = 0;
    const mapCall = vi.fn(async (messages: Array<{ content: string }>) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return `summary of ${/part (\d+) of/.exec(messages[1]?.content ?? '')?.[1]}`;
    });
    const result = await runMapPass({ title: 'Plan', text: paragraphs(70_000), mapCall });
    expect(peak).toBeLessThanOrEqual(4);
    expect(result.missed).toBe(0);
    expect(result.summaries.map((s) => s.summary)).toEqual(
      result.summaries.map((s) => `summary of ${s.part}`)
    );
  });

  it('reduces with what finished by the deadline and names what was not covered', async () => {
    const mapCall = vi.fn(async (messages: Array<{ content: string }>) => {
      if (/part 3 of/.test(messages[1]?.content ?? '')) return new Promise<string>(() => {});
      return 'ok';
    });
    const result = await runMapPass({
      title: 'Plan',
      text: paragraphs(150_000),
      mapCall,
      deadlineMs: 50,
      sectionTimeoutMs: 1_000,
    });
    expect(result.deadlineHit).toBe(true);
    expect(result.notCovered.some((entry) => entry.startsWith('part 3 of 12'))).toBe(true);
    expect(result.notCovered.at(-1)).toMatch(/^everything after the first/);
  });

  it('gives up on a section after its own timeout', async () => {
    const mapCall = vi.fn(async (messages: Array<{ content: string }>) =>
      /part 1 of/.test(messages[1]?.content ?? '') ? new Promise<string>(() => {}) : 'ok'
    );
    const result = await runMapPass({
      title: 'Plan',
      text: paragraphs(30_000),
      mapCall,
      sectionTimeoutMs: 20,
    });
    expect(result.missed).toBe(1);
    expect(result.deadlineHit).toBe(false);
  });

  it('stops scheduling when the turn is aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const mapCall = vi.fn(async () => 'ok');
    const result = await runMapPass({
      title: 'P',
      text: paragraphs(70_000),
      mapCall,
      signal: controller.signal,
    });
    expect(mapCall).not.toHaveBeenCalled();
    expect(result.deadlineHit).toBe(false);
  });
});

describe('stitchChunks (uploads)', () => {
  it('removes the overlap between neighbouring chunks using offsets', () => {
    const original = 'Alpha beta gamma delta epsilon';
    const rows = [
      {
        chunkIndex: 1,
        chunkText: original.slice(10, 30),
        metadata: { startOffset: 10, endOffset: 30 },
      },
      {
        chunkIndex: 0,
        chunkText: original.slice(0, 16),
        metadata: { startOffset: 0, endOffset: 16 },
      },
    ];
    expect(stitchChunks(rows)).toBe(original);
  });

  it('joins chunks with a blank line when offsets are missing', () => {
    expect(
      stitchChunks([
        { chunkIndex: 0, chunkText: 'One', metadata: null },
        { chunkIndex: 1, chunkText: 'Two', metadata: {} },
      ])
    ).toBe('One\n\nTwo');
  });
});

describe('target resolution', () => {
  const candidate = (title: string, score: number): TitleCandidate => ({
    kind: 'knowledge',
    sourceId: '0e1a3c51-5555-4e55-9e55-000000000001',
    title,
    score,
  });

  it('scores word overlap and rewards an exact title', () => {
    expect(titleScore('staff leave policy', 'Staff Leave Policy')).toBe(1.5);
    expect(titleScore('leave', 'Staff Leave Policy')).toBe(1);
    expect(titleScore('the meeting', 'Anything')).toBe(0);
  });

  it('resolves a clear winner, asks when it is close, and says when nothing matches', () => {
    expect(decideTarget([candidate('A', 1.5), candidate('B', 0.5)])).toMatchObject({
      type: 'resolved',
    });
    expect(decideTarget([candidate('A', 1), candidate('B', 0.9)])).toMatchObject({
      type: 'ambiguous',
    });
    expect(decideTarget([candidate('A', 0.1)])).toEqual({ type: 'not_found' });
  });
});

describe('loadBsbText', () => {
  const note = NOTES[0];
  if (!note) throw new Error('fixture missing');
  const target: TitleCandidate = { kind: 'bsb', sourceId: note.id, title: note.title, score: 1.5 };

  it('reads the note only after the gate, without its header, with a citable range', async () => {
    const admin = fakeSupabase({
      tables: { bsb_okf_sources: [noteRow(note)] },
      rpcs: { bsb_source_is_eligible: () => ({ data: true, error: null }) },
    });
    const loaded = await loadBsbText(
      { admin: admin.client, readVersion: async () => note.driveVersion },
      target
    );
    expect(loaded?.source.text).not.toContain('ZX-RECORDER-4471');
    expect(loaded?.source).toMatchObject({ kind: 'bsb', revision: note.contentRevision });
    const { startOffset, endOffset } = loaded?.source ?? {};
    expect(note.sourceText.slice(startOffset ?? 0, endOffset ?? 0)).toBe(loaded?.source.text);
    expect(loaded?.source.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('returns nothing when Drive has moved on', async () => {
    const admin = fakeSupabase({
      tables: { bsb_okf_sources: [noteRow(note)] },
      rpcs: { bsb_source_is_eligible: () => ({ data: true, error: null }) },
    });
    const loaded = await loadBsbText(
      { admin: admin.client, readVersion: async () => '2027-01-01T00:00:00.000Z' },
      target
    );
    expect(loaded).toBeNull();
  });
});
