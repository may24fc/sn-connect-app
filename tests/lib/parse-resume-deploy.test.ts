// @vitest-environment node
import { createHash } from 'node:crypto';
import { Document, Packer, Paragraph } from 'docx';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Deploy safety for the résumé parser, driven through the real Inngest SDK `serve()` handler with
 * the requests Inngest's executor sends (function id, requested step hash, memoized steps). Only the
 * database, storage, tracing and outbound event sending are stubbed.
 */

const env = vi.hoisted(() => {
  const previous = process.env.INNGEST_DEV;
  // Dev mode: the handler skips request signing, as it does against the local dev server.
  process.env.INNGEST_DEV = '1';
  return { previous };
});

const mocks = vi.hoisted(() => ({
  updates: [] as Array<Record<string, unknown>>,
  filters: [] as Array<Array<unknown>>,
  email: 'a@example.com',
  claim: vi.fn(),
  release: vi.fn(),
  legacyClaim: vi.fn(),
  legacyStatus: vi.fn(),
}));

vi.mock('@/lib/ats/evaluation', () => ({
  claimResumeParse: mocks.claim,
  releaseResumeParse: mocks.release,
  claimApplicationEvaluationStatus: mocks.legacyClaim,
  getApplicationEvaluationStatus: vi.fn(),
  updateApplicationEvaluationStatus: mocks.legacyStatus,
}));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => ({
    from: () => ({
      update: (values: Record<string, unknown>) => {
        mocks.updates.push(values);
        // Records every filter; awaiting the chain resolves like PostgREST with no error.
        const filter =
          (name: string) =>
          (...args: Array<unknown>) => {
            mocks.filters.push([name, ...args]);
            return chain;
          };
        const chain = Object.assign(Promise.resolve({ error: null }), {
          eq: filter('eq'),
          is: filter('is'),
        });
        return chain;
      },
      select: () => ({
        eq: () => ({ single: async () => ({ data: { email: mocks.email, full_name: 'A' } }) }),
      }),
    }),
  }),
}));
vi.mock('@/lib/observability/logger', () => ({ logEvent: vi.fn() }));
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

import { inngest } from '@/lib/inngest/client';
import { parseResume } from '@/lib/inngest/functions/parse-resume';
import { parseResumeLegacy } from '@/lib/inngest/functions/parse-resume-legacy';
import { serve } from 'inngest/edge';

const send = vi.spyOn(inngest, 'send');
const handler = serve({ client: inngest, functions: [parseResume, parseResumeLegacy] });

const OLD_FN = 'ats-parse-resume';
const NEW_FN = 'ats-parse-resume-v2';
const RUN_ID = '01JRUNFICTIONAL0000000000';
const G1 = '11111111-1111-4111-8111-111111111111';
const RESUME_LINE = 'Jordan Vale, barista and shift lead at the harbour branch';
const event = {
  name: 'ats/resume.upload',
  // Old (legacy) runs ignore the generation; new runs fence every write to it.
  data: { applicationId: 'app-1', filePath: 'resumes/1_cv.docx', generation: G1 },
  id: 'evt-1',
  ts: 1,
};

/** How the SDK names a step on the wire. */
const hash = (stepId: string) => createHash('sha1').update(stepId).digest('hex');

type Memo = { data: unknown } | { error: { name: string; message: string } };

/** The parts of a fetch Request the edge adapter reads. */
function request(url: string, method: string, body = ''): Request {
  const fake = {
    url,
    method,
    headers: new Headers({ 'content-type': 'application/json', host: 'localhost' }),
    text: async () => body,
  };
  return fake as unknown as Request;
}

/** One executor call: run `fnId`, asking for `stepId` ("step" = find the next step). */
async function call(fnId: string, stepId: string, memo: Record<string, Memo>) {
  const steps = Object.fromEntries(Object.entries(memo).map(([id, value]) => [hash(id), value]));
  const stack = Object.keys(steps);
  const url = `http://localhost/api/inngest?fnId=${inngest.id}-${fnId}&stepId=${stepId === 'step' ? 'step' : hash(stepId)}`;
  const response = await handler(
    request(
      url,
      'POST',
      JSON.stringify({
        version: 1,
        event,
        events: [event],
        steps,
        ctx: {
          run_id: RUN_ID,
          attempt: 1,
          disable_immediate_execution: true,
          use_api: false,
          stack: { stack, current: stack.length },
        },
      })
    )
  );
  return { status: response.status, headers: response.headers, body: await response.text() };
}

const config = (fn: typeof parseResume | typeof parseResumeLegacy) =>
  fn.getConfig({ baseUrl: new URL('http://localhost/api/inngest'), appPrefix: inngest.id })[0];

let downloadMemo: Record<string, Memo>;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.updates.length = 0;
  mocks.filters.length = 0;
  mocks.email = 'a@example.com';
  send.mockResolvedValue({ ids: ['evt'] });
  mocks.release.mockResolvedValue(true);
  mocks.legacyStatus.mockResolvedValue(undefined);
  const doc = new Document({ sections: [{ children: [new Paragraph(RESUME_LINE)] }] });
  downloadMemo = {
    'claim-parse-work': { data: { claimed: true, status: 'parsing' } },
    'download-file': {
      data: {
        buffer: (await Packer.toBuffer(doc)).toString('base64'),
        ext: 'docx',
        contentType: null,
      },
    },
  };
});

afterAll(() => {
  if (env.previous === undefined) Reflect.deleteProperty(process.env, 'INNGEST_DEV');
  else process.env.INNGEST_DEV = env.previous;
});

