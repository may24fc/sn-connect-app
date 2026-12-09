import { logActivity } from '@/lib/audit';
import { UHP_ATTACHMENTS_BUCKET } from '@/lib/uhp';
import { UHP_IMPORT_UNDO_WINDOW_MS } from '@/lib/uhp-import';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { canWriteUhp, isUhpAdmin, requireUhpModule } from '../../../_lib';

export const runtime = 'nodejs';

const paramsSchema = z.object({ batchId: z.string().uuid() });
const FAILED = 'Failed to undo import';

type UndoResult = {
  deleted: number;
  kept: number;
  attachments: Array<{ id: string; storage_path: string }>;
};

function isUndoResult(value: unknown): value is UndoResult {
  if (typeof value !== 'object' || value === null) return false;
  const result = value as Record<string, unknown>;
  return (
    typeof result.deleted === 'number' &&
    typeof result.kept === 'number' &&
    Array.isArray(result.attachments) &&
    result.attachments.every(
      (attachment: unknown) =>
        typeof attachment === 'object' &&
        attachment !== null &&
        typeof (attachment as Record<string, unknown>).id === 'string' &&
        typeof (attachment as Record<string, unknown>).storage_path === 'string'
    )
  );
}

/**
 * Undoes a bulk import within 24 hours. `uhp_undo_client_import` locks the batch's clients,
 * re-checks that nobody has worked on them, and soft-deletes the untouched ones with their
 * Initial outreach activities and screenshots. Blank-filling updates are not reverted.
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ batchId: string }> }
) {
  const auth = await requireUhpModule('client_tracker');
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!canWriteUhp(auth.context)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  const parsed = paramsSchema.safeParse(await params);
  if (!parsed.success) return NextResponse.json({ error: 'Import not found' }, { status: 404 });
  const { batchId } = parsed.data;
  const { admin, userId } = auth.context;
  const isAdmin = isUhpAdmin(auth.context.role);

  // Non-admins can only see, and so only undo, clients they imported themselves.
  let batchQuery = admin
    .from('uhp_clients')
    .select('created_at')
    .eq('import_batch_id', batchId)
    .is('deleted_at', null);
  if (!isAdmin) batchQuery = batchQuery.eq('created_by', userId);
  const { data: batch, error: batchError } = await batchQuery;
  if (batchError) {
    console.error('Failed to load UHP import batch for undo:', batchError.message);
    return NextResponse.json({ error: FAILED }, { status: 500 });
  }
  if (!batch?.length) return NextResponse.json({ error: 'Import not found' }, { status: 404 });
  const importedAt = Math.min(...batch.map((client) => Date.parse(client.created_at)));
  if (Date.now() - importedAt > UHP_IMPORT_UNDO_WINDOW_MS) {
    return NextResponse.json({ error: 'The undo window has passed' }, { status: 409 });
  }

  const { data, error } = await admin.rpc('uhp_undo_client_import', {
    p_batch_id: batchId,
    p_actor_id: userId,
    p_is_admin: isAdmin,
  });
  if (error || !isUndoResult(data)) {
    console.error('Failed to undo UHP import:', error?.message ?? 'Unexpected undo result');
    return NextResponse.json({ error: FAILED }, { status: 500 });
  }
  const { deleted, kept, attachments } = data;

  if (attachments.length) {
    const { error: removeError } = await admin.storage
      .from(UHP_ATTACHMENTS_BUCKET)
      .remove(attachments.map((attachment) => attachment.storage_path));
    if (removeError) {
      // The rows are already hidden; an orphaned file is inaccessible without a signed URL.
      console.error('Failed to remove UHP import screenshot files:', removeError.message);
    }
  }

  for (const attachment of attachments) {
    void logActivity(admin, {
      userId,
      action: 'delete_uhp_client_attachment',
      tableName: 'uhp_client_attachments',
      recordId: attachment.id,
      metadata: { importBatchId: batchId },
    });
  }
  void logActivity(admin, {
    userId,
    action: 'delete_uhp_client_import',
    tableName: 'uhp_clients',
    recordId: batchId,
    metadata: { deleted, kept },
  });
  return NextResponse.json({ data: { deleted, kept } });
}
