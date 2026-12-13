import 'server-only';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { type ResourceLimits, Worker } from 'node:worker_threads';
import { logEvent } from '@/lib/observability/logger';

/**
 * Text extraction for untrusted .docx files. Every caller that reads a Word file uses this.
 *
 * mammoth parses the package's XML with xmldom in memory. A few KiB of compressed XML can need
 * gigabytes of heap, and one element with many attributes costs quadratic CPU, so no byte or tag
 * budget can bound the parse. The package check and the parse therefore run in
 * `docx-extract-worker.cjs` on a `worker_threads` Worker with a heap cap and a deadline after
 * which the worker is terminated. The package check still runs first inside the worker: worker
 * heap limits do not cap ArrayBuffers, which is where inflated ZIP data lives.
 */

const MIB = 1024 * 1024;

export interface DocxPackageLimits {
  maxEntries: number;
  /** Inflated bytes of any one entry. */
  maxEntryBytes: number;
  /** Inflated bytes of all entries together. */
  maxTotalBytes: number;
}

export const DOCX_PACKAGE_LIMITS: DocxPackageLimits = {
  maxEntries: 1_000,
  maxEntryBytes: 20 * MIB,
  maxTotalBytes: 50 * MIB,
};

export type DocxPackageProblem =
  | 'not_a_zip'
  | 'too_many_entries'
  | 'entry_too_large'
  | 'package_too_large'
  | 'corrupt_entry'
  | 'missing_parts';

/** Out of memory, past the deadline, crashed or exited: one code, never the underlying error. */
export type DocxExtractionFailure = DocxPackageProblem | 'extraction_failed';

export type DocxExtractionResult =
  | {
      ok: true;
      text: string;
      /** The text was longer than `maxTextLength` and was cut there. */
      truncated: boolean;
    }
  | { ok: false; reason: DocxExtractionFailure };

export const DOCX_EXTRACTION_TIMEOUT_MS = 20_000;
export const MAX_DOCX_TEXT_LENGTH = 2_000_000;
export const DOCX_WORKER_RESOURCE_LIMITS: ResourceLimits = {
  maxOldGenerationSizeMb: 512,
  maxYoungGenerationSizeMb: 16,
};
/** Workers running at once in this process; later calls wait (inside their own deadline). */
export const MAX_CONCURRENT_DOCX_WORKERS = 2;

export interface DocxExtractionOptions {
  /** Ceiling for the whole call, including any wait for a worker slot. */
  timeoutMs?: number;
  resourceLimits?: ResourceLimits;
  packageLimits?: DocxPackageLimits;
  maxTextLength?: number;
}

/** Why the worker failed; logged as a fixed code so failures are observable without content. */
type WorkerFailureCause =
  | 'worker_missing'
  | 'timeout'
  | 'out_of_memory'
  | 'worker_error'
  | 'worker_exit'
  | 'bad_message';

const WORKER_FILE = 'docx-extract-worker.cjs';

/**
 * Where the worker file is at runtime. It is not bundled: next.config.ts traces it into every
 * function that uses this module, keeping its source path. `next start` and Vercel run with the
 * app directory as cwd; tests run from the repository root.
 */
const WORKER_CANDIDATES = [
  path.join(process.cwd(), 'src', 'lib', 'docx', WORKER_FILE),
  path.join(process.cwd(), 'apps', 'web', 'src', 'lib', 'docx', WORKER_FILE),
];

let resolvedWorkerPath: string | null | undefined;

function workerPath(): string | null {
  if (resolvedWorkerPath === undefined) {
    resolvedWorkerPath = WORKER_CANDIDATES.find((candidate) => existsSync(candidate)) ?? null;
  }
  return resolvedWorkerPath;
}

/**
 * The worker loads mammoth and jszip from node_modules itself. Both are `serverExternalPackages`,
 * so these calls compile to plain `require` references that output file tracing follows, which
 * ships both packages and their dependencies with every function that imports this module.
 */
function referenceWorkerPackages(): void {
  require.resolve('mammoth');
  require.resolve('jszip');
}

// ── Concurrency gate ──

let running = 0;
const waiting: Array<() => void> = [];

