import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auditInsert: vi.fn(),
  openaiCreate: vi.fn(),
}));

type Handler = (ctx: {
  event: { data: { applicationId: string } };
  step: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> };
}) => Promise<unknown>;

vi.mock('../../apps/web/src/lib/inngest/client', () => ({
  inngest: {
    createFunction: (_config: unknown, _trigger: unknown, handler: Handler) => handler,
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
  claimApplicationEvaluationStatus: vi.fn().mockResolvedValue(true),
  getApplicationEvaluationStatus: vi.fn(),
  updateApplicationEvaluationStatus: vi.fn(),
}));

function chain(result: unknown) {
  const select = {
    eq: () => select,
    is: () => select,
    single: () => Promise.resolve(result),
  };
  // save-result awaits `update(...).eq(...).is(...)` directly.
  const update = { eq: () => ({ is: () => Promise.resolve({ error: null }) }) };
  return { select: () => select, update: () => update };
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

async function runHandler(): Promise<unknown> {
  const { evaluateResume } = await import('@/lib/inngest/functions/evaluate-resume');
  const handler = evaluateResume as unknown as Handler;
  return handler({
    event: { data: { applicationId: APPLICATION_ID } },
    step: { run: (_id, fn) => fn() },
  });
}

describe('evaluateResume audit-log step', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.OPENAI_API_KEY = 'test-key';
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.auditInsert.mockReset().mockResolvedValue({ error: null });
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
});
