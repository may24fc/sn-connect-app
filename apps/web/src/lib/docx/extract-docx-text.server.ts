import 'server-only';
import { type ChildProcess, type ForkOptions, fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { logEvent } from '@/lib/observability/logger';

/**
 * Text extraction for untrusted .docx files. Every caller that reads a Word file uses this.
 *
 * mammoth parses the package's XML with xmldom in memory. A few KiB of compressed XML can need
 * gigabytes of heap, and one element with many attributes costs quadratic CPU, so no byte or tag
 * budget can bound the parse. The package check and the parse therefore run in a Worker thread
 * with `resourceLimits`, inside a child process (`docx-extract-worker.cjs`) that is killed at a
 * deadline. The child is started clean, with no command-line flags and a minimal environment:
 * V8's heap flags are process-wide and override a Worker's limits, and `next dev` (or
 * NODE_OPTIONS) sets them in this process. When the Worker runs out of heap only it dies, and the
 * child reports that; any other way the child ends without a result is not blamed on the file.
 * The package check still runs first: heap limits do not cap ArrayBuffers, which is where
 * inflated ZIP data lives.
 *
 * What is left to the host: the child's own memory and core dumps are bounded only by the
 * process's operating-system limits (container memory, ulimit), which are deployment policy.
 *
 * Admission keeps the host's memory bounded: one child per process, and a FIFO queue of at most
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
 * child failed to start in time or died for another reason, heap limits not in force, the caller
 * aborted); worth retrying later.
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
/** The parse Worker's heap in MiB: its `resourceLimits`. */
export interface DocxHeapLimits {
  maxOldGenerationSizeMb: number;
  maxYoungGenerationSizeMb: number;
}

/**
 * 256 MiB of old generation still parses an 8 MiB document.xml, which already yields more than
 * `MAX_DOCX_TEXT_LENGTH` of text, and keeps the measured peak of a server process under load
 * within its memory with a 1.5x margin (docs/apps/web/api/ai.md, "Reading a .docx"). V8 sizes
 * this at 280 MiB (old + 1.5 x young).
 */
export const DOCX_HEAP_LIMITS: DocxHeapLimits = {
  maxOldGenerationSizeMb: 256,
  maxYoungGenerationSizeMb: 16,
};
/**
 * Least time a file must have left when it is granted the child: 5 s, or half the caller's
 * timeout when that is shorter. With less left the file is not started and the call is
 * `unavailable`, because a cut-off there would say nothing about the file.
 */
export const MIN_DOCX_RUN_WINDOW_MS = 5_000;
const MIN_DOCX_RUN_WINDOW_SHARE = 0.5;
/** Child processes running at once per server process. */
export const MAX_CONCURRENT_DOCX_WORKERS = 1;
/** Files waiting for the child, and the input bytes they hold. */
export const MAX_QUEUED_DOCX_JOBS = 4;
export const MAX_QUEUED_DOCX_BYTES = 40 * MIB;

export interface DocxExtractionOptions {
  /** Ceiling for the whole call, including the wait in the queue. */
  timeoutMs?: number;
  /** Either limit left out takes its `DOCX_HEAP_LIMITS` value; an invalid one fails closed. */
  heapLimits?: Partial<DocxHeapLimits>;
  packageLimits?: DocxPackageLimits;
  maxTextLength?: number;
  /**
   * Release the input's memory once it is sent to the child, instead of keeping it until the
   * call ends. The caller's `bytes` are unusable afterwards. Only applies when `bytes` spans its
   * whole ArrayBuffer.
   */
  transfer?: boolean;
  /**
   * Ends the call as `unavailable` when aborted (the client went away): a queued file is removed,
   * a running child is killed.
   */
  signal?: AbortSignal;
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
  | 'heap_uncapped'
  | 'bad_message'
  | 'timeout'
  | 'late_result'
  | 'out_of_memory'
  | 'worker_crashed'
  | 'parse_failed'
  | 'aborted';

/**
 * Only these say something about the document: it ran past its deadline, ran out of heap, or the
 * parser rejected it. Every other cause, including a child that dies for any other reason after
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
 * The child loads mammoth and jszip from node_modules itself. Both are `serverExternalPackages`,
 * so these calls compile to plain `require` references that output file tracing follows, which
 * ships both packages and their dependencies with every function that imports this module.
 */
function referenceWorkerPackages(): void {
  require.resolve('mammoth');
  require.resolve('jszip');
}

/** The first argument the child module runs a task for (`CHILD_ROLE` in the worker file). */
const CHILD_ROLE = 'docx-extract-child';
/** The child ends itself this long after the host's deadline, if the host has not killed it. */
const CHILD_DEADLINE_GRACE_MS = 2_000;
/** After sending its result the child exits by itself; past this it is killed. */
const CHILD_EXIT_GRACE_MS = 1_000;

/**
 * Both limits, each left out taking its default. Null (fail closed) unless both are positive
 * integers (`resourceLimits` takes whole MiB).
 */
function resolveHeapLimits(limits: Partial<DocxHeapLimits> | undefined): DocxHeapLimits | null {
  const old = limits?.maxOldGenerationSizeMb ?? DOCX_HEAP_LIMITS.maxOldGenerationSizeMb;
  const young = limits?.maxYoungGenerationSizeMb ?? DOCX_HEAP_LIMITS.maxYoungGenerationSizeMb;
  if (!(Number.isInteger(old) && old > 0)) return null;
  if (!(Number.isInteger(young) && young > 0)) return null;
  return { maxOldGenerationSizeMb: old, maxYoungGenerationSizeMb: young };
}

/**
 * The only variables the child gets, matched case-insensitively (Windows variable names are).
 * Node, jszip and mammoth need none of the app's: SYSTEMROOT lets Windows load its system
 * libraries (networking for the IPC pipe, the crypto provider), and the temp-directory variables
 * keep `os.tmpdir()` where the host has it. Everything else stays out: app secrets, and every
 * NODE_* variable (NODE_OPTIONS can carry heap flags and `--require` preloads in any casing).
 * Windows still adds its own defaults (PATH, USERPROFILE and the like) to any child.
 */
const CHILD_ENV_ALLOWLIST: ReadonlySet<string> = new Set(['SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR']);

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && CHILD_ENV_ALLOWLIST.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

/** Releases an ArrayBuffer's memory now: moving it leaves the original detached. */
function detach(buffer: ArrayBuffer): void {
  structuredClone(buffer, { transfer: [buffer] });
}

const PACKAGE_PROBLEMS: ReadonlyArray<string> = [
  'not_a_zip',
  'too_many_entries',
  'entry_too_large',
  'package_too_large',
  'corrupt_entry',
  'missing_parts',
];

/**
 * Causes the child reports itself: the host's state (missing packages, an uncapped heap, the
 * Worker dying for another reason) or the Worker running out of heap on the document.
 */
const CHILD_CAUSES: ReadonlyArray<FailureCause> = [
  'worker_unavailable',
  'heap_uncapped',
  'worker_crashed',
  'out_of_memory',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

type Outcome = DocxExtractionResult | FailureCause;

/** A `{ type: 'result' }` message from the child. */
function parseResult(message: Record<string, unknown>, maxTextLength: number): Outcome {
  if (message.ok === true) {
    if (typeof message.text !== 'string' || typeof message.truncated !== 'boolean') {
      return 'bad_message';
    }
    if (message.text.length > maxTextLength) return 'bad_message';
    return { ok: true, text: message.text, truncated: message.truncated };
  }
  if (message.ok === false && typeof message.reason === 'string') {
    if (message.reason === 'extraction_failed') return 'parse_failed';
    const childCause = CHILD_CAUSES.find((cause) => cause === message.reason);
    if (childCause) return childCause;
    if (PACKAGE_PROBLEMS.includes(message.reason)) {
      return { ok: false, kind: 'unreadable', reason: message.reason as DocxPackageProblem };
    }
  }
  return 'bad_message';
}

/** What a message from the child means: it is `ready` for the task, or the call's outcome. */
function readMessage(message: unknown, ready: boolean, maxTextLength: number): Outcome | 'ready' {
  if (!isRecord(message)) return 'bad_message';
  if (message.type === 'ready') return ready ? 'bad_message' : 'ready';
  if (message.type !== 'result') return 'bad_message';
  const parsed = parseResult(message, maxTextLength);
  // Text before the task was sent can't be this file's.
  if (!ready && typeof parsed !== 'string' && parsed.ok) return 'bad_message';
  return parsed;
}

export interface DocxExtractorConfig {
  maxConcurrent: number;
  maxQueued: number;
  maxQueuedBytes: number;
  /** Monotonic milliseconds. */
  clock: () => number;
  findWorkerFile: () => string | null;
  spawn: (file: string, args: ReadonlyArray<string>, options: ForkOptions) => ChildProcess;
}

interface Job {
  /** Dropped once handed to the child or refused, so the host does not keep it alive. */
  bytes: Uint8Array | null;
  size: number;
  deadlineAt: number;
  /** Least time that must be left before `deadlineAt` for the child to start. */
  minRunMs: number;
  options: DocxExtractionOptions;
  resolve: (result: DocxExtractionResult) => void;
  queueTimer?: ReturnType<typeof setTimeout>;
  /** Set while the child runs: ends the call as `aborted` and kills the child. */
  cancel?: (() => void) | undefined;
}

/**
 * One admission queue and child slot. The app uses a single instance (`extractDocxText`); tests
 * build their own with small limits, a controlled clock or an instrumented `spawn`.
 */
export function createDocxExtractor(overrides: Partial<DocxExtractorConfig> = {}) {
  const config: DocxExtractorConfig = {
    maxConcurrent: MAX_CONCURRENT_DOCX_WORKERS,
    maxQueued: MAX_QUEUED_DOCX_JOBS,
    maxQueuedBytes: MAX_QUEUED_DOCX_BYTES,
    clock: () => performance.now(),
    findWorkerFile,
    spawn: (file, args, options) => fork(file, [...args], options),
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
    // Again immediately before the child starts: finding the file and packages is file I/O.
    if (timeLeft() < job.minRunMs) return { cause: 'no_time_left' };
    return { file };
  }

  /** Takes the slot; it is released only by `finish`, after the child has exited. */
  function start(job: Job) {
    running += 1;
    const ready = prepareStart(job);
    if ('cause' in ready) return finish(job, ready.cause);
    // Fail closed before anything starts: the child's heap must be bounded by valid limits.
    const heapLimits = resolveHeapLimits(job.options.heapLimits);
    if (!heapLimits) return finish(job, 'heap_uncapped');
    launch(job, ready.file, heapLimits);
  }

  function launch(job: Job, file: string, heapLimits: DocxHeapLimits) {
    const deadlineIn = Math.max(0, job.deadlineAt - config.clock());
    let child: ChildProcess;
    try {
      child = config.spawn(
        file,
        [
          CHILD_ROLE,
          // The child does no work unless this process is its parent.
          String(process.pid),
          String(Math.ceil(deadlineIn + CHILD_DEADLINE_GRACE_MS)),
          String(heapLimits.maxOldGenerationSizeMb),
          String(heapLimits.maxYoungGenerationSizeMb),
        ],
        {
          // No flags of this process (heap sizes, preloads, inspector) reach the child.
          execArgv: [],
          // The app's ProcessEnv type requires NODE_ENV; the child deliberately has none.
          env: childEnv() as NodeJS.ProcessEnv,
          serialization: 'advanced',
          // The child writes nothing anyone reads: a crash's output can quote document text.
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        }
      );
    } catch {
      return finish(job, 'spawn_failed');
    }
    watch(job, child, deadlineIn);
  }

  /** Sends the task once the child is ready; the input leaves this process with it. */
  function sendTask(job: Job, child: ChildProcess, maxTextLength: number, onError: () => void) {
    const bytes = job.bytes as Uint8Array;
    const { options } = job;
    // `send` serializes synchronously, so a transferred input can be released right after it.
    child.send(
      {
        bytes,
        packageLimits: options.packageLimits ?? DOCX_PACKAGE_LIMITS,
        maxTextLength,
      },
      (error) => {
        if (error) onError();
      }
    );
    job.bytes = null;
    const transferable =
      options.transfer === true &&
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength;
    if (transferable) detach(bytes.buffer as ArrayBuffer);
  }

  /**
   * Follows one child to its exit. The child says `ready` once its Worker has checked its heap and
   * loaded the packages; only then is the task sent. A deadline before `ready` is the host's
   * fault (`start_timeout`), after it the file's (`timeout`). A result lets the child exit by
   * itself; every other outcome kills it (SIGKILL) at once. The slot is released on `close`, after
   * the process has exited, or on a spawn error, when there is no process to wait for.
   */
  function watch(job: Job, child: ChildProcess, deadlineIn: number) {
    const maxTextLength = job.options.maxTextLength ?? MAX_DOCX_TEXT_LENGTH;
    let spawned = false;
    let ready = false;
    let outcome: Outcome | null = null;
    let finished = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const conclude = (value: Outcome, letExit = false) => {
      if (outcome !== null) return;
      outcome = value;
      clearTimeout(deadlineTimer);
      if (letExit) killTimer = setTimeout(() => child.kill('SIGKILL'), CHILD_EXIT_GRACE_MS);
      else child.kill('SIGKILL');
    };
    const done = (fallback: Outcome) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadlineTimer);
      clearTimeout(killTimer);
      job.cancel = undefined;
      finish(job, outcome ?? fallback);
    };
    const deadlineTimer = setTimeout(
      () => conclude(ready ? 'timeout' : 'start_timeout'),
      deadlineIn
    );
    job.cancel = () => conclude('aborted');

    child.on('spawn', () => {
      spawned = true;
    });
    child.on('message', (message: unknown) => {
      if (outcome !== null) return;
      const meaning = readMessage(message, ready, maxTextLength);
      if (meaning === 'ready') {
        ready = true;
        sendTask(job, child, maxTextLength, () => conclude('worker_crashed'));
        return;
      }
      // A result that arrives after the deadline is not used, even if its timer is late.
      if (config.clock() > job.deadlineAt) return conclude('late_result');
      // After a result the child exits by itself.
      conclude(meaning, meaning !== 'bad_message');
    });
    child.on('error', () => {
      conclude(spawned ? 'worker_crashed' : 'spawn_failed');
      // No process was created, so no `close` is guaranteed.
      if (child.pid === undefined) done('spawn_failed');
    });
    child.on('close', () => done(spawned ? 'worker_crashed' : 'spawn_failed'));
  }

  function extract(
    bytes: Uint8Array,
    options: DocxExtractionOptions = {}
  ): Promise<DocxExtractionResult> {
    return new Promise((resolvePromise) => {
      const { signal } = options;
      const refuse = (cause: FailureCause) => {
        logEvent('warn', 'docx_extraction_failed', { cause });
        resolvePromise({ ok: false, kind: 'unavailable' });
      };
      if (signal?.aborted) return refuse('aborted');

      const timeoutMs = options.timeoutMs ?? DOCX_EXTRACTION_TIMEOUT_MS;
      const onAbort = () => {
        const index = queue.indexOf(job);
        if (index >= 0) {
          queue.splice(index, 1);
          clearTimeout(job.queueTimer);
          queuedBytes -= job.size;
          job.bytes = null;
          signal?.removeEventListener('abort', onAbort);
          refuse('aborted');
        } else {
          job.cancel?.();
        }
      };
      const resolve = (result: DocxExtractionResult) => {
        signal?.removeEventListener('abort', onAbort);
        resolvePromise(result);
      };
      const job: Job = {
        bytes,
        size: bytes.byteLength,
        deadlineAt: config.clock() + timeoutMs,
        minRunMs: Math.min(MIN_DOCX_RUN_WINDOW_MS, timeoutMs * MIN_DOCX_RUN_WINDOW_SHARE),
        options,
        resolve,
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (running < config.maxConcurrent && queue.length === 0) {
        start(job);
        return;
      }
      if (queue.length >= config.maxQueued || queuedBytes + job.size > config.maxQueuedBytes) {
        job.bytes = null;
        signal?.removeEventListener('abort', onAbort);
        refuse('queue_full');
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
          signal?.removeEventListener('abort', onAbort);
          refuse('queue_expired');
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
 * Checks the .docx package and extracts its raw text in a heap-limited Worker inside a child
 * process. Never throws.
 */
export function extractDocxText(
  bytes: Uint8Array,
  options: DocxExtractionOptions = {}
): Promise<DocxExtractionResult> {
  return defaultExtractor.extract(bytes, options);
}
