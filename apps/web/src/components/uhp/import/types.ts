import type { UhpImportReviewRow } from '@/lib/uhp-import-client';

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

/** A review row (state rules in `@/lib/uhp-import-client`) plus its screenshot. */
export type UhpImportRow = UhpImportReviewRow & {
  fileId: string;
  order: number;
  previewUrl: string;
};
