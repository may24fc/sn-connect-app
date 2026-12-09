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
    code: error.code,
  });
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
  supabase
    .from('audit_logs')
    .insert({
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
    })
    .then(({ error }) => {
      reportAuditWriteFailure(error, { action: params.action, tableName: params.tableName });
    });
}
