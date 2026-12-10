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

function expectNoModelOutput(error: unknown, label: RegExp) {
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toMatch(label);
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
      extractContactFromImage('aGVsbG8=', 'image/png', { apiKey: 'test-key' })
    );
    expectNoModelOutput(error, /^Failed to parse contact extraction JSON/);
  });

  it('project intake extraction', async () => {
    const error = await caught(
      extractProjectIntake('Build a sample dashboard', { apiKey: 'test-key' })
    );
    expectNoModelOutput(error, /^Failed to parse intake JSON/);
  });

  it('receipt extraction from text', async () => {
    const error = await caught(
      extractReceiptFromText('Sample Cafe receipt', { apiKey: 'test-key' })
    );
    expectNoModelOutput(error, /^Failed to parse receipt extraction JSON/);
  });

  it('receipt extraction from an image', async () => {
    const error = await caught(
      extractReceiptFromImage('aGVsbG8=', 'image/png', { apiKey: 'test-key' })
    );
    expectNoModelOutput(error, /^Failed to parse receipt extraction JSON/);
  });

  it('keeps the parser error type for debugging', async () => {
    const error = await caught(
      extractContactFromImage('aGVsbG8=', 'image/png', { apiKey: 'test-key' })
    );
    expect((error as Error).message).toContain('SyntaxError');
  });
});
