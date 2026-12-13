'use strict';

/**
 * Reads the text of an untrusted .docx inside a `worker_threads` Worker.
 *
 * Plain CommonJS on purpose: Node loads this file at runtime from the deployed function, outside
 * the Next.js bundle. `extract-docx-text.server.ts` starts it with a heap cap (`resourceLimits`)
 * and terminates it at a deadline. mammoth parses the XML with xmldom, whose memory and CPU cost
 * no byte budget can bound (a few KiB of compressed XML can need gigabytes, and one element with
 * many attributes is quadratic), so the parse must run where it can be killed.
 *
 * Imported directly only by unit tests; the app never loads it in-process.
 */

const { isMainThread, parentPort, workerData } = require('node:worker_threads');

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
 * bounded by running this whole file in a Worker with a heap cap and a deadline.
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

if (!isMainThread && parentPort && workerData && workerData.task === 'docx-extract') {
  let ready = false;
  try {
    loadPackage('jszip');
    loadPackage('mammoth');
    ready = true;
  } catch {
    // Not the document's fault (a broken deployment): the host reports it as unavailable.
    parentPort.postMessage({ ok: false, reason: 'worker_unavailable' });
  }
  if (ready) runTask();
}

function runTask() {
  extractDocx(workerData.bytes, workerData).then(
    (message) => parentPort.postMessage(message),
    // Never forward the error: its message can quote document content.
    () => parentPort.postMessage({ ok: false, reason: 'extraction_failed' })
  );
}

module.exports = {
  checkDocxPackage,
  countCentralDirectoryRecords,
  extractDocx,
  normalizeExtractedText,
};
