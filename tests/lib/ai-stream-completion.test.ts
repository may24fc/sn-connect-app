import { beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn();

vi.mock('openai', () => ({
  default: vi.fn().mockImplementation(() => ({ chat: { completions: { create } } })),
}));

const { AI_MODELS, STREAM_INCOMPLETE_ERROR, completeText, streamCompletion } = await import(
  '@hr-portal/ai'
);

async function* chunks() {
  yield { choices: [{ delta: { content: 'Hello' } }] };
  yield { choices: [{ delta: { content: ' team' }, finish_reason: 'stop' }] };
  yield { choices: [], usage: { prompt_tokens: 120, completion_tokens: 4 } };
}

/** A stream cut off after some text: no finish reason, no usage. */
async function* truncatedChunks() {
  yield { choices: [{ delta: { content: 'Hello' } }] };
  yield { choices: [{ delta: { content: ' te' } }] };
}

async function collect(generator: AsyncGenerator<unknown>) {
  const events: Array<unknown> = [];
  for await (const event of generator) events.push(event);
  return events;
}

describe('streamCompletion', () => {
  beforeEach(() => {
    create.mockReset();
  });

  it('sends the system prompt verbatim and streams deltas with usage', async () => {
    create.mockResolvedValue(chunks());
    const controller = new AbortController();

    const events = await collect(
      streamCompletion({
        systemPrompt: 'Custom insights prompt',
        messages: [{ role: 'user', content: 'Who is pending?' }],
        model: 'test-model',
        maxTokens: 50,
        signal: controller.signal,
      })
    );

    expect(events).toEqual([
      { type: 'text_delta', text: 'Hello' },
      { type: 'text_delta', text: ' team' },
      { type: 'done', usage: { inputTokens: 120, outputTokens: 4 }, finishReason: 'stop' },
    ]);

    const [params, options] = create.mock.calls[0] as [
      Record<string, unknown>,
      { signal: AbortSignal },
    ];
    expect(params.messages).toEqual([
      { role: 'system', content: 'Custom insights prompt' },
      { role: 'user', content: 'Who is pending?' },
    ]);
    expect(params).not.toHaveProperty('temperature');
    expect(params.max_completion_tokens).toBe(50);
    expect(options.signal).toBe(controller.signal);
  });

  it('reports a stream that ends without a finish reason as an error, never done', async () => {
    create.mockResolvedValue(truncatedChunks());
    const events = await collect(streamCompletion({ systemPrompt: 'p', messages: [] }));
    expect(events).toEqual([
      { type: 'text_delta', text: 'Hello' },
      { type: 'text_delta', text: ' te' },
      { type: 'error', error: STREAM_INCOMPLETE_ERROR, code: 'stream_incomplete' },
    ]);
  });

  it('carries the provider status and code on a failed request, for safe logging', async () => {
    create.mockRejectedValue(
      Object.assign(new Error('The model does not exist'), { status: 404, code: 'model_not_found' })
    );
    const events = await collect(streamCompletion({ systemPrompt: 'p', messages: [] }));
    expect(events).toEqual([
      {
        type: 'error',
        error: 'The model does not exist',
        status: 404,
        code: 'model_not_found',
      },
    ]);
  });

  it('passes a non-stop finish reason through on done', async () => {
    create.mockResolvedValue(
      (async function* () {
        yield { choices: [{ delta: { content: 'Cut' }, finish_reason: 'length' }] };
      })()
    );
    const events = await collect(streamCompletion({ systemPrompt: 'p', messages: [] }));
    expect(events.at(-1)).toEqual({
      type: 'done',
      usage: { inputTokens: 0, outputTokens: 0 },
      finishReason: 'length',
    });
  });

  it('includes temperature only when set and reports upstream errors', async () => {
    create.mockRejectedValue(new Error('rate limited'));

    const events = await collect(
      streamCompletion({ systemPrompt: 'p', messages: [], model: 'test-model', temperature: 0.2 })
    );

    expect(events).toEqual([{ type: 'error', error: 'rate limited' }]);
    expect(create.mock.calls[0]?.[0]).toMatchObject({ temperature: 0.2 });
    expect(create.mock.calls[0]?.[1]).toBeUndefined();
  });

  it('defaults to the strong model at low reasoning and never sends it a temperature', async () => {
    create.mockResolvedValue(chunks());

    await collect(streamCompletion({ systemPrompt: 'p', messages: [], temperature: 0.2 }));

    const params = create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(params.model).toBe(AI_MODELS.strong);
    expect(params.reasoning_effort).toBe('low');
    expect(params).not.toHaveProperty('temperature');
    expect(params.max_completion_tokens).toBe(4096);
  });

  it('keeps the temperature on the fast model and turns its reasoning off', async () => {
    create.mockResolvedValue({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    });

    await completeText({
      systemPrompt: 'p',
      messages: [],
      model: AI_MODELS.fast,
      temperature: 0.3,
    });

    expect(create.mock.calls[0]?.[0]).toMatchObject({
      model: AI_MODELS.fast,
      reasoning_effort: 'none',
      temperature: 0.3,
    });
  });
});
