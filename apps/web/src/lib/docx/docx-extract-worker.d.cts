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
  | {
      ok: false;
      reason:
        | DocxPackageProblem
        | 'extraction_failed'
        | 'worker_unavailable'
        | 'heap_uncapped'
        | 'out_of_memory'
        | 'worker_crashed';
    };

/** The parse Worker's heap, in MiB: its `resourceLimits`. */
export interface DocxHeapLimits {
  maxOldGenerationSizeMb: number;
  maxYoungGenerationSizeMb: number;
}

/** First argument the host forks the module with; the module runs a task only when given it. */
export const CHILD_ROLE: 'docx-extract-child';

/** How the child exits when it sends no result. */
export const EXIT_CODES: { deadline: 70; parentGone: 71; wrongParent: 72 };

/**
 * Fail closed: true unless both limits and `heapSizeLimitBytes` are finite and positive and the
 * heap is at most old + 2 x young MiB.
 */
export function heapUncapped(limits: unknown, heapSizeLimitBytes: unknown): boolean;

/** Records JSZip will read from the outer directory (stops past `limit`); -1 if none or zip64. */
export function countCentralDirectoryRecords(bytes: Uint8Array, limit?: number): number;
export function checkDocxPackage(
  bytes: Uint8Array,
  limits: DocxPackageLimits
): Promise<DocxPackageProblem | null>;
export function normalizeExtractedText(text: string): string;
export function extractDocx(
  bytes: Uint8Array,
  options: { packageLimits: DocxPackageLimits; maxTextLength: number }
): Promise<WorkerResult>;
