import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const create = vi.fn();

vi.mock('openai', () => ({
  default: vi.fn().mockImplementation(() => ({ chat: { completions: { create } } })),
}));

const { AI_MODELS, CompleteJsonError, completeJson } = await import('@hr-portal/ai');

const schema = z.object({ label: z.enum(['a', 'b']) }).strict();
const jsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['label'],
  properties: { label: { type: 'string', enum: ['a', 'b'] } },
};

function reply(content: string | null, extra: Record<string, unknown> = {}) {
  return {
    choices: [{ message: { content, refusal: null }, finish_reason: 'stop', ...extra }],
    usage: { prompt_tokens: 30, completion_tokens: 5 },
  };
}

function call(options: Partial<Parameters<typeof completeJson>[0]> = {}) {
  return completeJson({
    systemPrompt: 'Classify.',
    messages: [{ role: 'user', content: 'text' }],
    schemaName: 'label',
    jsonSchema,
    parse: (raw) => schema.parse(raw),
    ...options,
  });
}

describe('completeJson', () => {
  beforeEach(() => {
    create.mockReset();
  });

  it('sends a strict json_schema on the fast tier with reasoning off, and parses the reply', async () => {
    create.mockResolvedValue(reply('{"label":"a"}'));
    const controller = new AbortController();

    const result = await call({ signal: controller.signal });

    expect(result).toEqual({ value: { label: 'a' }, usage: { inputTokens: 30, outputTokens: 5 } });
    const [params, options] = create.mock.calls[0] as [
      Record<string, unknown>,
      { signal: AbortSignal },
    ];
    expect(params).toMatchObject({
      model: AI_MODELS.fast,
      reasoning_effort: 'none',
      max_completion_tokens: 512,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'label', strict: true, schema: jsonSchema },
      },
      messages: [
        { role: 'system', content: 'Classify.' },
        { role: 'user', content: 'text' },
      ],
    });
    expect(options.signal).toBe(controller.signal);
  });

  it('uses the strong tier policy when asked', async () => {
    create.mockResolvedValue(reply('{"label":"b"}'));
    await call({ model: AI_MODELS.strong });
    const [params] = create.mock.calls[0] as [Record<string, unknown>];
    expect(params.reasoning_effort).toBe('low');
  });

  it.each([
    ['empty', reply(null)],
    [
      'refused',
      { choices: [{ message: { content: null, refusal: 'no' }, finish_reason: 'stop' }] },
    ],
    ['truncated', reply('{"label":', { finish_reason: 'length' })],
    ['invalid_json', reply('{"label":')],
    ['invalid_shape', reply('{"label":"c","extra":"MODEL TEXT"}')],
  ])('rejects a %s reply with a fixed message', async (reason, response) => {
    create.mockResolvedValue(response);
    const error = await call().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CompleteJsonError);
    expect((error as InstanceType<typeof CompleteJsonError>).reason).toBe(reason);
    expect((error as Error).message).not.toContain('MODEL TEXT');
  });

  it('propagates API errors', async () => {
    create.mockRejectedValue(new Error('429'));
    await expect(call()).rejects.toThrow('429');
  });
});
