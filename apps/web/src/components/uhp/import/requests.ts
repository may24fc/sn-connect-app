import { stageFormDataFiles } from '@/lib/storage/stage-form-data';
import type { UhpImportSheetData } from '@/lib/uhp-import';
import {
  type UhpImportCheckBody,
  type UhpImportCommitBody,
  type UhpImportCommitResult,
  type UhpImportMatchInfo,
  readUhpImportCheckResult,
  readUhpImportCommitResult,
  readUhpImportError,
  readUhpImportSheetResult,
  readUhpImportUndoResult,
} from '@/lib/uhp-import-client';
import type { ExtractedUhpContact } from '@/lib/uhp-screenshots';

/** Calls to the shipped PR1 import routes. Errors carry the server's own `{ error }` text. */

/**
 * `uncertain`: the server may have acted even though no usable answer came back (network
 * failure, 5xx, or an unreadable success). A 4xx is a definite refusal.
 */
export type UhpImportResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; uncertain: boolean };

export const UHP_IMPORT_CHECK_FAILED = 'Could not check for existing clients. Try Re-check.';
// Retrying is safe: the batch id makes the server skip rows it already saved.
export const UHP_IMPORT_COMMIT_FAILED =
  'Could not save the import. Try again; no contact will be saved twice.';
const UNDO_FAILED = 'Could not undo the import.';
export const UHP_IMPORT_SHEET_FAILED = 'Could not read the file. Try again.';

async function requestJson<T>(
  url: string,
  init: RequestInit,
  read: (payload: unknown) => T | null,
  fallback: string
): Promise<UhpImportResponse<T>> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    return { ok: false, error: fallback, uncertain: true };
  }
  const payload: unknown = await response.json().catch(() => null);
  const data = response.ok ? read(payload) : null;
  if (data !== null) return { ok: true, data };
  return {
    ok: false,
    error: readUhpImportError(payload, fallback),
    uncertain: response.ok || response.status >= 500,
  };
}

// ---------------------------------------------------------------------------
// Screenshot extraction: a refused file versus a failure worth retrying (plan §13.8).
// ---------------------------------------------------------------------------

const SCREENSHOT_FAILED = 'Could not read the screenshot.';
/** Answers that refuse the file itself (bad, empty, too large or wrong type). */
const FILE_REFUSED_STATUSES = new Set([400, 413, 415, 422]);

export type UhpImportExtraction =
  | { ok: true; contact: ExtractedUhpContact }
  /** `rejected`: the server refused the file; otherwise (429, 5xx, network) it can be retried. */
  | { ok: false; error: string; rejected: boolean };

const textOrNull = (value: unknown) => (typeof value === 'string' ? value : null);

function readExtractedContact(payload: unknown): ExtractedUhpContact | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const data: unknown = (payload as Record<string, unknown>).data;
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  return {
    name: textOrNull(record.name),
    phone: textOrNull(record.phone),
    email: textOrNull(record.email),
    channel: textOrNull(record.channel),
  };
}

/** Stages one screenshot and reads a contact from it. The error is the route's own text. */
export async function extractUhpImportContact(file: File): Promise<UhpImportExtraction> {
  let response: Response;
  try {
    const formData = new FormData();
    formData.append('file', file);
    response = await fetch('/api/uhp/clients/extract-contact', {
      method: 'POST',
      body: await stageFormDataFiles(formData),
    });
  } catch {
    // Staging or the network failed: the file itself was not refused.
    return { ok: false, error: SCREENSHOT_FAILED, rejected: false };
  }
  const payload: unknown = await response.json().catch(() => null);
  const contact = response.ok ? readExtractedContact(payload) : null;
  if (contact) return { ok: true, contact };
  return {
    ok: false,
    error: readUhpImportError(payload, SCREENSHOT_FAILED),
    rejected: FILE_REFUSED_STATUSES.has(response.status),
  };
}

function postJson(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export function checkUhpImportRows(
  body: UhpImportCheckBody
): Promise<UhpImportResponse<Array<UhpImportMatchInfo & { clientKey: string }>>> {
  return requestJson(
    '/api/uhp/clients/import/check',
    postJson(body),
    readUhpImportCheckResult,
    UHP_IMPORT_CHECK_FAILED
  );
}

export function commitUhpImport(
  body: UhpImportCommitBody
): Promise<UhpImportResponse<UhpImportCommitResult>> {
  return requestJson(
    '/api/uhp/clients/import',
    postJson(body),
    readUhpImportCommitResult,
    UHP_IMPORT_COMMIT_FAILED
  );
}

/** A 409 carries "The undo window has passed"; a 404 "Import not found". */
export function undoUhpImport(
  batchId: string
): Promise<UhpImportResponse<{ deleted: number; kept: number }>> {
  return requestJson(
    `/api/uhp/clients/import/${encodeURIComponent(batchId)}`,
    { method: 'DELETE' },
    readUhpImportUndoResult,
    UNDO_FAILED
  );
}

export function emptyUhpImportResult(batchId: string): UhpImportCommitResult {
  return {
    batchId,
    created: [],
    updated: [],
    unchanged: [],
    skipped: 0,
    alreadyImported: [],
    conflicts: [],
    outreachLogged: false,
  };
}

/**
 * Whether a client is still live: true, false when archived (404), or null when unknown.
 * Used before attaching a screenshot to a row an earlier attempt saved.
 */
export async function isUhpClientLive(clientId: string): Promise<boolean | null> {
  try {
    const response = await fetch(`/api/uhp/clients/${encodeURIComponent(clientId)}`, {
      cache: 'no-store',
    });
    if (response.ok) return true;
    return response.status === 404 ? false : null;
  } catch {
    return null;
  }
}

/**
 * Stages one spreadsheet and sends it to parse-sheet. Reads only: nothing is saved. The error
 * is the server's text (400 reasons, 429 "try again in N minutes"), else a fallback.
 */
export async function parseUhpImportSheet(
  file: File
): Promise<UhpImportResponse<UhpImportSheetData>> {
  let body: FormData;
  try {
    const formData = new FormData();
    formData.append('file', file);
    body = await stageFormDataFiles(formData);
  } catch (error) {
    // Staging's own 429 or failure text.
    const message =
      error instanceof Error && error.message ? error.message : UHP_IMPORT_SHEET_FAILED;
    return { ok: false, error: message, uncertain: false };
  }
  return requestJson(
    '/api/uhp/clients/import/parse-sheet',
    { method: 'POST', body },
    readUhpImportSheetResult,
    UHP_IMPORT_SHEET_FAILED
  );
}
