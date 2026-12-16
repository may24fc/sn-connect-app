'use strict';

/**
 * Reads the text of an untrusted .docx: a child process, and inside it a Worker thread that parses.
 *
 * Plain CommonJS on purpose: Node loads this file at runtime from the deployed function, outside
 * the Next.js bundle. mammoth parses the XML with xmldom, whose memory and CPU cost no byte budget
 * can bound (a few KiB of compressed XML can need gigabytes, and one element with many attributes
 * is quadratic), so the parse must run where it can be capped and killed.
 *
 * Two layers, because neither is enough alone:
 * - The child process (`runChild`) is started by `extract-docx-text.server.ts` clean: no
 *   command-line flags and a minimal environment, so no V8 heap flag from the host (`next dev`'s
 *   --max-old-space-size, NODE_OPTIONS) reaches it. Those flags are process-wide and override a
 *   Worker's `resourceLimits`, which is why the Worker can't live in the host. The child is what
 *   the host kills at its deadline, and it ends itself at its own deadline or when the host is gone.
 * - The Worker (`runParser`) has `resourceLimits`. When it runs out of heap only the Worker dies,
 *   with ERR_WORKER_OUT_OF_MEMORY; the child stays healthy and reports `out_of_memory` itself,
 *   instead of the whole process aborting and the host guessing why from its exit.
 *
 * Imported directly only by unit tests; the app never loads it in-process.
 */

const CHILD_ROLE = 'docx-extract-child';
/** workerData.role of the parse Worker the child starts from this same file. */
const PARSE_ROLE = 'docx-parse';
const MIB = 1024 * 1024;

const CENTRAL_FILE_HEADER = 0x02014b50; // PK\x01\x02
const END_OF_CENTRAL_DIRECTORY = 0x06054b50; // PK\x05\x06
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

function readUint32(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)) + bytes[at + 3] * 0x1000000;
}

function readUint16(bytes, at) {
  return bytes[at] | (bytes[at + 1] << 8);
}

function lastIndexOfSignature(bytes, signature) {
  for (let i = bytes.length - 4; i >= 0; i--) {
    if (readUint32(bytes, i) === signature) return i;
  }
  return -1;
}

/**
 * Counts the central-directory records JSZip will read from the outer archive, stopping once the
 * count passes `limit`. JSZip finds the last end-of-central-directory record, then reads records
 * one after another from the directory offset for as long as the signature matches: it ignores
 * the record count and the directory size, so a directory can hold far more records than the
 * end record claims. This walks the same records by their own lengths, with bounds checks, so a
 * ZIP stored inside an entry is not counted. Returns -1 when JSZip would not find a directory,
 * or for a zip64 archive (Word does not write those at these sizes).
 */
function countCentralDirectoryRecords(bytes, limit = Number.POSITIVE_INFINITY) {
  const end = lastIndexOfSignature(bytes, END_OF_CENTRAL_DIRECTORY);
  if (end < 0 || end + 22 > bytes.length) return -1;
  const recordsOnDisk = readUint16(bytes, end + 8);
  const records = readUint16(bytes, end + 10);
  const directorySize = readUint32(bytes, end + 12);
  const directoryOffset = readUint32(bytes, end + 16);
  if (
    readUint16(bytes, end + 4) === MAX_UINT16 ||
    readUint16(bytes, end + 6) === MAX_UINT16 ||
    recordsOnDisk === MAX_UINT16 ||
    records === MAX_UINT16 ||
    directorySize === MAX_UINT32 ||
    directoryOffset === MAX_UINT32
  ) {
    return -1;
  }
  // As JSZip: a directory ending past the end record is corrupt; bytes before it (a prepended
  // stub) shift every offset.
  const extraBytes = end - (directoryOffset + directorySize);
  if (extraBytes < 0) return -1;

  let at = directoryOffset + extraBytes;
  let count = 0;
  while (at + 46 <= bytes.length && readUint32(bytes, at) === CENTRAL_FILE_HEADER) {
    count++;
    if (count > limit) return count;
    at += 46 + readUint16(bytes, at + 28) + readUint16(bytes, at + 30) + readUint16(bytes, at + 32);
  }
  return count;
}

/**
 * Inflates one entry, counting the bytes produced, and stops as soon as a budget is exceeded.
 * The output is discarded as it is counted. Overshoot is bounded by the output of one input
 * block (about 16.5 MiB at deflate's maximum ratio), not by the entry's size.
 */
