import {
  DAILY_LOG_ATTACHMENT_BUCKET,
  DAILY_LOG_LINK_ATTACHMENT_MIME_TYPE,
  isDailyLogAttachmentKey,
  isDailyLogLinkPath,
} from '@/lib/daily-log-attachments';
import { removeRecordFile } from '@/lib/storage/record-storage.server';
import type { createSupabaseAdminClient } from '@/lib/supabase/server';
import type { DailyLogAttachment } from '@hr-portal/ui';

const DAILY_LOG_ATTACHMENT_SIGNED_URL_TTL_SECONDS = 60 * 10;

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

export function isExternalLinkAttachment(attachment: DailyLogAttachment): boolean {
  return (
    attachment.mimeType === DAILY_LOG_LINK_ATTACHMENT_MIME_TYPE ||
    isDailyLogLinkPath(attachment.filePath)
  );
}

/**
 * Adds a signed URL to each attachment. Links pass through; a storage key is signed
 * only when it sits in this internship's folder, otherwise `signedUrl` is null.
 */
export async function signDailyLogAttachments(
  adminClient: AdminClient,
  attachments: Array<DailyLogAttachment>,
  internshipId: string
): Promise<Array<DailyLogAttachment>> {
  return Promise.all(
    attachments.map(async (attachment) => {
      if (isDailyLogLinkPath(attachment.filePath)) {
        return { ...attachment, signedUrl: attachment.filePath };
      }

      if (!isDailyLogAttachmentKey(attachment.filePath, internshipId)) {
        return { ...attachment, signedUrl: null };
      }

      const { data, error } = await adminClient.storage
        .from(DAILY_LOG_ATTACHMENT_BUCKET)
        .createSignedUrl(attachment.filePath, DAILY_LOG_ATTACHMENT_SIGNED_URL_TTL_SECONDS);

      return {
        ...attachment,
        signedUrl: error ? null : (data?.signedUrl ?? null),
      };
    })
  );
}

/**
 * Removes the stored files of the given attachments for one log. A file is removed
 * only when its key sits in this internship's folder and no other log lists it.
 */
export async function removeDailyLogAttachments(
  adminClient: AdminClient,
  attachments: Array<DailyLogAttachment>,
  internshipId: string,
  logId: string
): Promise<void> {
  for (const attachment of attachments) {
    if (isExternalLinkAttachment(attachment)) continue;
    const key = attachment.filePath;
    if (!isDailyLogAttachmentKey(key, internshipId)) continue;

    const { error } = await removeRecordFile({
      admin: adminClient,
      bucket: DAILY_LOG_ATTACHMENT_BUCKET,
      table: 'intern_daily_logs',
      keyColumn: 'attachments',
      jsonArrayField: 'filePath',
      rowId: logId,
      key,
      prefix: key.split('/').slice(0, 2),
    });
    if (error) {
      console.error('Failed to remove a daily log attachment');
    }
  }
}
