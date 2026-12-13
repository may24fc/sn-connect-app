/** Types for `docx-extract-worker.cjs`, used by unit tests that call its functions directly. */

export interface DocxPackageLimits {
  maxEntries: number;
  /** Inflated bytes of any one entry. */
  maxEntryBytes: number;
  /** Inflated bytes of all entries together. */
  maxTotalBytes: number;
}

export type DocxPackageProblem =
  | 'not_a_zip'
  | 'too_many_entries'
  | 'entry_too_large'
  | 'package_too_large'
  | 'corrupt_entry'
  | 'missing_parts';

export type WorkerResult =
  | { ok: true; text: string; truncated: boolean }
  | { ok: false; reason: DocxPackageProblem | 'extraction_failed' };

export function countCentralDirectoryRecords(bytes: Uint8Array): number;
export function checkDocxPackage(
  bytes: Uint8Array,
  limits: DocxPackageLimits
): Promise<DocxPackageProblem | null>;
export function normalizeExtractedText(text: string): string;
export function extractDocx(
  bytes: Uint8Array,
  options: { packageLimits: DocxPackageLimits; maxTextLength: number }
): Promise<WorkerResult>;
