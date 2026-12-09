import type { UhpImportReviewRow } from '@/lib/uhp-import-client';

/**
 * queued → reading → done | empty | failed (Retry). `rejected` files never reach the queue:
 * the drop zone or the browser checks (type, size, empty file, count) refused them, so they
 * never lock the source tabs. Every server or network failure is `failed` and can be retried.
 */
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
 * A review row (state rules in `@/lib/uhp-import-client`) plus its screenshot. Spreadsheet
 * rows have none, so `fileId` and `previewUrl` are null.
 */
export type UhpImportRow = UhpImportReviewRow & {
  fileId: string | null;
  order: number;
  previewUrl: string | null;
};

/** The spreadsheet tab: one file per session (plan §13.3). */
export type UhpImportSheetState =
  | { status: 'idle'; error: string | null }
  | { status: 'reading'; fileName: string }
  | { status: 'done'; fileName: string; count: number; ignoredColumns: Array<string> };