function inflateWithinBudget(entry, entryLimit, totalRemaining) {
  return new Promise((resolve) => {
    let settled = false;
    let bytes = 0;
    const stream = entry.internalStream('uint8array');
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      stream.pause();
      resolve(outcome);
    };
    stream
      .on('data', (chunk) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > entryLimit) settle({ ok: false, problem: 'entry_too_large' });
        else if (bytes > totalRemaining) settle({ ok: false, problem: 'package_too_large' });
      })
      .on('error', () => settle({ ok: false, problem: 'corrupt_entry' }))
      .on('end', () => settle({ ok: true, bytes }))
      .resume();
  });
}

/**
 * Checks a .docx before mammoth sees it: at most `maxEntries` central-directory records, a
 * ZIP with `[Content_Types].xml` and `word/document.xml`, and no entry or total that inflates
 * past its budget. Returns the first problem, or `null` when none of those budgets is exceeded.
 * This bounds the inflated bytes only, not the cost of parsing the XML afterwards: that is
 * bounded by running it in a Worker with a heap cap, in a child process with a deadline.
 */
async function checkDocxPackage(bytes, limits) {
  const records = countCentralDirectoryRecords(bytes, limits.maxEntries);
  if (records < 0) return 'not_a_zip';
  if (records > limits.maxEntries) return 'too_many_entries';

  const JSZip = loadPackage('jszip');
  let zip;
  try {
    // Reads the central directory only; nothing is inflated here.
    zip = await JSZip.loadAsync(bytes);
  } catch {
    return 'not_a_zip';
  }

  const names = Object.keys(zip.files);
  if (names.length > limits.maxEntries) return 'too_many_entries';
  if (!zip.file('[Content_Types].xml') || !zip.file('word/document.xml')) return 'missing_parts';

  let total = 0;
  for (const name of names) {
    const entry = zip.files[name];
    if (!entry || entry.dir) continue;
    const outcome = await inflateWithinBudget(
      entry,
      limits.maxEntryBytes,
      limits.maxTotalBytes - total
    );
    if (!outcome.ok) return outcome.problem;
    total += outcome.bytes;
  }
  return null;
}

/** Packages are loaded once, before any input is read, so a failure here is never the file's. */
const packages = {};
function loadPackage(name) {
  if (!packages[name]) packages[name] = require(name);
  return packages[name];
}

