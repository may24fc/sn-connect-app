import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeAuditLog } from '../../supabase/functions/_shared/audit';

const RUN_ID = '22222222-2222-4222-8222-222222222222';

function createClient(result: { error: { code?: string; message: string } | null } | Error) {
  const insert =
    result instanceof Error ? vi.fn().mockRejectedValue(result) : vi.fn().mockResolvedValue(result);
  const from = vi.fn().mockReturnValue({ insert });
  return { client: { from } as unknown as SupabaseClient, from, insert };
}

describe('edge writeAuditLog', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('writes action, operation and metadata with a per-run uuid record_id', async () => {
    const { client, from, insert } = createClient({ error: null });

    await writeAuditLog(client, {
      tableName: 'notifications',
      recordId: RUN_ID,
      action: 'cleanup_old_notifications',
      metadata: { run_key: 'cleanup-old-notifications', deleted: 3 },
    });

    expect(from).toHaveBeenCalledWith('audit_logs');
    const payload = insert.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      table_name: 'notifications',
      record_id: RUN_ID,
      action: 'cleanup_old_notifications',
      operation: 'cleanup_old_notifications',
      metadata: { run_key: 'cleanup-old-notifications', deleted: 3 },
      new_values: { run_key: 'cleanup-old-notifications', deleted: 3 },
      performed_by: null,
    });
    expect(payload.record_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
  });

  it('defaults metadata to {} when omitted', async () => {
    const { client, insert } = createClient({ error: null });
    await writeAuditLog(client, { tableName: 't', recordId: RUN_ID, action: 'a' });
    expect(insert.mock.calls[0]?.[0]).toMatchObject({ metadata: {}, new_values: {} });
  });

  it('logs { action, tableName, code } on { error } and never the message', async () => {
    const message = 'invalid input syntax for type uuid: "leaky-value"';
    const { client } = createClient({ error: { code: '22P02', message } });

    await expect(
      writeAuditLog(client, { tableName: 'tbl', recordId: RUN_ID, action: 'act' })
    ).resolves.toBeUndefined();

    expect(consoleError).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).toContain('22P02');
    expect(logged).toContain('act');
    expect(logged).toContain('tbl');
    expect(logged).not.toContain('leaky-value');
  });

  it('does not throw or log a thrown error message', async () => {
    const { client } = createClient(new Error('network leaky-value'));

    await expect(
      writeAuditLog(client, { tableName: 'tbl', recordId: RUN_ID, action: 'act' })
    ).resolves.toBeUndefined();

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(consoleError.mock.calls)).toContain('unexpected');
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('leaky-value');
  });
});
