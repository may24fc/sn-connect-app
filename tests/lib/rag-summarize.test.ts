import { keptText, stripBoilerplate } from '@/lib/ai/rag/boilerplate';
import type { LiveNote } from '@/lib/ai/rag/bsb-live';
import { classifyByRules } from '@/lib/ai/rag/intent';
import {
  MAX_SECTIONS,
  SECTION_CHARS,
  SummaryLookupError,
  type TitleCandidate,
  decideTarget,
  loadBsbText,
  loadKnowledgeText,
  planSections,
  resolveSummaryTarget,
  runMapPass,
  stitchChunks,
  titleScore,
} from '@/lib/ai/rag/summarize';
import type { RetrievedChunk } from '@/lib/ai/rag/types';
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { fakeSupabase, snapshotRpc } from '../eval/unified-rag/fake-supabase';
import { HEADER_TOKENS, NOTES, noteRow } from '../eval/unified-rag/fixtures';
import { scopeFor } from '../eval/unified-rag/scope-for';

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

describe('runMapPass: eligibility checks under the deadline (B3)', () => {
  it('cuts off a pending check at the deadline: no model call, and not a withdrawal', async () => {
    const seen: Array<AbortSignal> = [];
    const beforeSection = vi.fn(
      (signal: AbortSignal) =>
        new Promise<boolean>(() => {
          seen.push(signal);
        })
    );
    const mapCall = vi.fn(async () => 'ok');
    const started = Date.now();
    const result = await runMapPass({
      title: 'Plan',
      text: paragraphs(70_000),
      mapCall,
      beforeSection,
      deadlineMs: 30,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(mapCall).not.toHaveBeenCalled();
    expect(result).toMatchObject({ deadlineHit: true, withdrawn: false, summaries: [] });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((signal) => signal.aborted)).toBe(true);
  });

  it('cuts off a pending check when the turn is aborted', async () => {
    const controller = new AbortController();
    const beforeSection = vi.fn(() => {
      setTimeout(() => controller.abort(), 5);
      return new Promise<boolean>(() => {});
    });
    const mapCall = vi.fn(async () => 'ok');
    const result = await runMapPass({
      title: 'Plan',
      text: paragraphs(70_000),
      mapCall,
      beforeSection,
      signal: controller.signal,
    });
    expect(mapCall).not.toHaveBeenCalled();
    expect(result).toMatchObject({ deadlineHit: false, withdrawn: false });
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

  it('picks a note named by a person over content-only matches (extracted title, not the question)', () => {
    const title =
      classifyByRules({
        question:
          'Summarize a document that involves Alex Rivera. What are the main points of the document?',
        history: [],
      }).targetTitle ?? '';
    expect(title).toBe('Alex Rivera');
    const named = 'Alex Rivera — 12 Example St follow-up — Transcript';
    expect(titleScore(title, named)).toBe(1);
    // Content-only (hybrid) candidates enter at the 0.3 floor.
    expect(
      decideTarget([
        candidate(named, titleScore(title, named)),
        candidate('Unrelated class notes', 0.3),
        candidate('Another catch-up call', 0.3),
      ])
    ).toMatchObject({ type: 'resolved', target: { title: named } });
  });
});

describe('loadBsbText', () => {
  const note = NOTES[0];
  if (!note) throw new Error('fixture missing');
  const target: TitleCandidate = { kind: 'bsb', sourceId: note.id, title: note.title, score: 1.5 };

  it('reads the note only after the gate, without its header, with a citable range', async () => {
    const rows = [noteRow(note)];
    const admin = fakeSupabase({
      tables: { bsb_okf_sources: rows },
      rpcs: { bsb_source_snapshot_is_eligible: snapshotRpc(rows) },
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
    const rows = [noteRow(note)];
    const admin = fakeSupabase({
      tables: { bsb_okf_sources: rows },
      rpcs: { bsb_source_snapshot_is_eligible: snapshotRpc(rows) },
    });
    const loaded = await loadBsbText(
      { admin: admin.client, readVersion: async () => '2027-01-01T00:00:00.000Z' },
      target
    );
    expect(loaded).toBeNull();
  });
});

describe('#9 and S5: resolving a summary target', () => {
  const docId = (n: number) => `0e1a3c51-7777-4f77-9f77-${String(n).padStart(12, '0')}`;
  const noteId = (n: number) => `0e1a3c51-8888-4f88-9f88-${String(n).padStart(12, '0')}`;
  const doc = (n: number, title: string, extra: Record<string, unknown> = {}) => ({
    id: docId(n),
    title,
    content: `Fictional content of ${title}.`,
    access_level: 'all',
    updated_at: '2026-10-01T00:00:00+00:00',
    is_active: true,
    deleted_at: null,
    ...extra,
  });

  async function deps(options: {
    docs?: Array<Record<string, unknown>>;
    notes?: Array<{ source_id: string; title: string }>;
    failDocs?: boolean;
    failNotes?: boolean;
    hybrid?: Array<Partial<RetrievedChunk>>;
    live?: Array<string>;
    /** The title each note has at the live gate (defaults to its lookup title). */
    liveTitles?: Record<string, string>;
  }) {
    const liveCheck = vi.fn(async (ids: ReadonlyArray<string>) => {
      const live = new Map<string, LiveNote>();
      for (const id of ids) {
        if (options.live?.includes(id)) {
          live.set(id, {
            sourceId: id,
            title:
              options.liveTitles?.[id] ??
              options.notes?.find((n) => n.source_id === id)?.title ??
              'Meeting note',
            driveFileId: `drive-${id}`,
            version: '2026-05-01T00:00:00Z',
            revision: 2,
            okf: { version: '0.2', sourceText: 'x', facts: [] },
          });
        }
      }
      return live;
    });
    return {
      liveCheck,
      deps: {
        supabase: fakeSupabase({
          tables: { knowledge_sources: options.docs ?? [] },
          ...(options.failDocs ? { failingTables: ['knowledge_sources'] } : {}),
        }).client,
        admin: fakeSupabase({
          tables: {},
          rpcs: {
            resolve_bsb_source_titles: () =>
              options.failNotes
                ? { data: null, error: { code: 'XX000' } }
                : { data: options.notes ?? [], error: null },
          },
        }).client,
        scope: await scopeFor('admin'),
        hybrid: async () =>
          (options.hybrid ?? []).map(
            (hit, i) =>
              ({ kind: 'knowledge', rrfScore: 1 - i / 10, ...hit }) as unknown as RetrievedChunk
          ),
        liveCheck,
      },
    };
  }

  it('throws on a failed title lookup instead of reporting no match', async () => {
    const failingDocs = await deps({ failDocs: true });
    await expect(resolveSummaryTarget(failingDocs.deps, 'Leave')).rejects.toThrow(
      SummaryLookupError
    );
    const failingNotes = await deps({ failNotes: true });
    await expect(resolveSummaryTarget(failingNotes.deps, 'Leave')).rejects.toThrow(
      SummaryLookupError
    );
  });

  it('never resolves or loads an inactive or soft-deleted document', async () => {
    const { deps: d } = await deps({
      docs: [
        doc(1, 'Staff Leave Policy', { is_active: false }),
        doc(2, 'Staff Leave Policy Archive', { deleted_at: '2026-11-01T00:00:00Z' }),
      ],
    });
    expect(await resolveSummaryTarget(d, 'Staff Leave Policy')).toEqual({ type: 'not_found' });
    const target = { kind: 'knowledge' as const, sourceId: docId(1), title: 'x', score: 1 };
    expect(await loadKnowledgeText(d.supabase, target, ['all', 'admin'])).toBeNull();
  });

  it('loads a document only at a level the scope allows (C4: ids from stored state)', async () => {
    const { deps: d } = await deps({
      docs: [doc(1, 'Board Pay Review', { access_level: 'admin', content: 'Board pay text.' })],
    });
    const target = { kind: 'knowledge' as const, sourceId: docId(1), title: 'x', score: 1 };
    expect(await loadKnowledgeText(d.supabase, target, ['all'])).toBeNull();
    const loaded = await loadKnowledgeText(d.supabase, target, ['all', 'admin']);
    expect(loaded?.source.accessLevel).toBe('admin');
  });

  it('adds hybrid candidates by content, offered but never resolved on content alone', async () => {
    const { deps: d } = await deps({
      hybrid: [
        { sourceId: docId(5), sourceTitle: 'Outdoor Play Procedure' },
        { sourceId: docId(6), sourceTitle: 'Excursion Checklist' },
      ],
    });
    const result = await resolveSummaryTarget(d, 'the hat rules');
    expect(result.type).toBe('ambiguous');
    expect(result.type === 'ambiguous' && result.options.map((o) => o.title)).toEqual([
      'Excursion Checklist',
      'Outdoor Play Procedure',
    ]);
  });

  it('renders a note option with the title from the gated snapshot, not the lookup row (S5)', async () => {
    const { deps: d } = await deps({
      notes: [
        { source_id: noteId(1), title: 'Fee Review Meeting March' },
        { source_id: noteId(2), title: 'Fee Review Meeting April' },
      ],
      docs: [doc(3, 'Fee Review Policy')],
      live: [noteId(1), noteId(2)],
      liveTitles: { [noteId(2)]: 'Fee Review Meeting April (rescheduled)' },
    });
    const result = await resolveSummaryTarget(d, 'Fee Review');
    expect(result.type).toBe('ambiguous');
    if (result.type !== 'ambiguous') return;
    const renamed = result.options.find((o) => o.sourceId === noteId(2));
    expect(renamed?.title).toBe('Fee Review Meeting April (rescheduled)');
    expect(renamed?.ref).toEqual({
      sourceId: noteId(2),
      version: '2026-05-01T00:00:00Z',
      revision: 2,
    });
    expect(result.options.map((o) => o.title)).not.toContain('Fee Review Meeting April');
  });

  it('shows a meeting-note option only after its note passes the live gate, with its ref', async () => {
    const { deps: d, liveCheck } = await deps({
      notes: [
        { source_id: noteId(1), title: 'Fee Review Meeting March' },
        { source_id: noteId(2), title: 'Fee Review Meeting April' },
      ],
      docs: [doc(3, 'Fee Review Policy')],
      live: [noteId(2)],
    });
    const result = await resolveSummaryTarget(d, 'Fee Review');
    expect(liveCheck).toHaveBeenCalledTimes(1);
    expect(result.type).toBe('ambiguous');
    if (result.type !== 'ambiguous') return;
    const titles = result.options.map((o) => o.title);
    expect(titles).not.toContain('Fee Review Meeting March');
    expect(titles).toContain('Fee Review Meeting April');
    expect(result.options.find((o) => o.kind === 'bsb')?.ref).toEqual({
      sourceId: noteId(2),
      version: '2026-05-01T00:00:00Z',
      revision: 2,
    });
  });
});
