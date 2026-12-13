import 'server-only';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { type ResourceLimits, Worker, type WorkerOptions } from 'node:worker_threads';
import { logEvent } from '@/lib/observability/logger';

/**
 * Text extraction for untrusted .docx files. Every caller that reads a Word file uses this.
 *
 * mammoth parses the package's XML with xmldom in memory. A few KiB of compressed XML can need
 * gigabytes of heap, and one element with many attributes costs quadratic CPU, so no byte or tag
 * budget can bound the parse. The package check and the parse therefore run in
 * `docx-extract-worker.cjs` on a `worker_threads` Worker with a heap limit and a deadline after
 * which the worker is terminated. The package check still runs first inside the worker: worker
 * heap limits do not cap ArrayBuffers, which is where inflated ZIP data lives.
 *
 * Admission keeps the host's memory bounded: one worker per process, and a FIFO queue of at most
 * `MAX_QUEUED_DOCX_JOBS` waiting files holding at most `MAX_QUEUED_DOCX_BYTES` of input. Past
 * either cap a call is refused at once as `unavailable`. Deadlines use the monotonic clock.
 * A file only starts if a minimum run window is left before its deadline, so a file that waited
 * most of its budget is not started only to be cut off and blamed for it.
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

/**
 * `unreadable`: the document's fault (package check, parse error, out of memory, past the
 * deadline while running); the same bytes will fail again. `unavailable`: not the document's
 * fault (queue full or expired, too little time left to start, worker file or packages missing,
 * worker failed to start or died for another reason); worth retrying later.
 */
export type DocxExtractionResult =
  | {
      ok: true;
      text: string;
      /** The text was longer than `maxTextLength` and was cut there. */
      truncated: boolean;
    }
  | { ok: false; kind: 'unreadable'; reason: DocxPackageProblem | 'extraction_failed' }
  | { ok: false; kind: 'unavailable' };

export const DOCX_EXTRACTION_TIMEOUT_MS = 20_000;
export const MAX_DOCX_TEXT_LENGTH = 2_000_000;
/**
 * 256 MiB of old generation still parses an 8 MiB document.xml, which already yields more than
 * `MAX_DOCX_TEXT_LENGTH` of text, and keeps the measured peak of a server process under load
 * within its memory with a 1.5x margin (docs/apps/web/api/ai.md, "Reading a .docx").
 */
export const DOCX_WORKER_RESOURCE_LIMITS: ResourceLimits = {
  maxOldGenerationSizeMb: 256,
  maxYoungGenerationSizeMb: 16,
};
/**
 * Least time a file must have left when it is granted the worker: 5 s, or half the caller's
 * timeout when that is shorter. With less left the file is not started and the call is
 * `unavailable`, because a cut-off there would say nothing about the file.
 */
export const MIN_DOCX_RUN_WINDOW_MS = 5_000;
const MIN_DOCX_RUN_WINDOW_SHARE = 0.5;
/** Workers running at once in this process. */
export const MAX_CONCURRENT_DOCX_WORKERS = 1;
/** Files waiting for the worker, and the input bytes they hold. */
export const MAX_QUEUED_DOCX_JOBS = 4;
export const MAX_QUEUED_DOCX_BYTES = 40 * MIB;

export interface DocxExtractionOptions {
  /** Ceiling for the whole call, including the wait in the queue. */
  timeoutMs?: number;
  resourceLimits?: ResourceLimits;
  packageLimits?: DocxPackageLimits;
  maxTextLength?: number;
  /**
   * Hand the input's memory to the worker instead of copying it. The caller's `bytes` are
   * unusable afterwards. Only applies when `bytes` spans its whole ArrayBuffer.
   */
  transfer?: boolean;
}

/** Why a call failed; logged as a fixed code so failures are observable without content. */
type FailureCause =
  | 'queue_full'
  | 'queue_expired'
  | 'no_time_left'
  | 'worker_missing'
  | 'spawn_failed'
  | 'start_timeout'
  | 'worker_unavailable'
  | 'bad_message'
  | 'timeout'
  | 'late_result'
  | 'out_of_memory'
  | 'worker_crashed'
  | 'parse_failed';

/**
 * Only these say something about the document: it ran past its deadline, ran out of heap, or the
 * parser rejected it. Every other cause, including a worker that dies for any other reason after
 * starting, is the host's and so `unavailable`.
 */
const UNREADABLE_CAUSES: ReadonlyArray<FailureCause> = [
  'timeout',
  'late_result',
  'out_of_memory',
  'parse_failed',
];

const WORKER_FILE = 'docx-extract-worker.cjs';

