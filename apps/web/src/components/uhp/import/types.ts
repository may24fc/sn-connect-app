import type { UhpImportReviewRow } from '@/lib/uhp-import-client';

/**
 * queued → reading → done | empty | failed (Retry) | rejected. A file is rejected by the drop
 * zone, the browser checks, or the server refusing it (a 4xx such as an empty image); a
 * rejected file is never retried and never locks the source tabs.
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
