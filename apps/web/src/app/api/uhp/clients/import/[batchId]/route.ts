import { logActivity } from '@/lib/audit';
import { UHP_ATTACHMENTS_BUCKET } from '@/lib/uhp';
import { UHP_IMPORT_UNDO_WINDOW_MS } from '@/lib/uhp-import';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { canWriteUhp, isUhpAdmin, requireUhpModule } from '../../../_lib';

export const runtime = 'nodejs';

const paramsSchema = z.object({ batchId: z.string().uuid() });
const INITIAL_OUTREACH_TITLE = 'Initial outreach';
const UNTOUCHED_TOLERANCE_MS = 1000;
const FAILED = 'Failed to undo import';

type BatchClient = {
  id: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
};

/**
 * Undoes a bulk import within 24 hours: soft-deletes the clients it created that nobody has
 * worked on since, with their Initial outreach activities and screenshots. Blank-filling
 * updates to existing clients are not reverted.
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

  // Non-admins can only see, and so only undo, clients they imported themselves.
  let batchQuery = admin
    .from('uhp_clients')
    .select('id, created_at, updated_at, created_by')
    .eq('import_batch_id', batchId)
    .is('deleted_at', null);
  if (!isUhpAdmin(auth.context.role)) batchQuery = batchQuery.eq('created_by', userId);
  const { data: batchData, error: batchError } = await batchQuery;
  if (batchError) {
    console.error('Failed to load UHP import batch for undo:', batchError.message);
    return NextResponse.json({ error: FAILED }, { status: 500 });
  }
  const clients: Array<BatchClient> = batchData ?? [];
  if (!clients.length) return NextResponse.json({ error: 'Import not found' }, { status: 404 });

  const importedAt = Math.min(...clients.map((client) => Date.parse(client.created_at)));
  if (Date.now() - importedAt > UHP_IMPORT_UNDO_WINDOW_MS) {
    return NextResponse.json({ error: 'The undo window has passed' }, { status: 409 });
  }

  const clientIds = clients.map((client) => client.id);
  const [notesResult, activitiesResult] = await Promise.all([
    admin
      .from('uhp_client_notes')
      .select('client_id')
      .in('client_id', clientIds)
      .is('deleted_at', null),
    admin
      .from('uhp_client_activities')
      .select('client_id, title, created_by')
      .in('client_id', clientIds)
      .is('deleted_at', null),
  ]);
  if (notesResult.error || activitiesResult.error) {
    console.error(
      'Failed to load UHP import activity for undo:',
      notesResult.error?.message ?? activitiesResult.error?.message
    );
    return NextResponse.json({ error: FAILED }, { status: 500 });
  }

  // A client is untouched when it was never edited, has no notes, and its only activity is
  // the importer's own Initial outreach.
  const touched = new Set<string>();
  for (const note of notesResult.data ?? []) touched.add(note.client_id);
  const importerById = new Map(clients.map((client) => [client.id, client.created_by]));
  for (const activity of activitiesResult.data ?? []) {
    if (!activity.client_id) continue;
    const isImportOutreach =
      activity.title === INITIAL_OUTREACH_TITLE &&
      activity.created_by !== null &&
      activity.created_by === importerById.get(activity.client_id);
    if (!isImportOutreach) touched.add(activity.client_id);
  }
  for (const client of clients) {
    const edited =
      Math.abs(Date.parse(client.updated_at) - Date.parse(client.created_at)) >
      UNTOUCHED_TOLERANCE_MS;
    if (edited) touched.add(client.id);
  }
  const untouchedIds = clientIds.filter((id) => !touched.has(id));

  let deleted = 0;
  if (untouchedIds.length) {
    const deletedAt = new Date().toISOString();
    const { data: deletedClients, error: deleteError } = await admin
      .from('uhp_clients')
      .update({ deleted_at: deletedAt, updated_by: userId })
      .in('id', untouchedIds)
      .is('deleted_at', null)
      .select('id');
    if (deleteError) {
      console.error('Failed to undo UHP import clients:', deleteError.message);
      return NextResponse.json({ error: FAILED }, { status: 500 });
    }
    const deletedIds = (deletedClients ?? []).map((client) => client.id);
    deleted = deletedIds.length;

    if (deletedIds.length) {
      const [activityDelete, attachmentDelete] = await Promise.all([
        admin
          .from('uhp_client_activities')
          .update({ deleted_at: deletedAt, updated_by: userId })
          .in('client_id', deletedIds)
          .eq('title', INITIAL_OUTREACH_TITLE)
          .is('deleted_at', null),
        // Soft-delete first so screenshots cannot be signed again; files are removed after.
        admin
          .from('uhp_client_attachments')
          .update({ deleted_at: deletedAt })
          .in('client_id', deletedIds)
          .is('deleted_at', null)
          .select('storage_path'),
      ]);
      if (activityDelete.error) {
        console.error('Failed to undo UHP import activities:', activityDelete.error.message);
      }
      if (attachmentDelete.error) {
        console.error('Failed to undo UHP import screenshots:', attachmentDelete.error.message);
      }
      const paths = (attachmentDelete.data ?? []).map((attachment) => attachment.storage_path);
      if (paths.length) {
        const { error: removeError } = await admin.storage
          .from(UHP_ATTACHMENTS_BUCKET)
          .remove(paths);
        if (removeError) {
          // The rows are already hidden; an orphaned file is inaccessible without a signed URL.
          console.error('Failed to remove UHP import screenshot files:', removeError.message);
        }
      }
    }
  }

  const kept = clients.length - deleted;
  void logActivity(admin, {
    userId,
    action: 'delete_uhp_client_import',
    tableName: 'uhp_clients',
    recordId: batchId,
    metadata: { deleted, kept },
  });
  return NextResponse.json({ data: { deleted, kept } });
}
