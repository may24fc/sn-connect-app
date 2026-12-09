import {
  type UhpImportCheckBody,
  type UhpImportCommitBody,
  type UhpImportCommitResult,
  type UhpImportMatchInfo,
  readUhpImportCheckResult,
  readUhpImportCommitResult,
  readUhpImportError,
  readUhpImportUndoResult,
} from '@/lib/uhp-import-client';

/** Calls to the shipped PR1 import routes. Errors carry the server's own `{ error }` text. */

export type UhpImportResponse<T> = { ok: true; data: T } | { ok: false; error: string };

export const UHP_IMPORT_CHECK_FAILED = 'Could not check for existing clients. Try Re-check.';
// Retrying is safe: the batch id makes the server skip rows it already saved.
export const UHP_IMPORT_COMMIT_FAILED =
  'Could not save the import. Try again; no contact will be saved twice.';
const UNDO_FAILED = 'Could not undo the import.';

async function requestJson<T>(
  url: string,
  init: RequestInit,
  read: (payload: unknown) => T | null,
  fallback: string
): Promise<UhpImportResponse<T>> {
  try {
    const response = await fetch(url, init);
    const payload: unknown = await response.json().catch(() => null);
    const data = response.ok ? read(payload) : null;
    return data === null
      ? { ok: false, error: readUhpImportError(payload, fallback) }
      : { ok: true, data };
  } catch {
    return { ok: false, error: fallback };
  }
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
