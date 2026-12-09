/**
 * Shared (client + server) rules for associate EOD / daily log attachments.
 */

import { isRecordStorageKey } from './storage/record-storage-key';

export const DAILY_LOG_ATTACHMENT_BUCKET = 'associate-daily-log-attachments';
export const DAILY_LOG_ATTACHMENT_MAX_SIZE = 10 * 1024 * 1024;
export const DAILY_LOG_LINK_ATTACHMENT_MIME_TYPE = 'text/uri-list';

/** Must stay in sync with the bucket's `allowed_mime_types`. */
export const DAILY_LOG_ATTACHMENT_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
};

export const DAILY_LOG_ALLOWED_ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set(
  Object.values(DAILY_LOG_ATTACHMENT_MIME_BY_EXTENSION)
);

/**
 * Resolves the MIME type we will store a file under. Browsers sometimes report
 * an empty `file.type` (notably .doc/.docx on Windows without Office), so fall
 * back to the extension. Returns null when the file is not an allowed type.
 */
export function resolveDailyLogAttachmentMimeType(
  fileName: string,
  reportedType: string
): string | null {
  if (DAILY_LOG_ALLOWED_ATTACHMENT_MIME_TYPES.has(reportedType)) {
    return reportedType;
  }

  const extension = fileName.split('.').pop()?.toLowerCase() ?? '';
  return DAILY_LOG_ATTACHMENT_MIME_BY_EXTENSION[extension] ?? null;
}

export function sanitizeDailyLogAttachmentName(fileName: string): string {
  return fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
}

const LOG_ID_SEGMENT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True only for a key in the shape the log routes issue for this internship:
 * `<internshipId>/<log id>/<file>`. Every stored attachment path is re-checked with
 * this before the server signs or removes it. The same rule is enforced in the
 * database for writes made with a user session.
 */
export function isDailyLogAttachmentKey(key: unknown, internshipId: string): key is string {
  if (typeof key !== 'string') return false;
  const logId = key.split('/')[1];
  return (
    logId !== undefined &&
    LOG_ID_SEGMENT_PATTERN.test(logId) &&
    isRecordStorageKey(key, [internshipId, logId])
  );
}

/**
 * True when the stored value is an external link (it has a URL scheme) rather than a
 * storage key. A key segment can never contain ':', so a link never addresses an object.
 */
export function isDailyLogLinkPath(filePath: unknown): boolean {
  return typeof filePath === 'string' && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(filePath);
}