/** Collapses Word's line endings, blank runs and repeated spaces. */
function normalizeExtractedText(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Package check, then mammoth. Resolves to `{ ok: true, text, truncated }` with `text` at most
 * `maxTextLength` characters, or `{ ok: false, reason }` with a fixed code.
 */
async function extractDocx(bytes, options) {
  const problem = await checkDocxPackage(bytes, options.packageLimits);
  if (problem) return { ok: false, reason: problem };

  const mammoth = loadPackage('mammoth');
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result = await mammoth.extractRawText({ buffer });
  const text = normalizeExtractedText(result.value);
  const truncated = text.length > options.maxTextLength;
  return { ok: true, text: truncated ? text.slice(0, options.maxTextLength) : text, truncated };
}

function isPositiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Fail closed: true unless both configured limits and the heap V8 actually gave this Worker are
 * finite and positive, and that heap is within what the limits allow. V8 sizes a Worker's heap at
 * old + 1.5 x young; this allows old + 2 x young. Anything else (a limit missing, NaN or zero, or
 * a heap flag that reached the child and overrode `resourceLimits`) means the parse would not be
 * bounded, so nothing is read.
 */
function heapUncapped(limits, heapSizeLimitBytes) {
  if (typeof limits !== 'object' || limits === null) return true;
  const old = limits.maxOldGenerationSizeMb;
  const young = limits.maxYoungGenerationSizeMb;
  if (!(isPositiveFinite(old) && isPositiveFinite(young))) return true;
  if (!isPositiveFinite(heapSizeLimitBytes)) return true;
  return heapSizeLimitBytes > (old + 2 * young) * MIB;
}

/**
 * How the child ends when no result was sent. The host only needs "no result"; the codes tell
 * tests (and anyone reading an exit status) which guard fired.
 */
const EXIT_CODES = {
  /** Its own deadline passed: the host should have killed it before. */
  deadline: 70,
  /** The IPC channel closed or the parent changed: the host is gone. */
  parentGone: 71,
  /** Started by a process other than the host named on its command line: does no work. */
  wrongParent: 72,
};

/** Without a usable deadline from the host, the child still ends within this. */
const FALLBACK_DEADLINE_MS = 30_000;
const PARENT_POLL_MS = 250;

/**
 * The parse Worker. Checks its own heap before loading any package, says it is ready once the
 * packages load, then parses the one task it is sent. Every message is `{ type, ... }`.
 */
function runParser(heapLimits) {
  const { parentPort } = require('node:worker_threads');
  const post = (result) => parentPort.postMessage({ type: 'result', result });
  const v8 = require('node:v8');
  if (heapUncapped(heapLimits, v8.getHeapStatistics().heap_size_limit)) {
    // The host's fault, not the document's: reported as unavailable.
    post({ ok: false, reason: 'heap_uncapped' });
    return;
  }
  try {
    loadPackage('jszip');
    loadPackage('mammoth');
  } catch {
    // Not the document's fault (a broken deployment): the host reports it as unavailable.
    post({ ok: false, reason: 'worker_unavailable' });
    return;
  }
  parentPort.postMessage({ type: 'ready' });
  parentPort.once('message', (task) => {
    extractDocx(task.bytes, task).then(
      post,
      // Never forward the error: its message can quote document content.
      () => post({ ok: false, reason: 'extraction_failed' })
    );
  });
}

/**
 * The child's main thread: `node docx-extract-worker.cjs <role> <host pid> <deadline ms>
 * <old MiB> <young MiB>`. It never parses, so its timers keep running whatever the Worker does.
 */
function runChild(argv) {
  const hostPid = Number(argv[3]);
  if (!(Number.isInteger(hostPid) && hostPid > 0 && process.ppid === hostPid)) {
    process.exit(EXIT_CODES.wrongParent);
  }
  const deadlineMs = Number(argv[4]);
  setTimeout(
    () => process.exit(EXIT_CODES.deadline),
    isPositiveFinite(deadlineMs) ? deadlineMs : FALLBACK_DEADLINE_MS
  );
  // On Linux a child outlives its parent unless something ends it (Windows puts it in the
  // parent's job object). Either signal is enough; both are checked.
  process.on('disconnect', () => process.exit(EXIT_CODES.parentGone));
  setInterval(() => {
    if (process.ppid !== hostPid) process.exit(EXIT_CODES.parentGone);
  }, PARENT_POLL_MS);

  let sent = false;
  /** One result, then the child exits by itself; the host kills it if it does not. */
  const finish = (result) => {
    if (sent) return;
    sent = true;
    process.send({ type: 'result', ...result }, () => process.exit(0));
  };

  const heapLimits = {
    maxOldGenerationSizeMb: Number(argv[5]),
    maxYoungGenerationSizeMb: Number(argv[6]),
  };
  if (
    !(
      isPositiveFinite(heapLimits.maxOldGenerationSizeMb) &&
      isPositiveFinite(heapLimits.maxYoungGenerationSizeMb)
    )
  ) {
    finish({ ok: false, reason: 'heap_uncapped' });
    return;
  }

  const { Worker } = require('node:worker_threads');
  let worker;
  try {
    worker = new Worker(__filename, {
      workerData: { role: PARSE_ROLE, heapLimits },
      resourceLimits: heapLimits,
    });
  } catch {
    finish({ ok: false, reason: 'worker_crashed' });
    return;
  }
  worker.on('message', (message) => {
    if (message?.type === 'ready') process.send({ type: 'ready' });
    else if (message?.type === 'result') finish(message.result);
  });
  // Out of heap ends only the Worker. Any other error or exit without a result is not blamed
  // on the document. The error itself is never forwarded: it can quote document content.
  worker.on('error', (error) => {
    const outOfMemory = error?.code === 'ERR_WORKER_OUT_OF_MEMORY';
    finish({ ok: false, reason: outOfMemory ? 'out_of_memory' : 'worker_crashed' });
  });
  worker.on('exit', () => finish({ ok: false, reason: 'worker_crashed' }));
  process.once('message', (task) => {
    const bytes = task?.bytes;
    const whole =
      bytes instanceof Uint8Array &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength;
    worker.postMessage(task, whole ? [bytes.buffer] : []);
  });
}

const { isMainThread, workerData } = require('node:worker_threads');
if (!isMainThread && workerData?.role === PARSE_ROLE) {
  runParser(workerData.heapLimits);
} else if (
  require.main === module &&
  process.argv[2] === CHILD_ROLE &&
  typeof process.send === 'function'
) {
  runChild(process.argv);
}

module.exports = {
  CHILD_ROLE,
  EXIT_CODES,
  checkDocxPackage,
  countCentralDirectoryRecords,
  extractDocx,
  heapUncapped,
  normalizeExtractedText,
};
