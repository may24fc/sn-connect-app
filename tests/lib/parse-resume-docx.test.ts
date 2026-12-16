// @vitest-environment node
import { Document, Packer, Paragraph } from 'docx';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Inngest résumé parser reads Word files through the isolated Worker (real extraction here;
 * only storage, the database, tracing and Inngest itself are stubbed).
 */

const mocks = vi.hoisted(() => ({
  download: vi.fn(),
  save: vi.fn(),
  release: vi.fn(),
  updateStatus: vi.fn(),
  claim: vi.fn(),
}));

type Handler = (ctx: { event: unknown; step: unknown; runId: string }) => Promise<unknown>;

vi.mock('@/lib/inngest/client', () => ({
  inngest: { createFunction: (_config: unknown, _trigger: unknown, handler: Handler) => handler },
}));
const span = vi.hoisted(() => ({
  setType: vi.fn(),
  setInput: vi.fn(),
  setOutput: vi.fn(),
  setAttribute: vi.fn(),
  recordException: vi.fn(),
}));
vi.mock('langwatch/observability', () => ({
  getLangWatchTracer: () => ({
    withActiveSpan: (_name: string, callback: (s: typeof span) => unknown) => callback(span),
  }),
}));
vi.mock('@/lib/ats/evaluation', () => ({
  claimResumeParse: mocks.claim,
  getApplicationEvaluationStatus: vi.fn(),
  releaseResumeParse: mocks.release,
  saveResumeParse: mocks.save,
}));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => ({
    storage: { from: () => ({ download: mocks.download }) },
    from: () => ({
      select: () => ({
        eq: () => ({ single: async () => ({ data: { email: 'a@example.com', full_name: 'A' } }) }),
      }),
    }),
  }),
}));
vi.mock('@/lib/docx/extract-docx-text.server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/docx/extract-docx-text.server')>();
  return { ...actual, extractDocxText: vi.fn(actual.extractDocxText) };
});
vi.mock('@/lib/observability/logger', () => ({ logEvent: vi.fn() }));

import { extractDocxText } from '@/lib/docx/extract-docx-text.server';
import { parseResume } from '@/lib/inngest/functions/parse-resume';

const RESUME_LINE = 'Jordan Vale, barista and shift lead, jordan.vale@example.com';
const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const G1 = '11111111-1111-4111-8111-111111111111';
const EVENT = { data: { applicationId: 'app-1', filePath: 'resumes/1_cv.docx', generation: G1 } };

const RAW_STORAGE_ERROR = 'raw-storage-detail bucket applications object resumes/1_cv.docx';

/** Runs each step inline and keeps what it returned (what Inngest would store). */
function step() {
  const outputs = new Map<string, unknown>();
  return {
    outputs,
    run: vi.fn(async (name: string, fn: () => unknown) => {
      const output = await fn();
      outputs.set(name, output);
      return output;
    }),
    sendEvent: vi.fn(async () => undefined),
  };
}

async function run(bytes: Uint8Array) {
  mocks.download.mockResolvedValue({ data: new Blob([bytes], { type: DOCX_TYPE }), error: null });
  const s = step();
  const result = await (parseResume as unknown as Handler)({
    event: EVENT,
    step: s,
    runId: 'run-1',
  });
  return { result, step: s };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claim.mockResolvedValue(true);
  mocks.save.mockResolvedValue(true);
  mocks.release.mockResolvedValue(true);
});

