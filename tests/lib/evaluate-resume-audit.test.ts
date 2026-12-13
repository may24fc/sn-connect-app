import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auditInsert: vi.fn(),
  openaiCreate: vi.fn(),
  claim: vi.fn(),
  save: vi.fn(),
  fail: vi.fn(),
  config: {} as Record<string, unknown>,
}));

type Handler = (ctx: {
  event: { data: { applicationId: string; generation?: string } };
  step: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> };
  runId: string;
}) => Promise<unknown>;

vi.mock('../../apps/web/src/lib/inngest/client', () => ({
  inngest: {
    createFunction: (config: Record<string, unknown>, _trigger: unknown, handler: Handler) => {
      mocks.config = config;
      return handler;
    },
  },
}));

vi.mock('langwatch/observability', () => {
  const span = {
    setType: vi.fn(),
    setInput: vi.fn(),
    setOutput: vi.fn(),
    setAttribute: vi.fn(),
    setRequestModel: vi.fn(),
    recordException: vi.fn(),
  };
  return {
    getLangWatchTracer: () => ({
      withActiveSpan: (_name: string, fn: (s: typeof span) => unknown) => fn(span),
    }),
  };
});

vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: mocks.openaiCreate } };
  },
}));

vi.mock('@/lib/ats/evaluation', () => ({
  claimResumeEvaluation: mocks.claim,
  saveResumeEvaluation: mocks.save,
  failResumeEvaluation: mocks.fail,
  getApplicationEvaluationStatus: vi.fn(),
}));

function chain(result: unknown) {
  const select = {
    eq: () => select,
    is: () => select,
    single: () => Promise.resolve(result),
  };
  return { select: () => select };
}

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => ({
    from: (table: string) => {
      if (table === 'job_applications') {
        return chain({
          data: {
            id: 'app',
            parsed_resume_markdown: '# CV',
            job_posting_id: 'job',
            full_name: 'Jane',
          },
          error: null,
        });
      }
      if (table === 'job_postings') {
        return chain({
          data: {
            id: 'job',
            title: 'Eng',
            description: '',
            requirements: '',
            job_requisitions: [],
          },
          error: null,
        });
      }
      if (table === 'audit_logs') return { insert: mocks.auditInsert };
      throw new Error(`Unexpected table ${table}`);
    },
  }),
}));

const APPLICATION_ID = '44444444-4444-4444-8444-444444444444';

const GENERATION = '55555555-5555-4555-8555-555555555555';

const RUN_ID = '01JRUNFICTIONALEVALAAAAAAAA';

async function runHandler(
  generation: string | null = GENERATION,
  runId: string = RUN_ID
): Promise<unknown> {
  const { evaluateResume } = await import('@/lib/inngest/functions/evaluate-resume');
  const handler = evaluateResume as unknown as Handler;
  return handler({
    event: {
      data: generation
        ? { applicationId: APPLICATION_ID, generation }
        : { applicationId: APPLICATION_ID },
    },
    step: { run: (_id, fn) => fn() },
    runId,
  });
}

describe('evaluateResume audit-log step', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.OPENAI_API_KEY = 'test-key';
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.auditInsert.mockReset().mockResolvedValue({ error: null });
    mocks.openaiCreate.mockClear();
    mocks.claim.mockReset().mockResolvedValue(true);
    mocks.save.mockReset().mockResolvedValue(true);
    mocks.fail.mockReset().mockResolvedValue(true);
    mocks.openaiCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              matchScore: 80,
              topStrengths: ['Strong TypeScript leakmarker'],
              missingRequirements: ['Kubernetes leakmarker'],
              executiveSummary: 'ok',
            }),
          },
        },
      ],
    });
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('writes operation UPDATE with the application id', async () => {
    await expect(runHandler()).resolves.toMatchObject({ status: 'evaluated' });

    expect(mocks.auditInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ats_resume_evaluated',
        table_name: 'job_applications',
        record_id: APPLICATION_ID,
        operation: 'UPDATE',
      })
    );
  });

  it('stores counts only, never model free text derived from the resume', async () => {
    await runHandler();

    const payload = mocks.auditInsert.mock.calls[0]?.[0] as { metadata: Record<string, unknown> };
    expect(JSON.stringify(payload)).not.toContain('leakmarker');
    expect(payload.metadata).not.toHaveProperty('topStrengths');
    expect(payload.metadata).not.toHaveProperty('missingRequirements');
    expect(payload.metadata).toMatchObject({
      topStrengthsCount: 1,
      missingRequirementsCount: 1,
    });
    for (const value of Object.values(payload.metadata)) {
      expect(['number', 'string', 'boolean']).toContain(typeof value);
    }
  });

  it('logs a rejected audit write without the message and still succeeds', async () => {
    const message = 'invalid input syntax for type uuid: "leaky-value"';
    mocks.auditInsert.mockResolvedValue({ error: { code: '22P02', message } });

    await expect(runHandler()).resolves.toMatchObject({ status: 'evaluated' });

    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).toContain('22P02');
    expect(logged).not.toContain('leaky-value');
  });

  it("claims, saves and fails only under the event's generation", async () => {
    await runHandler();
    expect(mocks.claim).toHaveBeenCalledWith(APPLICATION_ID, GENERATION, RUN_ID);
    expect(mocks.save).toHaveBeenCalledWith(APPLICATION_ID, GENERATION, RUN_ID, expect.any(Object));

    mocks.openaiCreate.mockRejectedValueOnce(new Error('model down'));
    await expect(runHandler()).rejects.toThrow();
    expect(mocks.fail).toHaveBeenCalledWith(APPLICATION_ID, GENERATION, RUN_ID);
  });

  it('an event without a generation (legacy parser) writes only rows with none', async () => {
    await runHandler(null);
    expect(mocks.claim).toHaveBeenCalledWith(APPLICATION_ID, null, RUN_ID);
    expect(mocks.save).toHaveBeenCalledWith(APPLICATION_ID, null, RUN_ID, expect.any(Object));
  });

  it('a late run of a retried row saves nothing and writes no audit row', async () => {
    mocks.save.mockResolvedValue(false); // the row now carries a newer generation
    await expect(runHandler()).resolves.toMatchObject({ status: 'ignored' });
    expect(mocks.auditInsert).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it('an older enqueue, or a distinct run of the same event, whose claim does not match does nothing', async () => {
    mocks.claim.mockResolvedValue(false);
    await expect(runHandler()).resolves.toMatchObject({ status: 'ignored' });
    expect(mocks.openaiCreate).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('a started run is bounded, so a stranded evaluating row is known stale after the margin', async () => {
    const { EVALUATION_STALE_AFTER_MS, RESUME_EVALUATION_FINISH_TIMEOUT } = await import(
      '@/lib/ats/resume-parse-timing'
    );
    await import('@/lib/inngest/functions/evaluate-resume');
    expect(mocks.config).toMatchObject({
      id: 'ats-evaluate-resume',
      timeouts: { finish: RESUME_EVALUATION_FINISH_TIMEOUT },
    });
    expect(RESUME_EVALUATION_FINISH_TIMEOUT).toBe('15m');
    expect(EVALUATION_STALE_AFTER_MS).toBe(20 * 60_000);
  });
});
