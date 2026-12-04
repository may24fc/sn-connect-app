import { internalErrorResponse, rpcErrorResponse } from '@/lib/api/responses';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('internalErrorResponse', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns a generic 500 and logs only the error code and message', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const dbError = {
      code: '23505',
      message: 'duplicate key value violates unique constraint "users_email_key"',
      details: 'Key (email)=(person@example.com) already exists.',
    };

    const response = internalErrorResponse('POST /api/example', dbError, 'Failed to save example');

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Failed to save example' });
    expect(log).toHaveBeenCalledWith('[api] POST /api/example', {
      code: '23505',
      message: dbError.message,
    });
  });
});

describe('rpcErrorResponse', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns the message of a business rule raised by the function as 409', async () => {
    const response = rpcErrorResponse('POST /api/example', {
      code: 'P0001',
      message: 'Select between 1 and 1000 invoices',
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'Select between 1 and 1000 invoices' });
  });

  it('hides any other database error behind a generic 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = rpcErrorResponse(
      'POST /api/example',
      { code: '42501', message: 'permission denied for table finance_expense_ledger' },
      'Failed to save'
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Failed to save' });
  });
});
