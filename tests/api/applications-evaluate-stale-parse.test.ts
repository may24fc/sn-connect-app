// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A résumé parse that never wrote a final status (its run was cancelled, or stranded by a deploy)
 * leaves the row `parsing`. Once that status is older than the parse run's lifetime, the evaluate
 * route takes it back and parses again; a fresh `parsing` status still blocks.
 */

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  requeue: vi.fn(),
  reset: vi.fn(),
  send: vi.fn(),
}));

vi.mock('@/app/api/jobs/_lib', () => ({
  getAuthedSupabase: async () => ({
    supabase: {
      from: () => {
        const chain = {
          select: () => chain,
          eq: () => chain,
          is: () => chain,
          single: async () => ({
            data: {
              id: 'app-1',
              parsed_resume_markdown: null,
              cv_url: 'resumes/1_cv.docx',
              resume_url: null,
              job_posting_id: 'job-1',
            },
            error: null,
          }),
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
  requeueParsingApplication: mocks.requeue,
  resetApplicationEvaluationState: mocks.reset,
}));
vi.mock('@/lib/inngest/client', () => ({ inngest: { send: mocks.send } }));

import { POST } from '@/app/api/applications/[id]/evaluate/route';
import { STALE_PARSING_AFTER_MS, isStaleParsing } from '@/lib/ats/resume-parse-timing';

async function evaluate() {
  const response = await POST(
    new Request('http://localhost/api/applications/app-1/evaluate') as never,
    {
      params: Promise.resolve({ id: 'app-1' }),
    }
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.reset.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue({ ids: ['evt'] });
});

describe('POST /api/applications/[id]/evaluate with a parsing status', () => {
  it('takes back a stale parse and queues the résumé again', async () => {
    mocks.getStatus.mockResolvedValue('parsing');
    mocks.requeue.mockResolvedValue(true);
    const before = Date.now();

    const { status } = await evaluate();
    const after = Date.now();

    expect(status).toBe(200);
    // Only a status written before now minus the run's lifetime counts as stale.
    const [, writtenBefore] = mocks.requeue.mock.calls[0] as [string, Date];
    expect(writtenBefore.getTime()).toBeGreaterThanOrEqual(before - STALE_PARSING_AFTER_MS);
    expect(writtenBefore.getTime()).toBeLessThanOrEqual(after - STALE_PARSING_AFTER_MS);
    expect(mocks.send).toHaveBeenCalledWith({
      name: 'ats/resume.upload',
      data: { applicationId: 'app-1', filePath: 'resumes/1_cv.docx' },
    });
  });

  it('still refuses a parse that is running (or lost the race to another retry)', async () => {
    mocks.getStatus.mockResolvedValue('parsing');
    mocks.requeue.mockResolvedValue(false);

    const { status } = await evaluate();

    expect(status).toBe(409);
    expect(mocks.reset).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each(['queued', 'evaluating'])('does not apply stale recovery to %s', async (current) => {
    mocks.getStatus.mockResolvedValue(current);

    const { status } = await evaluate();

    expect(status).toBe(409);
    expect(mocks.requeue).not.toHaveBeenCalled();
  });
});

describe('isStaleParsing', () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it('is true only for a parsing status older than the run lifetime', () => {
    expect(isStaleParsing('parsing', ago(STALE_PARSING_AFTER_MS + 1_000), now)).toBe(true);
    expect(isStaleParsing('parsing', ago(STALE_PARSING_AFTER_MS - 1_000), now)).toBe(false);
    expect(isStaleParsing('evaluating', ago(STALE_PARSING_AFTER_MS * 2), now)).toBe(false);
    expect(isStaleParsing('parsing', null, now)).toBe(false);
    expect(isStaleParsing('parsing', 'not a date', now)).toBe(false);
  });

  it('outlasts the parse function finish timeout', () => {
    expect(STALE_PARSING_AFTER_MS).toBeGreaterThan(10 * 60_000);
  });
});
