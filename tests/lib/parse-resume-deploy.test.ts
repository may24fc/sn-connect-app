// @vitest-environment node
import { createHash } from 'node:crypto';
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
  requeue: vi.fn(),
  updateStatus: vi.fn(),
  claim: vi.fn(),
}));

vi.mock('@/lib/ats/evaluation', () => ({
  claimApplicationEvaluationStatus: mocks.claim,
  getApplicationEvaluationStatus: vi.fn(),
  requeueParsingApplication: mocks.requeue,
  updateApplicationEvaluationStatus: mocks.updateStatus,
}));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: vi.fn() }));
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
import { handOffEventId, parseResumeLegacyDrain } from '@/lib/inngest/functions/parse-resume-drain';
import { serve } from 'inngest/edge';

const send = vi.spyOn(inngest, 'send');
const handler = serve({ client: inngest, functions: [parseResume, parseResumeLegacyDrain] });

const OLD_FN = 'ats-parse-resume';
const NEW_FN = 'ats-parse-resume-v2';
const RUN_ID = '01JRUNFICTIONAL0000000000';
const TEXT_MARKER = 'RESUME_TEXT_MARKER Jordan Vale barista shift lead';
const event = {
  name: 'ats/resume.upload',
  data: { applicationId: 'app-1', filePath: 'resumes/1_cv.docx' },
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

/** What the old graph had stored by the time it reached each step. */
const OLD_CLAIM = { 'claim-parse-work': { data: { claimed: true, status: 'parsing' } } };
const OLD_DOWNLOAD = {
  ...OLD_CLAIM,
  'download-file': {
    data: { buffer: Buffer.from('fake').toString('base64'), ext: 'docx', contentType: null },
  },
};
const OLD_EXTRACT = { ...OLD_DOWNLOAD, 'extract-text': { data: TEXT_MARKER } };

beforeEach(() => {
  vi.clearAllMocks();
  send.mockResolvedValue({ ids: ['evt-handoff'] });
  mocks.requeue.mockResolvedValue(true);
  mocks.updateStatus.mockResolvedValue(undefined);
});

afterAll(() => {
  if (env.previous === undefined) Reflect.deleteProperty(process.env, 'INNGEST_DEV');
  else process.env.INNGEST_DEV = env.previous;
});

function expectHandOff() {
  expect(send).toHaveBeenCalledWith({
    id: handOffEventId(RUN_ID),
    name: 'ats/resume.upload',
    data: event.data,
  });
}

describe('old-graph runs in flight at deploy', () => {
  for (const [stepId, memo] of [
    ['download-file', OLD_CLAIM],
    ['extract-text', OLD_DOWNLOAD],
    ['save-parsed-text', OLD_EXTRACT],
    ['extract-contact-info', { ...OLD_EXTRACT, 'save-parsed-text': { data: null } }],
  ] as const) {
    it(`a retry of old step "${stepId}" is found and hands the résumé to the new function`, async () => {
      const response = await call(OLD_FN, stepId, memo);

      expect(response.status).toBe(206);
      const [op] = JSON.parse(response.body) as Array<{ id: string; data: unknown }>;
      expect(op).toMatchObject({ id: hash(stepId), data: { handedOff: true } });
      // The claim is released so the new function can take the row, then the upload is passed on.
      expect(mocks.requeue).toHaveBeenCalledWith('app-1', expect.any(Date));
      expect(mocks.requeue.mock.invocationCallOrder[0]).toBeLessThan(
        send.mock.invocationCallOrder[0] ?? 0
      );
      expectHandOff();
      // The step output stored by Inngest carries no file bytes or text.
      expect(response.body).not.toContain('RESUME_TEXT_MARKER');
    });
  }

  it('a retried hand-off sends the same event id, so Inngest runs the new function once', async () => {
    await call(OLD_FN, 'extract-text', OLD_DOWNLOAD);
    await call(OLD_FN, 'extract-text', OLD_DOWNLOAD);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[0]).toEqual(send.mock.calls[1]?.[0]);
  });

  it('a run that had not started hands off without touching the row', async () => {
    // Discovery plans the claim step; the executor then asks for it by id.
    const planned = await call(OLD_FN, 'step', {});
    expect(JSON.parse(planned.body)).toMatchObject([{ id: hash('claim-parse-work') }]);
    expect(send).not.toHaveBeenCalled();
    const response = await call(OLD_FN, 'claim-parse-work', {});

    expect(response.status).toBe(206);
    expect(JSON.parse(response.body)).toMatchObject([
      { id: hash('claim-parse-work'), data: { handedOff: true } },
    ]);
    expect(mocks.requeue).not.toHaveBeenCalled();
    expectHandOff();
  });

  it('an old run whose text was too short records the failure under the old step id', async () => {
    const response = await call(OLD_FN, 'mark-parse-too-short', {
      ...OLD_DOWNLOAD,
      'extract-text': { data: 'short' },
    });

    expect(response.status).toBe(206);
    expect(mocks.updateStatus).toHaveBeenCalledWith('app-1', 'failed');
    expect(send).not.toHaveBeenCalled();
  });

  it('an old run whose step used up its retries reaches mark-parse-failed', async () => {
    const response = await call(OLD_FN, 'mark-parse-failed', {
      ...OLD_DOWNLOAD,
      'extract-text': { error: { name: 'Error', message: 'resume_parse_failed' } },
    });

    expect(response.status).toBe(206);
    expect(JSON.parse(response.body)).toMatchObject([{ id: hash('mark-parse-failed') }]);
    expect(mocks.updateStatus).toHaveBeenCalledWith('app-1', 'failed');
  });

  it('an old run that had saved everything only sends the evaluation trigger', async () => {
    const response = await call(OLD_FN, 'step', {
      ...OLD_EXTRACT,
      'save-parsed-text': { data: null },
      'extract-contact-info': { data: null },
    });

    expect(response.status).toBe(206);
    expect(JSON.parse(response.body)).toMatchObject([
      { id: hash('trigger-evaluation'), opts: { type: 'step.sendEvent' } },
    ]);
  });

  it('the old id no longer listens for uploads, so a new upload starts only the new function', async () => {
    const response = await handler(request('http://localhost/api/inngest', 'GET'));
    expect(response.status).toBe(200);
    const config = parseResumeLegacyDrain.getConfig({
      baseUrl: new URL('http://localhost/api/inngest'),
      appPrefix: inngest.id,
    });
    expect(config[0]?.triggers).toEqual([{ event: 'ats/resume.upload.legacy-drain' }]);
    const v2 = parseResume.getConfig({
      baseUrl: new URL('http://localhost/api/inngest'),
      appPrefix: inngest.id,
    });
    expect(v2[0]?.triggers).toEqual([{ event: 'ats/resume.upload' }]);
    expect(v2[0]?.id).toBe(`${inngest.id}-${NEW_FN}`);
    expect(v2[0]?.timeouts).toEqual({ finish: '10m' });
  });
});

