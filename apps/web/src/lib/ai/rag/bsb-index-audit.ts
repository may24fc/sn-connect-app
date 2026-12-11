import 'server-only';
import { randomUUID } from 'node:crypto';
import { insertAuditRow } from '@/lib/audit';
import { withTimeout } from '@/lib/storage/uhp-staging-sweep';
import type { SupabaseClient } from '@supabase/supabase-js';

export const INDEX_AUDIT_TIMEOUT_MS = 5_000;

export type IndexAuditAction = 'bsb_index_reconcile' | 'bsb_index_erasure' | 'bsb_index_backfill';

/**
 * One counts-only audit row for a batch index job (the reconcile cron, the 6-hourly erasure run,
 * a backfill apply). Resolves true only when the row was written: a timeout and the helper's own
 * `false` both count as a failure (review round 1, S2), so the caller can report it.
 * `recordId` defaults to a random id; the backfill passes its own so it can report it (round 2,
 * S5: the real-stack test then deletes exactly its own rows).
 */
export async function auditIndexRun(
  admin: SupabaseClient,
  action: IndexAuditAction,
  metadata: Record<string, unknown>,
  recordId: string = randomUUID()
): Promise<boolean> {
  try {
    const written = await withTimeout(
      insertAuditRow(admin, {
        action,
        operation: action === 'bsb_index_backfill' ? 'INSERT' : 'DELETE',
        table_name: 'bsb_note_chunks',
        record_id: recordId,
        performed_by: null,
        metadata,
      }),
      INDEX_AUDIT_TIMEOUT_MS
    );
    return written.ok && written.value === true;
  } catch {
    return false;
  }
}
