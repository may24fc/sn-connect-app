import { sanitizeStagedFileName } from './upload-staging';

/**
 * One path segment of a record-scoped storage key: `[A-Za-z0-9._-]` and not made
 * only of dots. Dot runs inside a name (`report..v2.pdf`) are allowed: keys are
 * split on `/`, so only a whole-dot segment could step outside the record folder.
 */
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]{1,1024}$/;

function isSafeSegment(segment: string): boolean {
  return SAFE_SEGMENT_PATTERN.test(segment) && !/^\.+$/.test(segment);
}

/**
 * Builds the storage key for a file that belongs to one record:
 * `<prefix segments>/<uuid>-<sanitized name>`. The prefix is chosen by the server
 * from the authorised record (for example its id), never from client input.
 */
export function buildRecordStorageKey(
  prefix: ReadonlyArray<string>,
  fileName: string,
  uuid: string = crypto.randomUUID()
): string {
  if (prefix.length === 0 || !prefix.every(isSafeSegment) || !isSafeSegment(uuid)) {
    throw new Error('Invalid storage key prefix');
  }
  return `${prefix.join('/')}/${uuid}-${sanitizeStagedFileName(fileName)}`;
}

/**
 * True only when `key` is exactly `<prefix segments>/<one safe file segment>`.
 * Every stored key is re-checked with this before the server signs, downloads or
 * removes it, so a stored value can only ever address the record's own folder.
 */
export function isRecordStorageKey(key: unknown, prefix: ReadonlyArray<string>): key is string {
  if (typeof key !== 'string' || prefix.length === 0) return false;
  if (key.includes('%') || key.includes('\\')) return false;

  const segments = key.split('/');
  if (segments.length !== prefix.length + 1) return false;

  const fileSegment = segments[prefix.length];
  return (
    prefix.every((expected, index) => isSafeSegment(expected) && segments[index] === expected) &&
    fileSegment !== undefined &&
    isSafeSegment(fileSegment)
  );
}
