import { insertAuditRow, logActivity } from '@/lib/audit';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function createClient(result: { error: { code?: string; message: string } | null }) {
  const insert = vi.fn().mockResolvedValue(result);
  const from = vi.fn().mockReturnValue({ insert });
  return { client: { from } as unknown as SupabaseClient, from, insert };
}

describe('logActivity', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('writes performed_by null for a system actor (userId null)', async () => {
    const { client, from, insert } = createClient({ error: null });

    logActivity(client, {
      userId: null,
      action: 'WISE_WEBHOOK_COMPLETED',
      tableName: 'wise_payments',
      recordId: '11111111-1111-4111-8111-111111111111',
      metadata: { actor: 'wise_webhook' },
    });
    await Promise.resolve();

    expect(from).toHaveBeenCalledWith('audit_logs');
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        performed_by: null,
        operation: 'UPDATE',
        table_name: 'wise_payments',
        action: 'WISE_WEBHOOK_COMPLETED',
        metadata: { actor: 'wise_webhook' },
      })
    );
  });

  it('keeps writing the user id for a real actor', async () => {
    const { client, insert } = createClient({ error: null });
    logActivity(client, {
      userId: 'user-1',
      action: 'CREATE_THING',
      tableName: 't',
      recordId: 'r',
    });
    await Promise.resolve();
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ performed_by: 'user-1', operation: 'INSERT' })
    );
  });

  it('catches a rejected insert and logs it as unexpected without the message', async () => {
    const insert = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('connection reset leaky-value'), { code: '08006' })
      );
    const client = { from: vi.fn().mockReturnValue({ insert }) } as unknown as SupabaseClient;

    expect(() =>
      logActivity(client, { userId: null, action: 'ACT', tableName: 'tbl', recordId: 'r' })
    ).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const logged = JSON.stringify(consoleError.mock.calls);
    expect(consoleError).toHaveBeenCalled();
    expect(logged).toContain('unexpected');
    expect(logged).not.toContain('leaky-value');
  });

  it('logs { action, tableName, code } on { error } and never the error message', async () => {
    const message = 'invalid input syntax for type uuid: "secret-value"';
    const { client } = createClient({ error: { code: '22P02', message } });

    logActivity(client, {
      userId: null,
      action: 'SOME_ACTION',
      tableName: 'some_table',
      recordId: 'r',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(consoleError.mock.calls)).toContain('22P02');
    expect(JSON.stringify(consoleError.mock.calls)).toContain('SOME_ACTION');
    expect(JSON.stringify(consoleError.mock.calls)).toContain('some_table');
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(message);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret-value');
  });
});

describe('insertAuditRow', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;
  const row = { table_name: 'tbl', record_id: 'r', operation: 'UPDATE', action: 'ACT' };

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('resolves true on success without logging', async () => {
    const { client } = createClient({ error: null });
    await expect(insertAuditRow(client, row)).resolves.toBe(true);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('resolves false and logs the code for a returned error', async () => {
    const { client } = createClient({ error: { code: '23502', message: 'leaky-value' } });
    await expect(insertAuditRow(client, row)).resolves.toBe(false);
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).toContain('23502');
    expect(logged).not.toContain('leaky-value');
  });

  it('resolves false and logs unexpected for a rejected write', async () => {
    const insert = vi.fn().mockRejectedValue(new Error('leaky-value'));
    const client = { from: vi.fn().mockReturnValue({ insert }) } as unknown as SupabaseClient;
    await expect(insertAuditRow(client, row)).resolves.toBe(false);
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).toContain('unexpected');
    expect(logged).not.toContain('leaky-value');
  });
});
