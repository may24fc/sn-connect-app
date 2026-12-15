import { google } from 'googleapis';

export const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
export const DRIVE_REQUEST_TIMEOUT_MS = 15_000;

const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{10,128}$/;

export type DriveClient = ReturnType<typeof google.drive>;

export class DriveNotConfiguredError extends Error {
  constructor() {
    super('Google service account is not configured');
    this.name = 'DriveNotConfiguredError';
  }
}

/** Read-only Drive client for the shared service account. Throws DriveNotConfiguredError without credentials. */
export function createDriveClient(): DriveClient {
  const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (!(clientEmail && privateKey)) throw new DriveNotConfiguredError();
  const auth = new google.auth.GoogleAuth({
    credentials: { client_email: clientEmail, private_key: privateKey },
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
  });
  return google.drive({ version: 'v3', auth });
}

/** GOOGLE_DRIVE_WATCH_FILE_IDS, de-duplicated. Values that are not Drive file IDs are dropped. */
export function parseWatchFileIds(rawValue: string | undefined): string[] {
  if (!rawValue) return [];
  return [
    ...new Set(
      rawValue
        .split(/[\s,]+/)
        .map((value) => value.trim())
        .filter((value) => DRIVE_FILE_ID.test(value))
    ),
  ];
}

export function isDriveFileId(value: string): boolean {
  return DRIVE_FILE_ID.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** HTTP status of a googleapis (gaxios) error, or null for network and unknown errors. */
export function googleErrorStatus(error: unknown): number | null {
  if (!isRecord(error)) return null;
  if (typeof error.status === 'number') return error.status;
  const response = error.response;
  if (isRecord(response) && typeof response.status === 'number') return response.status;
  // Older gaxios put the status in `code` (number or numeric string); newer uses it for
  // network error codes such as ECONNRESET.
  const code = error.code;
  if (typeof code === 'number' && code >= 100 && code < 600) return code;
  if (typeof code === 'string' && /^\d{3}$/.test(code)) return Number(code);
  return null;
}

function reasonsOf(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: unknown) =>
    isRecord(entry) && typeof entry.reason === 'string' ? [entry.reason] : []
  );
}

/**
 * Drive's error reasons. googleapis v8 throws the raw GaxiosError, whose parsed body is
 * `response.data.error.errors[].reason`; older clients also copied them to `errors[]`.
 */
export function googleErrorReasons(error: unknown): string[] {
  if (!isRecord(error)) return [];
  const response = isRecord(error.response) ? error.response : null;
  const data = response && isRecord(response.data) ? response.data : null;
  const body = data && isRecord(data.error) ? data.error : null;
  return [...reasonsOf(error.errors), ...reasonsOf(body?.errors)];
}

const RATE_LIMIT_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);
const NO_ACCESS_REASONS = new Set(['insufficientPermissions', 'insufficientFilePermissions']);

/**
 * Transient Google failures worth a retry: rate limits (429, or 403 with a rate-limit reason),
 * timeouts, server errors, and network errors with no status. Everything else repeats on retry.
 */
export function isTransientGoogleError(error: unknown): boolean {
  if (error instanceof DriveNotConfiguredError) return false;
  const status = googleErrorStatus(error);
  if (status === 403) return googleErrorReasons(error).some((r) => RATE_LIMIT_REASONS.has(r));
  return status === null || status === 408 || status === 429 || status >= 500;
}

/** The service account can no longer read the file: 404, or 403 for missing permission. */
export function isAccessRevokedError(error: unknown): boolean {
  const status = googleErrorStatus(error);
  if (status === 404) return true;
  return status === 403 && googleErrorReasons(error).some((r) => NO_ACCESS_REASONS.has(r));
}
