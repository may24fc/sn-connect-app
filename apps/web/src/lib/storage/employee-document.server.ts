import type { createSupabaseAdminClient } from '@/lib/supabase/server';
import { isEmployeeDocumentKey } from './employee-document-key';

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

export type OwnedEmployeeDocument = {
  id: string;
  filePath: string;
  fileName: string | null;
  mimeType: string | null;
};

export type OwnedEmployeeDocumentResult =
  | { ok: true; document: OwnedEmployeeDocument }
  | { ok: false; reason: 'not_found' | 'not_owned' | 'lookup_failed' };

/**
 * Loads a document referenced by a record owned by `employeeId`, and returns it
 * only when the row belongs to that same employee and its stored key sits in that
 * employee's own folder. Call this before the service role signs or downloads the
 * object, and before saving a reference to it on another record.
 */
export async function resolveOwnedEmployeeDocument(
  adminClient: AdminClient,
  documentId: string,
  employeeId: string
): Promise<OwnedEmployeeDocumentResult> {
  const { data, error } = await adminClient
    .from('documents')
    .select('id, employee_id, file_path, file_name, mime_type')
    .eq('id', documentId)
    .is('deleted_at', null)
    .maybeSingle();

  if (error) return { ok: false, reason: 'lookup_failed' };
  if (!data) return { ok: false, reason: 'not_found' };
  if (data.employee_id !== employeeId || !isEmployeeDocumentKey(data.file_path, employeeId)) {
    return { ok: false, reason: 'not_owned' };
  }

  return {
    ok: true,
    document: {
      id: data.id,
      filePath: data.file_path,
      fileName: data.file_name ?? null,
      mimeType: data.mime_type ?? null,
    },
  };
}