/**
 * Where the worker file is at runtime. It is not bundled: next.config.ts traces it into every
 * function that uses this module, keeping its source path. `next start` and Vercel run with the
 * app directory as cwd; tests run from the repository root.
 */
function findWorkerFile(): string | null {
  return (
    [
      path.join(process.cwd(), 'src', 'lib', 'docx', WORKER_FILE),
      path.join(process.cwd(), 'apps', 'web', 'src', 'lib', 'docx', WORKER_FILE),
    ].find((candidate) => existsSync(candidate)) ?? null
  );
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

type Outcome = DocxExtractionResult | FailureCause;

function parseWorkerMessage(message: unknown, maxTextLength: number): Outcome {
  if (!isRecord(message)) return 'bad_message';
  if (message.ok === true) {
    if (typeof message.text !== 'string' || typeof message.truncated !== 'boolean') {
      return 'bad_message';
    }
    if (message.text.length > maxTextLength) return 'bad_message';
    return { ok: true, text: message.text, truncated: message.truncated };
  }
  if (message.ok === false && typeof message.reason === 'string') {
    if (message.reason === 'extraction_failed') return 'parse_failed';
    if (message.reason === 'worker_unavailable') return 'worker_unavailable';
    if (PACKAGE_PROBLEMS.includes(message.reason)) {
      return { ok: false, kind: 'unreadable', reason: message.reason as DocxPackageProblem };
    }
  }
  return 'bad_message';
}

export interface DocxExtractorConfig {
  maxConcurrent: number;
  maxQueued: number;
  maxQueuedBytes: number;
  /** Monotonic milliseconds. */
  clock: () => number;
  findWorkerFile: () => string | null;
  spawn: (file: string, options: WorkerOptions) => Worker;
}

interface Job {
  /** Dropped once handed to the worker or refused, so the host does not keep it alive. */
  bytes: Uint8Array | null;
  size: number;
  deadlineAt: number;
  /** Least time that must be left before `deadlineAt` for the worker to start. */
  minRunMs: number;
  options: DocxExtractionOptions;
  resolve: (result: DocxExtractionResult) => void;
  queueTimer?: ReturnType<typeof setTimeout>;
}

/**
 * One admission queue and worker pool. The app uses a single instance (`extractDocxText`); tests
 * build their own with small limits, a controlled clock or an instrumented `spawn`.
 */
export function createDocxExtractor(overrides: Partial<DocxExtractorConfig> = {}) {
  const config: DocxExtractorConfig = {
    maxConcurrent: MAX_CONCURRENT_DOCX_WORKERS,
    maxQueued: MAX_QUEUED_DOCX_JOBS,
    maxQueuedBytes: MAX_QUEUED_DOCX_BYTES,
    clock: () => performance.now(),
    findWorkerFile,
    spawn: (file, options) => new Worker(file, options),
    ...overrides,
  };
  let running = 0;
  let queuedBytes = 0;
  const queue: Array<Job> = [];

  function finish(job: Job, outcome: Outcome) {
    running -= 1;
    job.bytes = null;
    if (typeof outcome === 'string') {
      logEvent('warn', 'docx_extraction_failed', { cause: outcome });
      job.resolve(
        UNREADABLE_CAUSES.includes(outcome)
          ? { ok: false, kind: 'unreadable', reason: 'extraction_failed' }
          : { ok: false, kind: 'unavailable' }
      );
    } else {
      job.resolve(outcome);
    }
    pump();
  }

  function pump() {
    while (running < config.maxConcurrent && queue.length > 0) {
      const job = queue.shift() as Job;
      clearTimeout(job.queueTimer);
      queuedBytes -= job.size;
      start(job);
    }
  }

  /** The worker file to start a granted job with, or why it cannot start. */
  function prepareStart(job: Job): { file: string } | { cause: FailureCause } {
    const timeLeft = () => job.deadlineAt - config.clock();
    // At grant: a job whose deadline passed while it waited (even if its queue timer has not fired
    // yet) never starts, nor does one left with less than its minimum run window.
    if (timeLeft() <= 0) return { cause: 'queue_expired' };
    if (timeLeft() < job.minRunMs) return { cause: 'no_time_left' };

    const file = config.findWorkerFile();
    if (!file) return { cause: 'worker_missing' };
    try {
      referenceWorkerPackages();
    } catch {
      return { cause: 'worker_missing' };
    }
    // Again immediately before the Worker exists: finding the file and packages is file I/O.
    if (timeLeft() < job.minRunMs) return { cause: 'no_time_left' };
    return { file };
  }

  /** Takes the slot; it is released only by `finish`, after the worker has exited. */
  function start(job: Job) {
    running += 1;
    const ready = prepareStart(job);
    if ('cause' in ready) return finish(job, ready.cause);
    const { file } = ready;

    const bytes = job.bytes as Uint8Array;
    const { options } = job;
    const maxTextLength = options.maxTextLength ?? MAX_DOCX_TEXT_LENGTH;
    const transferable =
      options.transfer === true &&
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength;

    let worker: Worker;
    try {
      worker = config.spawn(file, {
        workerData: {
          task: 'docx-extract',
          bytes,
          packageLimits: options.packageLimits ?? DOCX_PACKAGE_LIMITS,
          maxTextLength,
        },
        transferList: transferable ? [bytes.buffer as ArrayBuffer] : undefined,
        resourceLimits: options.resourceLimits ?? DOCX_WORKER_RESOURCE_LIMITS,
        // Captured and discarded: nothing the worker prints (a stack can quote document text)
        // reaches the logs.
        stdout: true,
        stderr: true,
      });
    } catch {
      return finish(job, 'spawn_failed');
    }
    job.bytes = null;
    worker.stdout.resume();
    worker.stderr.resume();

    let online = false;
    let outcome: Outcome | null = null;
    const conclude = (value: Outcome) => {
      if (outcome !== null) return;
      outcome = value;
      clearTimeout(deadlineTimer);
      void worker.terminate().catch(() => undefined);
    };
    // Past the deadline before the worker even started running is the host's fault, not the file's.
    const deadlineTimer = setTimeout(
      () => conclude(online ? 'timeout' : 'start_timeout'),
      Math.max(0, job.deadlineAt - config.clock())
    );

    worker.on('online', () => {
      online = true;
    });
    worker.on('message', (message: unknown) => {
      // A result that arrives after the deadline is not used, even if its timer is late.
      conclude(
        config.clock() > job.deadlineAt ? 'late_result' : parseWorkerMessage(message, maxTextLength)
      );
    });
    worker.on('error', (error: unknown) => {
      const code = isRecord(error) ? error.code : undefined;
      if (code === 'ERR_WORKER_OUT_OF_MEMORY') conclude('out_of_memory');
      else conclude(online ? 'worker_crashed' : 'spawn_failed');
    });
    worker.on('exit', () => {
      clearTimeout(deadlineTimer);
      finish(job, outcome ?? (online ? 'worker_crashed' : 'spawn_failed'));
    });
  }

  function extract(
    bytes: Uint8Array,
    options: DocxExtractionOptions = {}
  ): Promise<DocxExtractionResult> {
    return new Promise((resolve) => {
      const timeoutMs = options.timeoutMs ?? DOCX_EXTRACTION_TIMEOUT_MS;
      const job: Job = {
        bytes,
        size: bytes.byteLength,
        deadlineAt: config.clock() + timeoutMs,
        minRunMs: Math.min(MIN_DOCX_RUN_WINDOW_MS, timeoutMs * MIN_DOCX_RUN_WINDOW_SHARE),
        options,
        resolve,
      };
      if (running < config.maxConcurrent && queue.length === 0) {
        start(job);
        return;
      }
      if (queue.length >= config.maxQueued || queuedBytes + job.size > config.maxQueuedBytes) {
        job.bytes = null;
        logEvent('warn', 'docx_extraction_failed', { cause: 'queue_full' });
        resolve({ ok: false, kind: 'unavailable' });
        return;
      }
      queue.push(job);
      queuedBytes += job.size;
      // Waiting past the point where the minimum run window is left would be pointless.
      job.queueTimer = setTimeout(
        () => {
          const index = queue.indexOf(job);
          if (index < 0) return;
          queue.splice(index, 1);
          queuedBytes -= job.size;
          job.bytes = null;
          logEvent('warn', 'docx_extraction_failed', { cause: 'queue_expired' });
          resolve({ ok: false, kind: 'unavailable' });
        },
        Math.max(0, job.deadlineAt - job.minRunMs - config.clock())
      );
    });
  }

  return {
    extract,
    /** For tests and diagnostics: current admission state. */
    stats: () => ({ running, queued: queue.length, queuedBytes }),
  };
}

const defaultExtractor = createDocxExtractor();

/**
 * Checks the .docx package and extracts its raw text, isolated in a Worker. Never throws.
 */
export function extractDocxText(
  bytes: Uint8Array,
  options: DocxExtractionOptions = {}
): Promise<DocxExtractionResult> {
  return defaultExtractor.extract(bytes, options);
}
