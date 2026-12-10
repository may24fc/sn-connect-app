import { beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn();

vi.mock('openai', () => ({
  default: vi.fn().mockImplementation(() => ({ chat: { completions: { create } } })),
}));

const {
  extractContactFromImage,
  extractProjectIntake,
  extractReceiptFromImage,
  extractReceiptFromText,
} = await import('@hr-portal/ai');

// Malformed model output that starts with personal and financial data. JSON.parse quotes the start of
// its input in the error message, so an error that embeds that message would carry this into logs.
const MALFORMED_OUTPUT = 'Jane Doe jane.doe@example.com total 1,234.56 AUD';
const LEAKED_FRAGMENTS = ['Jane', 'jane.doe', '1,234'];
// The OpenAI client is mocked, so this key is never sent anywhere.
const FAKE_API_KEY = 'test-key'; // credential-check-allow: fake key for the mocked OpenAI client

function expectNoModelOutput(error: unknown, expected: string) {
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  // The whole message is fixed, so nothing can be appended to it.
  expect(message).toBe(expected);
  for (const fragment of LEAKED_FRAGMENTS) expect(message).not.toContain(fragment);
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to reject');
}

describe('AI extraction parse errors never carry model output', () => {
  beforeEach(() => {
    create.mockReset();
    create.mockResolvedValue({ choices: [{ message: { content: MALFORMED_OUTPUT } }] });
  });

  it('contact extraction', async () => {
    const error = await caught(
      extractContactFromImage('aGVsbG8=', 'image/png', { apiKey: FAKE_API_KEY })
    );
    expectNoModelOutput(error, 'Failed to parse contact extraction JSON (SyntaxError)');
  });

  it('project intake extraction', async () => {
    const error = await caught(
      extractProjectIntake('Build a sample dashboard', { apiKey: FAKE_API_KEY })
    );
    expectNoModelOutput(error, 'Failed to parse intake JSON (SyntaxError)');
  });

  it('receipt extraction from text', async () => {
    const error = await caught(
      extractReceiptFromText('Sample Cafe receipt', { apiKey: FAKE_API_KEY })
    );
    expectNoModelOutput(error, 'Failed to parse receipt extraction JSON (SyntaxError)');
  });

  it('receipt extraction from an image', async () => {
    const error = await caught(
      extractReceiptFromImage('aGVsbG8=', 'image/png', { apiKey: FAKE_API_KEY })
    );
    expectNoModelOutput(error, 'Failed to parse receipt extraction JSON (SyntaxError)');
  });
});
