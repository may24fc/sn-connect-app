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

type Handler = (ctx: { event: unknown; step: unknown }) => Promise<unknown>;

vi.mock('@/lib/inngest/client', () => ({
  inngest: { createFunction: (_config: unknown, _trigger: unknown, handler: Handler) => handler },
}));
vi.mock('langwatch/observability', () => {
  const span = {
    setType: vi.fn(),
    setInput: vi.fn(),
    setOutput: vi.fn(),
    setAttribute: vi.fn(),
    recordException: vi.fn(),
  };
  return {
    getLangWatchTracer: () => ({
      withActiveSpan: (_name: string, callback: (s: typeof span) => unknown) => callback(span),
    }),
  };
});
vi.mock('@/lib/ats/evaluation', () => ({
  claimApplicationEvaluationStatus: mocks.claim,
  getApplicationEvaluationStatus: vi.fn(),
  updateApplicationEvaluationStatus: mocks.updateStatus,
}));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => ({
    storage: { from: () => ({ download: mocks.download }) },
    from: () => ({
      update: (values: unknown) => {
        mocks.update(values);
        const chain = { eq: () => chain, is: async () => ({ error: null }) };
        return chain;
      },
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

function step() {
  return {
    run: vi.fn(async (_name: string, fn: () => unknown) => fn()),
    sendEvent: vi.fn(async () => undefined),
  };
}

async function run(bytes: Uint8Array) {
  mocks.download.mockResolvedValue({ data: new Blob([bytes], { type: DOCX_TYPE }), error: null });
  const s = step();
  const result = await (parseResume as unknown as Handler)({
    event: { data: { applicationId: 'app-1', filePath: 'resumes/1_cv.docx' } },
    step: s,
  });
  return { result, step: s };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claim.mockResolvedValue(true);
});

describe('parse-resume with a .docx', () => {
  it('parses a real Word résumé through the Worker', async () => {
    const doc = new Document({ sections: [{ children: [new Paragraph(RESUME_LINE)] }] });
    const { result, step: s } = await run(new Uint8Array(await Packer.toBuffer(doc)));

    expect(extractDocxText).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'parsed' });
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ parsed_resume_markdown: RESUME_LINE })
    );
    expect(s.sendEvent).toHaveBeenCalled();
  });

  it('marks the parse failed, without retrying, when the Word file cannot be read', async () => {
    const { result, step: s } = await run(new Uint8Array(Buffer.from('not a word package')));

    expect(result).toEqual({ status: 'failed', reason: 'Resume file could not be read' });
    expect(mocks.updateStatus).toHaveBeenCalledWith('app-1', 'failed');
    expect(s.run).toHaveBeenCalledWith('mark-parse-unreadable', expect.any(Function));
    expect(s.sendEvent).not.toHaveBeenCalled();
  });
});