// Each real Word read starts a child process that loads mammoth and jszip.
describe('parse-resume with a .docx', { timeout: 30_000 }, () => {
  it('parses a real Word résumé through its child process', async () => {
    const doc = new Document({ sections: [{ children: [new Paragraph(RESUME_LINE)] }] });
    const { result, step: s } = await run(new Uint8Array(await Packer.toBuffer(doc)));

    expect(extractDocxText).toHaveBeenCalledTimes(1);
    expect(extractDocxText).toHaveBeenCalledWith(expect.any(Uint8Array), {
      timeoutMs: 20_000,
      transfer: true,
    });
    expect(result).toMatchObject({ status: 'parsed' });
    // Download, read and save are one step; its stored output is counts only.
    expect([...s.outputs.keys()]).toEqual(['claim-parse-work', 'parse-resume-file']);
    expect(s.outputs.get('parse-resume-file')).toEqual({
      status: 'parsed',
      characters: RESUME_LINE.length,
      originalCharacters: RESUME_LINE.length,
      truncated: false,
    });
    // Claimed and saved in writes fenced to the event's generation.
    expect(mocks.claim).toHaveBeenCalledWith('app-1', G1, 'run-1');
    expect(mocks.save).toHaveBeenCalledWith('app-1', G1, 'run-1', {
      parsed_resume_markdown: RESUME_LINE,
    });
    expect(s.sendEvent).toHaveBeenCalledWith('trigger-evaluation', {
      id: `ats-resume-parsed-${G1}`,
      name: 'ats/resume.parsed',
      data: { applicationId: 'app-1', generation: G1 },
    });
  });

  it('marks the parse failed, without retrying, when the Word file cannot be read', async () => {
    const { result, step: s } = await run(new Uint8Array(Buffer.from('not a word package')));

    expect(result).toEqual({ status: 'failed', reason: 'Resume file could not be read' });
    expect(mocks.release).toHaveBeenCalledWith('app-1', G1, 'run-1');
    expect(s.outputs.get('parse-resume-file')).toEqual({ status: 'failed', reason: 'unreadable' });
    // The status write is its own step, after the read, so retrying it never reads the file again.
    expect([...s.outputs.keys()]).toEqual([
      'claim-parse-work',
      'parse-resume-file',
      'mark-parse-rejected',
    ]);
    expect(s.sendEvent).not.toHaveBeenCalled();
  });

  it('saves nothing and sends no event when the row was enqueued again (newer generation)', async () => {
    mocks.save.mockResolvedValue(false); // the row now carries a newer generation
    const doc = new Document({ sections: [{ children: [new Paragraph(RESUME_LINE)] }] });
    const { result, step: s } = await run(new Uint8Array(await Packer.toBuffer(doc)));

    expect(result).toMatchObject({ status: 'ignored' });
    expect(s.outputs.get('parse-resume-file')).toEqual({ status: 'superseded' });
    expect(s.sendEvent).not.toHaveBeenCalled();
  });

  it('fails the step with a fixed code when Word files cannot be read right now, so Inngest retries', async () => {
    vi.mocked(extractDocxText).mockResolvedValueOnce({ ok: false, kind: 'unavailable' });
    const doc = new Document({ sections: [{ children: [new Paragraph(RESUME_LINE)] }] });

    await expect(run(new Uint8Array(await Packer.toBuffer(doc)))).rejects.toThrow(
      /^resume_extraction_unavailable$/
    );
    // Nothing saved; only the catch's fenced failure write.
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith('app-1', G1, 'run-1');
  });

  it('never lets a raw storage error reach Inngest or tracing', async () => {
    mocks.download.mockResolvedValue({ data: null, error: { message: RAW_STORAGE_ERROR } });
    const s = step();
    const handler = (parseResume as unknown as Handler)({
      event: EVENT,
      step: s,
      runId: 'run-1',
    });

    await expect(handler).rejects.toThrow(/^resume_download_failed$/);
    const recorded = span.recordException.mock.calls.map(([error]) => String(error));
    expect(recorded).toEqual(['ResumeParseError: resume_download_failed']);
    expect(JSON.stringify(recorded)).not.toContain('raw-storage-detail');
  });

  it('a save that committed before its step was checkpointed is re-applied, and evaluation is sent once', async () => {
    // The row as the database holds it, with the fenced write rules of saveResumeParse.
    const row = { status: 'parsing', generation: G1, run: 'run-1' };
    mocks.save.mockImplementation(async (_id: string, generation: string, runId: string) => {
      if (row.generation !== generation || row.run !== runId) return false;
      if (!['parsing', 'queued'].includes(row.status)) return false;
      row.status = 'queued';
      return true;
    });
    // The failure handler's write, with releaseResumeParse's rule: only `parsing` under G1.
    mocks.release.mockImplementation(async (_id: string, generation: string, runId: string) => {
      if (row.generation !== generation || row.run !== runId || row.status !== 'parsing') {
        return false;
      }
      row.status = 'failed';
      return true;
    });
    const doc = new Document({ sections: [{ children: [new Paragraph(RESUME_LINE)] }] });
    const bytes = new Uint8Array(await Packer.toBuffer(doc));
    mocks.download.mockImplementation(async () => ({
      data: new Blob([bytes], { type: DOCX_TYPE }),
      error: null,
    }));

    // Inngest's memo across invocations: a step's output is kept only once it is checkpointed.
    const memo = new Map<string, unknown>();
    let loseNextParseCheckpoint = true;
    const sent: Array<unknown> = [];
    const delivered = new Set<string>();
    const s = {
      run: vi.fn(async (name: string, fn: () => unknown) => {
        if (memo.has(name)) return memo.get(name);
        const output = await fn();
        if (name === 'parse-resume-file' && loseNextParseCheckpoint) {
          loseNextParseCheckpoint = false;
          throw new Error('connection reset before the step result was stored');
        }
        memo.set(name, output);
        return output;
      }),
      sendEvent: vi.fn(async (_name: string, payload: { id: string }) => {
        sent.push(payload);
        delivered.add(payload.id); // Inngest drops a second event with the same id
      }),
    };
    const invoke = () =>
      (parseResume as unknown as Handler)({ event: EVENT, step: s, runId: 'run-1' });

    await expect(invoke()).rejects.toThrow();
    expect(row.status).toBe('queued'); // the save had committed
    // The run is retried from its checkpoints; the save step runs again under the same generation.
    await expect(invoke()).resolves.toMatchObject({ status: 'parsed' });
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(sent).toEqual([expect.objectContaining({ id: `ats-resume-parsed-${G1}` })]);
    expect(delivered.size).toBe(1);
    // The first attempt's failure handler ran, but its fenced write could not undo the save.
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(row.status).toBe('queued');
  });

  it('a distinct run of the same event (rerun, or a resend after deduplication) does nothing', async () => {
    mocks.claim.mockResolvedValue(false); // the row is held by, or was finished by, another run
    const s = step();
    const result = await (parseResume as unknown as Handler)({
      event: EVENT,
      step: s,
      runId: 'run-2',
    });

    expect(result).toMatchObject({ status: 'ignored' });
    expect(mocks.claim).toHaveBeenCalledWith('app-1', G1, 'run-2');
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(s.sendEvent).not.toHaveBeenCalled();
  });
});
