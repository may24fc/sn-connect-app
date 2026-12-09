import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Reports a failed audit_logs write without leaking data.
 * Never pass or log error.message: PostgREST messages echo the rejected value.
 * Audit failures must never throw or change the caller's response.
 */
export function reportAuditWriteFailure(
  error: { code?: string } | null,
  context: { action: string; tableName: string }
): void {
  if (!error) return;
  console.error('[audit] write failed', {
    action: context.action,
    tableName: context.tableName,
    code: error.code || 'unknown',
  });
}

type AuditRow = {
  table_name: string;
  record_id: string;
  operation: string;
  action?: string | null;
  [column: string]: unknown;
};

/**
 * Inserts one audit_logs row. Catches both the returned `{ error }` and a thrown
 * or rejected write, logs only `{ action, tableName, code }`, and never throws.
 * Resolves to false when the row was not written, so the few callers whose
 * contract depends on the audit (for example a fail-closed gate) can still branch.
 * Must not change a caller's response or step result otherwise.
 */
export async function insertAuditRow(supabase: SupabaseClient, row: AuditRow): Promise<boolean> {
  const context = { action: row.action ?? row.operation, tableName: row.table_name };
  try {
    const { error } = await supabase.from('audit_logs').insert(row);
    if (error) {
      reportAuditWriteFailure(error, context);
      return false;
    }
    return true;
  } catch {
    reportAuditWriteFailure({ code: 'unexpected' }, context);
    return false;
  }
}

/**
 * Logs an admin activity to the audit_logs table.
 * Fire-and-forget — errors are caught and logged, never thrown.
 */
export function logActivity(
  supabase: SupabaseClient,
  params: {
    /** Null for system-originated events (webhooks, cron) with no auth user. */
    userId: string | null;
    action: string;
    tableName: string;
    recordId: string;
    metadata?: Record<string, unknown>;
  }
): void {
  void insertAuditRow(supabase, {
    table_name: params.tableName,
    record_id: params.recordId,
    operation: params.action.toUpperCase().includes('DELETE')
      ? 'DELETE'
      : params.action.toUpperCase().includes('CREATE') ||
          params.action.toUpperCase().includes('INSERT')
        ? 'INSERT'
        : 'UPDATE',
    performed_by: params.userId,
    action: params.action,
    metadata: params.metadata ?? {},
  });
}
