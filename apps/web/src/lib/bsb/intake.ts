import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { hasCurrentDirectAccess, readDocVersion, readExactDoc } from './drive';
import { isSameInstant, parseOkfV02 } from './okf';

const DRAFT_RESET = {
  decision: 'draft',
  classification: null,
  retention_rule: 'pending',
  retention_until: null,
  processor: null,
  expires_at: null,
  allowed_principals: [],
  acl_checked_at: null,
  reviewer_id: null,
  decided_at: null,
  revoked_at: null,
  revoked_by: null,
  approval_origin: 'manual',
  revocation_reason: null,
};

export type IntakeResult = 'created' | 'refreshed' | 'unchanged' | 'revoked' | 'outside_folder';

export function configuredIntakeFolders(raw: string | undefined): string[] {
  const folders = [
    ...new Set(
      (raw ?? '')
        .split(/[\s,]+/)
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  ];
  if (folders.some((id) => !/^[A-Za-z0-9_-]{20,128}$/.test(id)))
    throw new Error('Invalid BSB_INTAKE_FOLDER_IDS');
  return folders;
}

export function intakeErrorCode(
  error: unknown
): 'unsupported_content' | 'google_access' | 'source_changed' | 'intake_error' {
  const message = error instanceof Error ? error.message : '';
  if (
    message.includes('20 to 200,000 characters') ||
    message.includes('Unsupported document size') ||
    /^Doc (has fewer than 20 readable characters|has [\d,]+ characters; limit is 200,000|produces [\d,]+ passages; limit is 300|exceeds the 300 passage limit)$/.test(message)
  )
    return 'unsupported_content';
  if (message.includes('changed during BSB intake')) return 'source_changed';
  if (message.includes('Google') || message.includes('403') || message.includes('404'))
    return 'google_access';
  return 'intake_error';
}

export function intakeErrorDetail(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const message = error.message.replace(/\s+/g, ' ').trim();
  if (/^Doc (has fewer than 20 readable characters|has [\d,]+ characters; limit is 200,000|produces [\d,]+ passages; limit is 300|exceeds the 300 passage limit)$/.test(message))
    return message.slice(0, 160);
  return null;
}

export async function recordIntakeFailure(fileId: string, folderId: string, error: unknown) {
  const { error: saveError } = await createSupabaseAdminClient()
    .from('bsb_intake_failures')
    .upsert(
      {
        drive_file_id: fileId,
        folder_root_id: folderId,
        error_code: intakeErrorCode(error),
        error_detail: intakeErrorDetail(error),
        last_seen_at: new Date().toISOString(),
      },
      { onConflict: 'drive_file_id' }
    );
  if (saveError) throw saveError;
}

export async function clearIntakeFailure(fileId: string) {
  const { error } = await createSupabaseAdminClient()
    .from('bsb_intake_failures')
    .delete()
    .eq('drive_file_id', fileId);
  if (error) throw error;
}

export async function syncIntakeDoc(fileId: string, folderPath: string[]): Promise<IntakeResult> {
  const configuredFolders = new Set(configuredIntakeFolders(process.env.BSB_INTAKE_FOLDER_IDS));
  if (
    !/^[A-Za-z0-9_-]{20,128}$/.test(fileId) ||
    !configuredFolders.has(folderPath[0] ?? '') ||
    folderPath.length > 20 ||
    folderPath.some((id) => !/^[A-Za-z0-9_-]{20,128}$/.test(id))
  )
    throw new Error('Invalid BSB intake target');
  const admin = createSupabaseAdminClient();
  const { data: existing, error: lookupError } = await admin
    .from('bsb_okf_sources')
    .select('id,decision,source_modified_at,updated_at')
    .eq('drive_file_id', fileId)
    .maybeSingle();
  if (lookupError) throw lookupError;
  if (existing?.decision === 'revoked') return 'revoked';

  let source: Awaited<ReturnType<typeof readExactDoc>>;
  try {
    source = await readExactDoc(fileId, folderPath);
  } catch (error) {
    // A moved or removed file must not be imported from an old queued event.
    if (error instanceof Error && error.message === 'The configured source is unavailable')
      return 'outside_folder';
    throw error;
  }
  // Drafts from earlier scans need publication even when the Doc has not changed.
  if (
    existing?.decision === 'approved' &&
    isSameInstant(existing.source_modified_at, source.modifiedAt)
  )
    return 'unchanged';
  const okf = parseOkfV02(source.text);
  if (!isSameInstant(await readDocVersion(fileId), source.modifiedAt))
    throw new Error('Google Doc changed during BSB intake; retry');
  const serviceEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  if (!serviceEmail || !(await hasCurrentDirectAccess(fileId, serviceEmail)))
    throw new Error('Google service account needs direct access to the BSB source');
  if (!source.ownerEmail) throw new Error('Google source owner is unavailable');
  const decidedAt = new Date().toISOString();
  const payload = {
    drive_file_id: fileId,
    title: source.title,
    source_modified_at: source.modifiedAt,
    source_owner_email: source.ownerEmail,
    okf,
    imported_by: null,
    import_source: 'auto',
    decision: 'approved',
    approval_origin: 'auto',
    classification: 'Imported Google Doc',
    retention_rule: 'never',
    retention_until: null,
    processor: 'openai',
    expires_at: null,
    allowed_principals: [],
    acl_checked_at: decidedAt,
    reviewer_id: null,
    decided_at: decidedAt,
    revoked_at: null,
    revoked_by: null,
    revocation_reason: null,
  };
  if (!existing) {
    const { error } = await admin.from('bsb_okf_sources').insert(payload);
    if (error) throw error; // A concurrent insert is retried and then seen as unchanged.
    return 'created';
  }
  const { data: updated, error } = await admin
    .from('bsb_okf_sources')
    .update({ ...DRAFT_RESET, ...payload, updated_at: new Date().toISOString() })
    .eq('id', existing.id)
    .eq('updated_at', existing.updated_at)
    .neq('decision', 'revoked')
    .select('id')
    .maybeSingle();
  if (error) throw error;
  if (!updated) throw new Error('BSB source changed during intake; retry');
  return 'refreshed';
}
