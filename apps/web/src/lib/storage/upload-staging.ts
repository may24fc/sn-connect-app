/**
 * Shared (client + server) contract for staged uploads.
 *
 * Vercel functions reject request bodies over 4.5 MB, so files are uploaded
 * from the browser straight to the `upload-staging` bucket and the FormData
 * sent to the API carries a reference in their place. See
 * `stageFormDataFiles` (client) and `resolveStagedFormData` (server).
 */

export const UPLOAD_STAGING_BUCKET = 'upload-staging';

/** Matches the bucket's `file_size_limit`. Destination routes enforce their own, lower limits. */
export const UPLOAD_STAGING_MAX_FILE_SIZE = 50 * 1024 * 1024;

export const UPLOAD_STAGING_MAX_FILES = 50;

/**
 * Optional feature scopes for staged uploads. A scoped upload is staged at
 * `<user id>/<scope>/<uuid>-<name>`, so a scheduled job can find and sweep
 * only that feature's abandoned objects. Unscoped uploads stay at
 * `<user id>/<uuid>-<name>` and are never swept.
 */
export const UPLOAD_STAGING_SCOPES = ['uhp'] as const;

export type UploadStagingScope = (typeof UPLOAD_STAGING_SCOPES)[number];

/** Longest sanitized file name kept in a staged key (the tail is kept). */
export const STAGED_FILE_NAME_MAX_LENGTH = 120;

/**
 * Sanitizes a browser file name for use in a staged key. The result is 1 to
 * `STAGED_FILE_NAME_MAX_LENGTH` chars of `[A-Za-z0-9._-]` (for a name that is
 * non-empty) and never contains `..`, so every key the issuer produces passes
 * `isIssuedStagedKey`.
 */
export function sanitizeStagedFileName(fileName: string): string {
  return fileName
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .slice(-STAGED_FILE_NAME_MAX_LENGTH);
}

/**
 * Builds the staged object key for a caller: `<user id>[/<scope>]/<uuid>-<name>`.
 * The only producer of staged keys; `isIssuedStagedKey` is its inverse.
 */
export function buildStagedKey(
  userId: string,
  scope: UploadStagingScope | undefined,
  uuid: string,
  fileName: string
): string {
  const folder = scope ? `${userId}/${scope}` : userId;
  return `${folder}/${uuid}-${sanitizeStagedFileName(fileName)}`;
}

/** The part of a staged key after `<user id>/`: optional scope, lowercase v4 UUID (what `crypto.randomUUID` issues), `-`, sanitized name. */
const STAGED_KEY_TAIL_PATTERN = new RegExp(
  `^(?:(?:${UPLOAD_STAGING_SCOPES.join('|')})/)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-[A-Za-z0-9._-]{1,${STAGED_FILE_NAME_MAX_LENGTH}}$`
);

/**
 * True only for a key `buildStagedKey` could have issued to `userId`: the
 * first segment is exactly `userId`, then an optional known scope, then
 * `<uuid>-<sanitized name>`. Rejects `..`, `%`, `\`, empty segments and any
 * other prefix, so a client-supplied reference cannot point outside the
 * caller's own staged objects.
 */
export function isIssuedStagedKey(path: string, userId: string): boolean {
  if (userId.length === 0 || userId.includes('/') || userId.includes('..')) return false;
  if (path.includes('..')) return false;
  const prefix = `${userId}/`;
  if (!path.startsWith(prefix)) return false;
  return STAGED_KEY_TAIL_PATTERN.test(path.slice(prefix.length));
}

/**
 * A staged file replaces `formData.append(field, file)` with
 * `formData.append(STAGED_FIELD_PREFIX + field, JSON.stringify(ref))`, keeping
 * its position so routes that pair files with other fields by index still work.
 */
export const STAGED_FIELD_PREFIX = '__staged__:';

export interface StagedFileReference {
  path: string;
  name: string;
  type: string;
}
