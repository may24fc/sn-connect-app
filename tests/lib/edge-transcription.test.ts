// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TranscriptionError,
  failureFields,
  parseTranscriptionBody,
  requestTranscription,
  runTranscriptionPipeline,
} from '../../supabase/functions/transcribe-recording/transcription';

// Stands in for transcript text, a provider body or a parser excerpt: it must never be logged,
// thrown, summarized or stored.
const SECRET = 'SECRET-transcript-excerpt-4f9a';

function fetchReturning(response: Response | Error) {
  return vi.fn(async () => {
    if (response instanceof Error) throw response;
    return response;
  }) as unknown as typeof fetch;
}

function request(fetchImpl: typeof fetch, apiKey: string | null = 'test-key') {
  return requestTranscription({
    apiKey: apiKey ?? undefined,
    audioBytes: new Uint8Array([1, 2, 3]),
    filename: 'standup.mp3',
    model: 'gpt-transcribe',
    timeoutMs: 1000,
    fetchImpl,
  });
}

async function failureOf(promise: Promise<unknown>): Promise<TranscriptionError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(TranscriptionError);
  return error as TranscriptionError;
}

describe('requestTranscription', () => {
  it('returns the transcript from a valid JSON response and sends the model without response_format', async () => {
    const fetchImpl = fetchReturning(
      new Response(JSON.stringify({ text: 'Hello team', usage: {} }), { status: 200 })
    );

    await expect(request(fetchImpl)).resolves.toBe('Hello team');

    const [url, init] = vi.mocked(fetchImpl).mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    const form = init.body as FormData;
    expect(form.get('model')).toBe('gpt-transcribe');
    expect(form.has('response_format')).toBe(false);
  });

  it('accepts an empty transcript string (silence)', async () => {
    await expect(
      request(fetchReturning(new Response(JSON.stringify({ text: '' }), { status: 200 })))
    ).resolves.toBe('');
  });

  it('fails on malformed JSON with a fixed code and no parser message', async () => {
    const error = await failureOf(
      request(fetchReturning(new Response(`{"text": "${SECRET}`, { status: 200 })))
    );
    expect(error.code).toBe('invalid_json');
    expect(error.message).toBe('transcription_invalid_json_200');
    expect(JSON.stringify(failureFields(error))).not.toContain(SECRET);
  });

  it.each([
    ['a missing text field', { transcript: SECRET }],
    ['a non-string text field', { text: { value: SECRET } }],
    ['a null body', null],
    ['an array body', [SECRET]],
  ])('fails on %s', async (_label, body) => {
    const error = await failureOf(
      request(fetchReturning(new Response(JSON.stringify(body), { status: 200 })))
    );
    expect(error.code).toBe('invalid_response');
    expect(error.message).not.toContain(SECRET);
  });

  it('fails on a non-2xx response without reading its body', async () => {
    const response = new Response(`provider said: ${SECRET}`, { status: 429 });
    const text = vi.spyOn(response, 'text');
    const json = vi.spyOn(response, 'json');

    const error = await failureOf(request(fetchReturning(response)));

    expect(error.code).toBe('http_error');
    expect(error.status).toBe(429);
    expect(error.message).toBe('transcription_http_error_429');
    expect(text).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
  });

  it('fails on a transport error without its message', async () => {
    const error = await failureOf(request(fetchReturning(new Error(`socket closed ${SECRET}`))));
    expect(error.code).toBe('request_failed');
    expect(error.message).not.toContain(SECRET);
  });

  it('fails without calling the provider when no API key is configured', async () => {
    const fetchImpl = fetchReturning(new Response('{}'));
    const error = await failureOf(request(fetchImpl, null));
    expect(error.code).toBe('not_configured');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('parseTranscriptionBody', () => {
  it('returns a string text field and rejects everything else', () => {
    expect(parseTranscriptionBody({ text: 'ok' })).toBe('ok');
    expect(() => parseTranscriptionBody({ text: 3 })).toThrow(TranscriptionError);
    expect(() => parseTranscriptionBody('text')).toThrow(TranscriptionError);
    expect(() => parseTranscriptionBody(undefined)).toThrow(TranscriptionError);
  });
});

describe('failureFields', () => {
  it('reports the fixed code and status for transcription failures and only the type for others', () => {
    expect(failureFields(new TranscriptionError('http_error', 503))).toEqual({
      error_type: 'TranscriptionError',
      error_code: 'http_error',
      http_status: 503,
    });
    expect(failureFields(new TranscriptionError('invalid_json', 200))).toMatchObject({
      error_code: 'invalid_json',
      http_status: 200,
    });
    expect(failureFields(new RangeError(`bad ${SECRET}`))).toEqual({ error_type: 'RangeError' });
    expect(failureFields('plain string')).toEqual({ error_type: 'unknown' });
  });
});

describe('runTranscriptionPipeline', () => {
  let logged: Array<string>;

  beforeEach(() => {
    logged = [];
    for (const method of ['log', 'warn', 'error', 'info'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: Array<unknown>) => {
        logged.push(args.map(String).join(' '));
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function pipeline(transcribe: () => Promise<string>) {
    return {
      transcribe,
      summarize: vi.fn(async (transcript: string) => `summary of ${transcript.length}`),
      persist: vi.fn(async () => undefined),
      recordFailure: vi.fn(async () => undefined),
    };
  }

  it('summarizes and persists a valid transcript, and records no failure', async () => {
    const steps = pipeline(async () => 'Hello team');

    await expect(runTranscriptionPipeline(steps, 50_000)).resolves.toEqual({
      transcriptLength: 10,
      hasSummary: true,
    });

    expect(steps.summarize).toHaveBeenCalledWith('Hello team');
    expect(steps.persist).toHaveBeenCalledWith('Hello team', 'summary of 10');
    expect(steps.recordFailure).not.toHaveBeenCalled();
  });

  it('truncates an over-long transcript before summarizing and persisting it', async () => {
    const steps = pipeline(async () => 'x'.repeat(30));

    await runTranscriptionPipeline(steps, 10);

    expect(steps.summarize).toHaveBeenCalledWith('x'.repeat(10));
    expect(steps.persist).toHaveBeenCalledWith('x'.repeat(10), 'summary of 10');
  });

  it.each([
    [
      'malformed JSON',
      new Response(`{"text": "${SECRET}`, { status: 200 }),
      'transcription_invalid_json_200',
    ],
    [
      'a missing text field',
      new Response(JSON.stringify({ other: SECRET }), { status: 200 }),
      'transcription_invalid_response',
    ],
    [
      'a non-2xx response with a body',
      new Response(`provider body ${SECRET}`, { status: 500 }),
      'transcription_http_error_500',
    ],
  ])(
    'on %s: records the failure, rethrows, and neither summarizes nor persists',
    async (_label, response, message) => {
      const steps = pipeline(() => request(fetchReturning(response)));

      await expect(runTranscriptionPipeline(steps, 50_000)).rejects.toThrow(message);

      expect(steps.summarize).not.toHaveBeenCalled();
      expect(steps.persist).not.toHaveBeenCalled();
      expect(steps.recordFailure).toHaveBeenCalledTimes(1);
      const recorded = vi.mocked(steps.recordFailure).mock.calls[0]?.[0];
      expect(recorded).toBeInstanceOf(TranscriptionError);
      expect(JSON.stringify(failureFields(recorded))).not.toContain(SECRET);
      expect(logged.join('\n')).not.toContain(SECRET);
    }
  );

  it('records the failure when persisting fails, and still rethrows', async () => {
    const steps = pipeline(async () => 'Hello');
    steps.persist.mockRejectedValueOnce(new Error('update failed'));

    await expect(runTranscriptionPipeline(steps, 50_000)).rejects.toThrow('update failed');
    expect(steps.recordFailure).toHaveBeenCalledTimes(1);
  });
});
