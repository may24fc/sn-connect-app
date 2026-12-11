// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSummary } from '../../supabase/functions/transcribe-recording/providers';
import {
  SummaryError,
  parseSummaryBody,
  requestSummary,
} from '../../supabase/functions/transcribe-recording/summary';
import {
  TranscriptionError,
  type TranscriptionPipeline,
  failureFields,
  parseTranscriptionBody,
  requestTranscription,
  runTranscriptionPipeline,
} from '../../supabase/functions/transcribe-recording/transcription';

// Stands in for transcript text, a provider body or a parser excerpt: it must never be logged,
// thrown, summarized or stored.
// Any non-empty value works: the mocked fetch never contacts a provider.
const PLACEHOLDER = 'placeholder';
const CANARY = 'canary-transcript-excerpt-4f9a';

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
      request(fetchReturning(new Response(`{"text": "${CANARY}`, { status: 200 })))
    );
    expect(error.code).toBe('invalid_json');
    expect(error.message).toBe('transcription_invalid_json_200');
    expect(JSON.stringify(failureFields(error))).not.toContain(CANARY);
  });

  it.each([
    ['a missing text field', { transcript: CANARY }],
    ['a non-string text field', { text: { value: CANARY } }],
    ['a null body', null],
    ['an array body', [CANARY]],
  ])('fails on %s', async (_label, body) => {
    const error = await failureOf(
      request(fetchReturning(new Response(JSON.stringify(body), { status: 200 })))
    );
    expect(error.code).toBe('invalid_response');
    expect(error.message).not.toContain(CANARY);
  });

  it('fails on a non-2xx response without reading its body', async () => {
    const response = new Response(`provider said: ${CANARY}`, { status: 429 });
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
    const error = await failureOf(request(fetchReturning(new Error(`socket closed ${CANARY}`))));
    expect(error.code).toBe('request_failed');
    expect(error.message).not.toContain(CANARY);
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

function failureOfSync(run: () => unknown): SummaryError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SummaryError);
    return error as SummaryError;
  }
  throw new Error('expected a SummaryError');
}