/** Resolves to a release function, or `null` if no slot freed up before `deadlineAt`. */
function acquireSlot(deadlineAt: number): Promise<(() => void) | null> {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    running -= 1;
    waiting.shift()?.();
  };
  if (running < MAX_CONCURRENT_DOCX_WORKERS) {
    running += 1;
    return Promise.resolve(release);
  }
  return new Promise((resolve) => {
    const grant = () => {
      clearTimeout(timer);
      running += 1;
      resolve(release);
    };
    const timer = setTimeout(
      () => {
        const index = waiting.indexOf(grant);
        if (index >= 0) waiting.splice(index, 1);
        resolve(null);
      },
      Math.max(0, deadlineAt - Date.now())
    );
    waiting.push(grant);
  });
}

// ── Worker ──

const PACKAGE_PROBLEMS: ReadonlyArray<string> = [
  'not_a_zip',
  'too_many_entries',
  'entry_too_large',
  'package_too_large',
  'corrupt_entry',
  'missing_parts',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseWorkerMessage(message: unknown, maxTextLength: number): DocxExtractionResult | null {
  if (!isRecord(message)) return null;
  if (message.ok === true) {
    if (typeof message.text !== 'string' || typeof message.truncated !== 'boolean') return null;
    if (message.text.length > maxTextLength) return null;
    return { ok: true, text: message.text, truncated: message.truncated };
  }
  if (message.ok === false && typeof message.reason === 'string') {
    if (message.reason === 'extraction_failed') return { ok: false, reason: 'extraction_failed' };
    if (PACKAGE_PROBLEMS.includes(message.reason)) {
      return { ok: false, reason: message.reason as DocxPackageProblem };
    }
  }
  return null;
}

function runWorker(
  file: string,
  bytes: Uint8Array,
  deadlineAt: number,
  options: Required<Omit<DocxExtractionOptions, 'timeoutMs'>>
): Promise<DocxExtractionResult | WorkerFailureCause> {
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(file, {
      workerData: {
        task: 'docx-extract',
        bytes,
        packageLimits: options.packageLimits,
        maxTextLength: options.maxTextLength,
      },
      resourceLimits: options.resourceLimits,
      // Captured and discarded: nothing the worker prints (a stack can quote document text)
      // reaches the logs.
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();

    const settle = (outcome: DocxExtractionResult | WorkerFailureCause) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Wait for the thread to stop so its heap is released before the next file starts.
      worker.terminate().then(
        () => resolve(outcome),
        () => resolve(outcome)
      );
    };
    const timer = setTimeout(() => settle('timeout'), Math.max(0, deadlineAt - Date.now()));

    worker.on('message', (message: unknown) => {
      settle(parseWorkerMessage(message, options.maxTextLength) ?? 'bad_message');
    });
    worker.on('error', (error: unknown) => {
      const code = isRecord(error) ? error.code : undefined;
      settle(code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'out_of_memory' : 'worker_error');
    });
    worker.on('exit', () => settle('worker_exit'));
  });
}

/**
 * Checks the .docx package and extracts its raw text, isolated in a Worker. Never throws.
 * Package problems keep their own code (callers word them differently); every other failure
 * is `extraction_failed`.
 */
export async function extractDocxText(
  bytes: Uint8Array,
  options: DocxExtractionOptions = {}
): Promise<DocxExtractionResult> {
  const deadlineAt = Date.now() + (options.timeoutMs ?? DOCX_EXTRACTION_TIMEOUT_MS);
  const fail = (cause: WorkerFailureCause): DocxExtractionResult => {
    logEvent('warn', 'docx_extraction_failed', { cause });
    return { ok: false, reason: 'extraction_failed' };
  };

  const file = workerPath();
  if (!file) return fail('worker_missing');
  try {
    referenceWorkerPackages();
  } catch {
    return fail('worker_missing');
  }

  const release = await acquireSlot(deadlineAt);
  if (!release) return fail('timeout');
  try {
    const outcome = await runWorker(file, bytes, deadlineAt, {
      resourceLimits: options.resourceLimits ?? DOCX_WORKER_RESOURCE_LIMITS,
      packageLimits: options.packageLimits ?? DOCX_PACKAGE_LIMITS,
      maxTextLength: options.maxTextLength ?? MAX_DOCX_TEXT_LENGTH,
    });
    return typeof outcome === 'string' ? fail(outcome) : outcome;
  } catch {
    return fail('worker_error');
  } finally {
    release();
  }
}