describe('new graph failure handling', () => {
  it('records an unreadable résumé in its own step', async () => {
    const response = await call(NEW_FN, 'mark-parse-rejected', {
      'claim-parse-work': { data: { claimed: true, status: 'parsing' } },
      'parse-resume-file': { data: { status: 'failed', reason: 'unreadable' } },
    });

    expect(response.status).toBe(206);
    expect(JSON.parse(response.body)).toMatchObject([{ id: hash('mark-parse-rejected') }]);
    expect(mocks.updateStatus).toHaveBeenCalledWith('app-1', 'failed');
  });

  it('a failed status write is retried as its own step, without reading the file again', async () => {
    mocks.updateStatus.mockRejectedValueOnce(new Error('raw-db-detail'));
    const response = await call(NEW_FN, 'mark-parse-rejected', {
      'claim-parse-work': { data: { claimed: true, status: 'parsing' } },
      'parse-resume-file': { data: { status: 'failed', reason: 'too_short' } },
    });

    expect(response.status).toBe(206);
    expect(response.headers.get('x-inngest-no-retry')).toBe('false');
    expect(response.body).toContain('resume_status_write_failed');
    expect(response.body).not.toContain('raw-db-detail');
  });

  it('a step that used up its retries ends the run instead of retrying the whole function', async () => {
    const response = await call(NEW_FN, 'step', {
      'claim-parse-work': { data: { claimed: true, status: 'parsing' } },
      'parse-resume-file': {
        error: { name: 'ResumeParseError', message: 'resume_download_failed' },
      },
      'mark-parse-failed': { data: null },
    });

    // Inngest only treats the run as finished when the StepError it threw comes back unchanged.
    expect(response.status).toBe(400);
    expect(response.headers.get('x-inngest-no-retry')).toBe('true');
  });
});