describe('requestSummary', () => {
  function summaryRequest(fetchImpl: typeof fetch) {
    return requestSummary({
      apiKey: PLACEHOLDER,
      transcript: 'We shipped the example feature.',
      model: 'claude-haiku-5-5',
      timeoutMs: 1000,
      fetchImpl,
    });
  }

  it('returns the summary text and sends a Messages API request with max_tokens', async () => {
    const fetchImpl = fetchReturning(
      new Response(
        JSON.stringify({
          content: [{ type: 'text', text: '- Shipped it' }],
          stop_reason: 'end_turn',
        }),
        { status: 200 }
      )
    );

    await expect(summaryRequest(fetchImpl)).resolves.toBe('- Shipped it');

    const [url, init] = vi.mocked(fetchImpl).mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body.max_tokens).toBeGreaterThanOrEqual(2048);
    expect(body.output_config).toEqual({ effort: 'low' });
    expect(init.headers).toMatchObject({ 'anthropic-version': '2023-06-01' });
    expect(body).not.toHaveProperty('max_tokens_to_sample');
    // Haiku 5.5 returns 400 for non-default sampling params and for an assistant prefill.
    for (const param of ['temperature', 'top_p', 'top_k']) {
      expect(body, param).not.toHaveProperty(param);
    }
    const roles = (body.messages as Array<{ role: string }>).map((message) => message.role);
    expect(roles).toEqual(['user']);
    expect(JSON.stringify(body.messages)).toContain('We shipped the example feature.');
  });

  it('fails on a non-2xx response without reading its body, and carries only the status', async () => {
    const response = new Response(`echo: ${CANARY}`, { status: 529 });
    const text = vi.spyOn(response, 'text');
    const json = vi.spyOn(response, 'json');

    const error = await summaryRequest(fetchReturning(response)).then(
      () => null,
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(SummaryError);
    expect((error as SummaryError).message).toBe('summary_http_error_529');
    expect(text).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
  });

  it('fails on malformed JSON, a transport error and a missing key with fixed codes', async () => {
    const codeOf = async (promise: Promise<unknown>) =>
      (
        (await promise.then(
          () => null,
          (caught: unknown) => caught
        )) as SummaryError
      ).message;

    await expect(
      codeOf(summaryRequest(fetchReturning(new Response(`{"content": "${CANARY}`))))
    ).resolves.toBe('summary_invalid_json_200');
    await expect(
      codeOf(summaryRequest(fetchReturning(new Error(`reset ${CANARY}`))))
    ).resolves.toBe('summary_request_failed');
    await expect(
      codeOf(requestSummary({ apiKey: undefined, transcript: 't', model: 'm', timeoutMs: 1000 }))
    ).resolves.toBe('summary_not_configured');
  });

  it('returns the text block when the response starts with an empty thinking block', () => {
    expect(
      parseSummaryBody({
        content: [
          { type: 'thinking', thinking: '', signature: 'sig' },
          { type: 'text', text: '- Shipped it' },
        ],
        stop_reason: 'end_turn',
      })
    ).toBe('- Shipped it');
  });

  it('joins several text blocks and ignores thinking text', () => {
    expect(
      parseSummaryBody({
        content: [
          { type: 'thinking', thinking: 'ignored reasoning', text: 'not the answer' },
          { type: 'text', text: '- One\n' },
          { type: 'redacted_thinking', data: 'x' },
          { type: 'text', text: '- Two' },
        ],
        stop_reason: 'end_turn',
      })
    ).toBe('- One\n- Two');
  });

  it('reports a refusal as the refused code, without echoing the body', () => {
    const body = { content: [{ type: 'text', text: CANARY }], stop_reason: 'refusal' };
    expect(() => parseSummaryBody(body)).toThrow(SummaryError);
    try {
      parseSummaryBody(body);
    } catch (error) {
      expect((error as SummaryError).code).toBe('refused');
      expect((error as SummaryError).message).toBe('summary_refused');
    }
  });

  it('reports every max_tokens as truncated and discards partial text', () => {
    const thinkingOnly = {
      content: [{ type: 'thinking', thinking: CANARY, signature: 'sig' }],
      stop_reason: 'max_tokens',
    };
    expect(() => parseSummaryBody(thinkingOnly)).toThrow('summary_truncated');

    const withPartialText = {
      content: [{ type: 'text', text: `- Partial ${CANARY}` }],
      stop_reason: 'max_tokens',
    };
    const error = failureOfSync(() => parseSummaryBody(withPartialText));
    expect(error.code).toBe('truncated');
    expect(error.message).toBe('summary_truncated');
  });

  it('accepts text only on end_turn', () => {
    expect(
      parseSummaryBody({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' })
    ).toBe('ok');
  });

  it.each([
    ['pause_turn', { content: [{ type: 'text', text: CANARY }], stop_reason: 'pause_turn' }],
    ['tool_use', { content: [{ type: 'text', text: CANARY }], stop_reason: 'tool_use' }],
    ['stop_sequence', { content: [{ type: 'text', text: CANARY }], stop_reason: 'stop_sequence' }],
    ['a missing stop reason', { content: [{ type: 'text', text: CANARY }] }],
    ['an empty object', {}],
    ['a null stop reason', { content: [{ type: 'text', text: CANARY }], stop_reason: null }],
  ])('reports %s as unexpected_stop even when text is present', (_label, body) => {
    const error = failureOfSync(() => parseSummaryBody(body));
    expect(error.code).toBe('unexpected_stop');
    expect(error.message).toBe('summary_unexpected_stop');
  });

  it('rejects an end_turn body without non-empty text', () => {
    for (const body of [
      null,
      'text',
      { content: [], stop_reason: 'end_turn' },
      { content: [{ type: 'text', text: '  ' }], stop_reason: 'end_turn' },
      { content: [{ type: 'thinking', thinking: 'x' }], stop_reason: 'end_turn' },
      { content: 'x', stop_reason: 'end_turn' },
    ]) {
      const error = failureOfSync(() => parseSummaryBody(body));
      expect(error.code).toBe('invalid_response');
    }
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
    expect(failureFields(new RangeError(`bad ${CANARY}`))).toEqual({ error_type: 'RangeError' });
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
      persist: vi.fn(async (_result: Parameters<TranscriptionPipeline['persist']>[0]) => undefined),
      recordFailure: vi.fn(async (_error: unknown) => undefined),
    };
  }

  it('summarizes and persists a valid transcript, and records no failure', async () => {
    const steps = pipeline(async () => 'Hello team');

    await expect(runTranscriptionPipeline(steps, 50_000)).resolves.toEqual({
      transcriptLength: 10,
      hasSummary: true,
    });

    expect(steps.summarize).toHaveBeenCalledWith('Hello team');
    expect(steps.persist).toHaveBeenCalledWith({
      transcript: 'Hello team',
      summary: 'summary of 10',
      summaryFailure: null,
    });
    expect(steps.recordFailure).not.toHaveBeenCalled();
  });

  it('truncates an over-long transcript before summarizing and persisting it', async () => {
    const steps = pipeline(async () => 'x'.repeat(30));

    await runTranscriptionPipeline(steps, 10);

    expect(steps.summarize).toHaveBeenCalledWith('x'.repeat(10));
    expect(steps.persist).toHaveBeenCalledWith({
      transcript: 'x'.repeat(10),
      summary: 'summary of 10',
      summaryFailure: null,
    });
  });

  it.each([
    [
      'malformed JSON',
      new Response(`{"text": "${CANARY}`, { status: 200 }),
      'transcription_invalid_json_200',
    ],
    [
      'a missing text field',
      new Response(JSON.stringify({ other: CANARY }), { status: 200 }),
      'transcription_invalid_response',
    ],
    [
      'a non-2xx response with a body',
      new Response(`provider body ${CANARY}`, { status: 500 }),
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
      expect(JSON.stringify(failureFields(recorded))).not.toContain(CANARY);
      expect(logged.join('\n')).not.toContain(CANARY);
    }
  );

  describe('when only the summary fails', () => {
    const TRANSCRIPT = 'We shipped the example feature.';

    function summaryPipeline(response: Response | Error, apiKey: string | null = 'test-key') {
      return {
        transcribe: async () => TRANSCRIPT,
        // The production wiring (model, token budget, timeout) with only fetch and env injected.
        summarize: (transcript: string) =>
          generateSummary(transcript, {
            env: () => apiKey ?? undefined,
            fetchImpl: fetchReturning(response),
          }),
        persist: vi.fn(
          async (_result: Parameters<TranscriptionPipeline['persist']>[0]) => undefined
        ),
        recordFailure: vi.fn(async (_error: unknown) => undefined),
      };
    }

    it.each([
      [
        'a non-2xx response with a body',
        new Response(`{"error":{"message":"bad prompt ${CANARY}"}}`, { status: 400 }),
        { error_type: 'SummaryError', error_code: 'http_error', http_status: 400 },
        'SummaryError http_error HTTP 400',
      ],
      [
        'malformed JSON',
        new Response(`{"content": [{"text": "${CANARY}`, { status: 200 }),
        { error_type: 'SummaryError', error_code: 'invalid_json', http_status: 200 },
        'SummaryError invalid_json HTTP 200',
      ],
      [
        'a body with no summary text',
        new Response(
          JSON.stringify({ content: [{ type: 'text', text: '  ' }], stop_reason: 'end_turn' }),
          { status: 200 }
        ),
        { error_type: 'SummaryError', error_code: 'invalid_response' },
        'SummaryError invalid_response',
      ],
      [
        'a tool_use stop',
        new Response(
          JSON.stringify({
            content: [{ type: 'tool_use', note: CANARY }],
            stop_reason: 'tool_use',
          }),
          { status: 200 }
        ),
        { error_type: 'SummaryError', error_code: 'unexpected_stop' },
        'SummaryError unexpected_stop',
      ],
      [
        'a pause_turn stop with text',
        new Response(
          JSON.stringify({ content: [{ type: 'text', text: CANARY }], stop_reason: 'pause_turn' }),
          { status: 200 }
        ),
        { error_type: 'SummaryError', error_code: 'unexpected_stop' },
        'SummaryError unexpected_stop',
      ],
      [
        'a body with text but no stop reason',
        new Response(JSON.stringify({ content: [{ type: 'text', text: CANARY }] }), {
          status: 200,
        }),
        { error_type: 'SummaryError', error_code: 'unexpected_stop' },
        'SummaryError unexpected_stop',
      ],
      [
        'max_tokens reached after partial text',
        new Response(
          JSON.stringify({ content: [{ type: 'text', text: CANARY }], stop_reason: 'max_tokens' }),
          { status: 200 }
        ),
        { error_type: 'SummaryError', error_code: 'truncated' },
        'SummaryError truncated',
      ],
      [
        'a refusal',
        new Response(
          JSON.stringify({ content: [{ type: 'text', text: CANARY }], stop_reason: 'refusal' }),
          { status: 200 }
        ),
        { error_type: 'SummaryError', error_code: 'refused' },
        'SummaryError refused',
      ],
      [
        'max_tokens reached with only a thinking block',
        new Response(
          JSON.stringify({
            content: [{ type: 'thinking', thinking: CANARY, signature: 's' }],
            stop_reason: 'max_tokens',
          }),
          { status: 200 }
        ),
        { error_type: 'SummaryError', error_code: 'truncated' },
        'SummaryError truncated',
      ],
      [
        'a transport error',
        new Error(`connection reset ${CANARY}`),
        { error_type: 'SummaryError', error_code: 'request_failed' },
        'SummaryError request_failed',
      ],
    ])(
      'on %s: keeps the transcript, stores no summary and leaks nothing',
      async (_label, response, fields, logLine) => {
        const steps = summaryPipeline(response);

        await expect(runTranscriptionPipeline(steps, 50_000)).resolves.toEqual({
          transcriptLength: TRANSCRIPT.length,
          hasSummary: false,
        });

        expect(steps.recordFailure).not.toHaveBeenCalled();
        expect(steps.persist).toHaveBeenCalledTimes(1);
        const stored = vi.mocked(steps.persist).mock.calls[0]?.[0];
        expect(stored).toEqual({ transcript: TRANSCRIPT, summary: null, summaryFailure: fields });
        expect(JSON.stringify(stored)).not.toContain(CANARY);
        expect(logged.join('\n')).toContain(`Summary generation failed: ${logLine}`);
        expect(logged.join('\n')).not.toContain(CANARY);
      }
    );

    it('stores a successful summary and logs no failure', async () => {
      const steps = summaryPipeline(
        new Response(
          JSON.stringify({
            content: [{ type: 'text', text: '- Shipped the feature' }],
            stop_reason: 'end_turn',
          }),
          { status: 200 }
        )
      );

      await expect(runTranscriptionPipeline(steps, 50_000)).resolves.toMatchObject({
        hasSummary: true,
      });

      expect(steps.persist).toHaveBeenCalledWith({
        transcript: TRANSCRIPT,
        summary: '- Shipped the feature',
        summaryFailure: null,
      });
      expect(logged.join('\n')).not.toContain('Summary generation failed');
    });

    it('stores no summary when the API key is not configured', async () => {
      const steps = summaryPipeline(new Response('{}'), null);

      await runTranscriptionPipeline(steps, 50_000);

      expect(steps.persist).toHaveBeenCalledWith({
        transcript: TRANSCRIPT,
        summary: null,
        summaryFailure: { error_type: 'SummaryError', error_code: 'not_configured' },
      });
    });
  });

  it('records the failure when persisting fails, and still rethrows', async () => {
    const steps = pipeline(async () => 'Hello');
    steps.persist.mockRejectedValueOnce(new Error('update failed'));

    await expect(runTranscriptionPipeline(steps, 50_000)).rejects.toThrow('update failed');
    expect(steps.recordFailure).toHaveBeenCalledTimes(1);
  });
});
