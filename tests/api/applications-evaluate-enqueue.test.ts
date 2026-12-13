// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * POST /api/applications/[id]/evaluate enqueues with one conditional update and never leaves a row
 * that cannot be retried: a failed or unacknowledged send is undone, and a row stuck `queued` or
 * `parsing` becomes eligible again once stale (the rule itself is tested in
 * tests/lib/ats-evaluation-enqueue.test.ts).
 */

const mocks = vi.hoisted(() => ({
  application: {} as Record<string, unknown>,
  getStatus: vi.fn(),
  queue: vi.fn(),
  revert: vi.fn(),
  send: vi.fn(),
  logEvent: vi.fn(),
}));

vi.mock('@/app/api/jobs/_lib', () => ({
  getAuthedSupabase: async () => ({
    supabase: {
      from: () => {
        const chain = {
          select: () => chain,
          eq: () => chain,
          is: () => chain,
          single: async () => ({ data: mocks.application, error: null }),
        };
        return chain;
      },
    },
    user: { id: 'user-1' },
    role: 'admin',
    hasAtsGrant: true,
    error: null,
  }),
  hasAtsAccess: () => true,
}));
vi.mock('@/lib/ats/evaluation', () => ({
  getApplicationEvaluationStatus: mocks.getStatus,
  queueApplicationForEvaluation: mocks.queue,
  revertEvaluationEnqueue: mocks.revert,
}));
vi.mock('@/lib/inngest/client', () => ({ inngest: { send: mocks.send } }));
vi.mock('@/lib/observability/logger', () => ({ logEvent: mocks.logEvent }));

import { POST } from '@/app/api/applications/[id]/evaluate/route';

const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';

async function evaluate() {
  const response = await POST(
    new Request('http://localhost/api/applications/app-1/evaluate') as never,
    { params: Promise.resolve({ id: 'app-1' }) }
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.application = {
    id: 'app-1',
    parsed_resume_markdown: null,
    cv_url: 'resumes/1_cv.docx',
    resume_url: null,
    job_posting_id: 'job-1',
  };
  mocks.queue.mockResolvedValue(G1);
  mocks.send.mockResolvedValue({ ids: ['evt'] });
  mocks.revert.mockResolvedValue(true);
});

describe('POST /api/applications/[id]/evaluate', () => {
  it('enqueues once and sends the upload with its generation and an id derived from it', async () => {
    const { status } = await evaluate();

    expect(status).toBe(200);
    expect(mocks.queue).toHaveBeenCalledWith('app-1');
    expect(mocks.send).toHaveBeenCalledWith({
      id: `ats-resume-upload-${G1}`,
      name: 'ats/resume.upload',
      data: { applicationId: 'app-1', filePath: 'resumes/1_cv.docx', generation: G1 },
    });
    expect(mocks.revert).not.toHaveBeenCalled();
  });

  it('refuses a row that is busy (including a fresh parse), without sending', async () => {
    mocks.queue.mockResolvedValue(null);
    mocks.getStatus.mockResolvedValue('parsing');

    const { status, body } = await evaluate();

    expect(status).toBe(409);
    expect(body.error).toMatch(/parsing/);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('concurrent requests enqueue once: only the request that won the update sends', async () => {
    mocks.queue.mockResolvedValueOnce(G1).mockResolvedValueOnce(null);
    mocks.getStatus.mockResolvedValue('queued');

    const results = await Promise.all([evaluate(), evaluate()]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('undoes the enqueue when the send fails, leaving the row retryable (failed)', async () => {
    mocks.send.mockRejectedValue(new Error('network detail'));

    const { status, body } = await evaluate();

    expect(status).toBe(502);
    expect(mocks.revert).toHaveBeenCalledWith('app-1', G1);
    expect(JSON.stringify(body)).not.toContain('network detail');
    expect(mocks.logEvent).toHaveBeenCalledWith('error', 'ats_evaluation_enqueue_failed', {
      reverted: true,
    });
  });

  it('a lost acknowledgement (event accepted, send reported failed) is undone the same way', async () => {
    // The event reached Inngest but the response was lost: the route cannot tell, so it reverts to
    // `failed`. A retry from the page is accepted at once (failed is settled) under a new
    // generation, so if the first event is delivered after all, its run matches nothing (the
    // database side is checked in the local-DB evidence).
    mocks.send.mockImplementationOnce(async () => {
      throw new Error('socket hang up');
    });

    const first = await evaluate();
    expect(first.status).toBe(502);
    expect(mocks.revert).toHaveBeenCalledTimes(1);

    mocks.queue.mockResolvedValue(G2);
    const retry = await evaluate();
    expect(retry.status).toBe(200);
    expect(mocks.send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: `ats-resume-upload-${G2}`,
        data: expect.objectContaining({ generation: G2 }),
      })
    );
  });

  it('still answers when the undo also fails (the queued row then recovers once stale)', async () => {
    mocks.send.mockRejectedValue(new Error('down'));
    mocks.revert.mockRejectedValue(new Error('db down'));

    const { status } = await evaluate();

    expect(status).toBe(502);
    expect(mocks.logEvent).toHaveBeenCalledWith('error', 'ats_evaluation_enqueue_failed', {
      reverted: false,
    });
  });

  it('a parse cancelled after saving its text is evaluated, not parsed again', async () => {
    mocks.application = { ...mocks.application, parsed_resume_markdown: 'Saved résumé text' };

    const { status, body } = await evaluate();

    expect(status).toBe(200);
    expect(body).toMatchObject({ data: { status: 'evaluation_queued' } });
    expect(mocks.send).toHaveBeenCalledWith({
      id: `ats-resume-parsed-${G1}`,
      name: 'ats/resume.parsed',
      data: { applicationId: 'app-1', generation: G1 },
    });
  });

  it('refuses before enqueueing when there is neither text nor a file', async () => {
    mocks.application = { ...mocks.application, cv_url: null };

    const { status } = await evaluate();

    expect(status).toBe(400);
    expect(mocks.queue).not.toHaveBeenCalled();
  });
});
