// @vitest-environment node
import { Document, Packer, Paragraph } from 'docx';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Inngest résumé parser reads Word files through the isolated Worker (real extraction here;
 * only storage, the database, tracing and Inngest itself are stubbed).
 */

const mocks = vi.hoisted(() => ({
  download: vi.fn(),
  update: vi.fn(),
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
  releaseResumeParse: mocks.update,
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
    event: { data: { applicationId: 'app-1', filePath: 'resumes/1_cv.docx' } },
    step: s,
    runId: 'run-1',
  });
  return { result, step: s };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claim.mockResolvedValue(true);
  mocks.update.mockResolvedValue(true);
});

describe('parse-resume with a .docx', () => {
  it('parses a real Word résumé through the Worker', async () => {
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
    // Saved in one write fenced to this run (its run id), which also releases the claim.
    expect(mocks.update).toHaveBeenCalledWith('app-1', 'run-1', {
      ai_evaluation_status: 'queued',
      parsed_resume_markdown: RESUME_LINE,
    });
    expect(s.sendEvent).toHaveBeenCalled();
  });

  it('marks the parse failed, without retrying, when the Word file cannot be read', async () => {
    const { result, step: s } = await run(new Uint8Array(Buffer.from('not a word package')));

    expect(result).toEqual({ status: 'failed', reason: 'Resume file could not be read' });
    expect(mocks.update).toHaveBeenCalledWith('app-1', 'run-1', { ai_evaluation_status: 'failed' });
    expect(s.outputs.get('parse-resume-file')).toEqual({ status: 'failed', reason: 'unreadable' });
    // The status write is its own step, after the read, so retrying it never reads the file again.
    expect([...s.outputs.keys()]).toEqual([
      'claim-parse-work',
      'parse-resume-file',
      'mark-parse-rejected',
    ]);
    expect(s.sendEvent).not.toHaveBeenCalled();
  });

  it('saves nothing and sends no event when another run has taken the claim', async () => {
    mocks.update.mockResolvedValue(false); // the row is no longer parsing under this run id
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
    expect(mocks.update).not.toHaveBeenCalledWith(
      'app-1',
      'run-1',
      expect.objectContaining({ ai_evaluation_status: 'queued' })
    );
  });

  it('never lets a raw storage error reach Inngest or tracing', async () => {
    mocks.download.mockResolvedValue({ data: null, error: { message: RAW_STORAGE_ERROR } });
    const s = step();
    const handler = (parseResume as unknown as Handler)({
      event: { data: { applicationId: 'app-1', filePath: 'resumes/1_cv.docx' } },
      step: s,
      runId: 'run-1',
    });

    await expect(handler).rejects.toThrow(/^resume_download_failed$/);
    const recorded = span.recordException.mock.calls.map(([error]) => String(error));
    expect(recorded).toEqual(['ResumeParseError: resume_download_failed']);
    expect(JSON.stringify(recorded)).not.toContain('raw-storage-detail');
  });
});
