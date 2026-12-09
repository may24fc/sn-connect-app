import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Audit log utility for Edge Functions.
 *
 * Writes to the `audit_logs` table via service-role client (bypasses RLS).
 * Writes the normalized `action` + `metadata` columns, while keeping the legacy
 * `operation`/`new_values` columns populated for compatibility (some functions
 * read `operation` for idempotency checks).
 *
 * `recordId` must be the UUID of a single row. For job-level or batch events
 * that are not about one row, pass a fresh `crypto.randomUUID()` per run and put
 * the human-readable label in `metadata.run_key`.
 *
 * Failures never throw and never change the caller's result. Only
 * `{ action, tableName, code }` is logged: PostgREST messages echo the rejected value.
 */

interface AuditLogParams {
  tableName: string;
  recordId: string;
  action: string;
  metadata?: Record<string, unknown>;
  performedBy?: string;
}

export async function writeAuditLog(
  supabase: SupabaseClient,
  params: AuditLogParams
): Promise<void> {
  try {
    const metadata = params.metadata ?? {};
    const { error } = await supabase.from('audit_logs').insert({
      table_name: params.tableName,
      record_id: params.recordId,
      // Legacy `operation` column mirrors `action` (milestone-announcements reads it).
      operation: params.action,
      action: params.action,
      metadata,
      // Legacy column kept for compatibility.
      new_values: metadata,
      performed_by: params.performedBy ?? null,
      performed_at: new Date().toISOString(),
    });

    if (error) {
      console.error('[audit] write failed', {
        action: params.action,
        tableName: params.tableName,
        code: error.code || 'unknown',
      });
    }
  } catch {
    console.error('[audit] write failed', {
      action: params.action,
      tableName: params.tableName,
      code: 'unexpected',
    });
  }
}
