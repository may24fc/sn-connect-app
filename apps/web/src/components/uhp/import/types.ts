import type {
  UhpImportConflict,
  UhpImportDraftRow,
  UhpImportField,
  UhpImportMatchInfo,
} from '@/lib/uhp-import-client';

/** queued → reading → done | empty | failed (Retry). `rejected` files never reach the queue. */
export type UhpImportFileStatus = 'queued' | 'reading' | 'done' | 'empty' | 'failed' | 'rejected';

/** One dropped or pasted screenshot. Lives in browser memory only. */
export type UhpImportFile = {
  id: string;
  /** Position in drop order, so rows keep a stable order however extraction finishes. */
  order: number;
  file: File;
  status: UhpImportFileStatus;
  /** Why the file was rejected or failed (validation text or the server's error). */
  message: string | null;
};

/**
 * - `pending`: never checked; the next settled extraction wave checks it.
 * - `checked`: `match` is current.
 * - `stale`: edited since the last check, or the check could not run; Re-check refreshes it.
 */
export type UhpImportCheckState = 'pending' | 'checked' | 'stale';

export type UhpImportRow = UhpImportDraftRow & {
  fileId: string;
  order: number;
  previewUrl: string;
  lowConfidence: Array<UhpImportField>;
  match: UhpImportMatchInfo | null;
  checkState: UhpImportCheckState;
  /** Bumped on every edit, so a check answered after an edit can't mark the row current. */
  version: number;
  /** The user picked the action themselves; a re-check keeps it while it is still offered. */
  touched: boolean;
  /** Set by the last commit when the server refused the row. */
  conflict: UhpImportConflict | null;
};