describe('runs of the old function in flight at deploy', () => {
  it('a retry of old step "extract-text" is served by the legacy function, unchanged', async () => {
    const response = await call(OLD_FN, 'extract-text', downloadMemo);

    expect(response.status).toBe(206);
    expect(JSON.parse(response.body)).toMatchObject([
      { id: hash('extract-text'), data: RESUME_LINE },
    ]);
  });

  it('later old steps are found too: saving, contact details, the evaluation trigger', async () => {
    const extracted = { ...downloadMemo, 'extract-text': { data: RESUME_LINE } };

    const save = await call(OLD_FN, 'save-parsed-text', extracted);
    expect(save.status).toBe(206);
    expect(JSON.parse(save.body)).toMatchObject([{ id: hash('save-parsed-text') }]);
    expect(JSON.parse(save.body)[0]).not.toHaveProperty('error');
    expect(mocks.updates).toContainEqual(
      expect.objectContaining({
        parsed_resume_markdown: RESUME_LINE,
        ai_evaluation_status: 'queued',
      })
    );
    // Only on a row with no generation: a row enqueued again since cannot be written by a legacy run.
    expect(mocks.filters).toContainEqual(['is', 'ai_evaluation_generation', null]);
    mocks.filters.length = 0;
    mocks.updates.length = 0;

    // A bulk-imported row (placeholder email): the contact update runs, fenced the same way.
    mocks.email = 'imported-1a2b3c4d@placeholder.local';
    const contact = await call(OLD_FN, 'extract-contact-info', {
      ...extracted,
      'extract-text': { data: `${RESUME_LINE}\njordan.vale@fictional-mail.test` },
      'save-parsed-text': { data: null },
    });
    expect(contact.status).toBe(206);
    expect(JSON.parse(contact.body)[0]).not.toHaveProperty('error');
    expect(mocks.updates).toContainEqual(
      expect.objectContaining({ email: 'jordan.vale@fictional-mail.test' })
    );
    expect(mocks.filters).toContainEqual(['is', 'ai_evaluation_generation', null]);

    const trigger = await call(OLD_FN, 'step', {
      ...extracted,
      'save-parsed-text': { data: null },
      'extract-contact-info': { data: null },
    });
    expect(JSON.parse(trigger.body)).toMatchObject([
      { id: hash('trigger-evaluation'), opts: { type: 'step.sendEvent' } },
    ]);
  });

  it('an old run whose step used up its retries still reaches mark-parse-failed', async () => {
    const response = await call(OLD_FN, 'mark-parse-failed', {
      ...downloadMemo,
      'extract-text': { error: { name: 'Error', message: 'parse failed' } },
    });

    expect(response.status).toBe(206);
    expect(JSON.parse(response.body)).toMatchObject([{ id: hash('mark-parse-failed') }]);
    expect(mocks.legacyStatus).toHaveBeenCalledWith('app-1', 'failed');
  });

  it('a new upload starts only the new function; the old id listens for an event nothing sends', () => {
    expect(config(parseResume)?.id).toBe(`${inngest.id}-${NEW_FN}`);
    expect(config(parseResume)?.triggers).toEqual([{ event: 'ats/resume.upload' }]);
    expect(config(parseResume)?.timeouts).toEqual({ finish: '10m' });
    expect(config(parseResumeLegacy)?.id).toBe(`${inngest.id}-${OLD_FN}`);
    expect(config(parseResumeLegacy)?.triggers).toEqual([{ event: 'ats/resume.upload.legacy' }]);
  });
});

describe('new graph failure handling', () => {
  const claimed = { 'claim-parse-work': { data: { claimed: true, status: 'parsing' } } };

  it('records an unreadable résumé in its own step, fenced to this run', async () => {
    const response = await call(NEW_FN, 'mark-parse-rejected', {
      ...claimed,
      'parse-resume-file': { data: { status: 'failed', reason: 'unreadable' } },
    });

    expect(response.status).toBe(206);
    expect(JSON.parse(response.body)).toMatchObject([{ id: hash('mark-parse-rejected') }]);
    expect(mocks.release).toHaveBeenCalledWith('app-1', G1, RUN_ID);
  });

  it('a failed status write is retried as its own step, without reading the file again', async () => {
    mocks.release.mockRejectedValueOnce(new Error('raw-db-detail'));
    const response = await call(NEW_FN, 'mark-parse-rejected', {
      ...claimed,
      'parse-resume-file': { data: { status: 'failed', reason: 'too_short' } },
    });

    expect(response.status).toBe(206);
    expect(response.headers.get('x-inngest-no-retry')).toBe('false');
    expect(response.body).toContain('resume_status_write_failed');
    expect(response.body).not.toContain('raw-db-detail');
  });

  it('a step that used up its retries ends the run instead of retrying the whole function', async () => {
    const response = await call(NEW_FN, 'step', {
      ...claimed,
      'parse-resume-file': {
        error: { name: 'ResumeParseError', message: 'resume_download_failed' },
      },
      'mark-parse-failed': { data: null },
    });

    // Inngest only treats the run as finished when the StepError it threw comes back unchanged.
    expect(response.status).toBe(400);
    expect(response.headers.get('x-inngest-no-retry')).toBe('true');
  });

  it('a run whose row was enqueued again (newer generation) sends no evaluation event', async () => {
    const response = await call(NEW_FN, 'step', {
      ...claimed,
      'parse-resume-file': { data: { status: 'superseded' } },
    });

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ status: 'ignored' });
  });
});
