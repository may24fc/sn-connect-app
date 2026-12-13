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

/** Central-directory file header signature, `PK\x01\x02`. */
const CENTRAL_DIRECTORY_SIGNATURE = [0x50, 0x4b, 0x01, 0x02];

/**
 * Counts raw central-directory records in the bytes. JSZip reads every record it finds and
 * ignores the count in the end-of-central-directory record, so this runs before JSZip does.
 * Compressed data can contain the signature by chance, so this can only over-count.
 */
function countCentralDirectoryRecords(bytes) {
  const [b0, b1, b2, b3] = CENTRAL_DIRECTORY_SIGNATURE;
  let count = 0;
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === b0 && bytes[i + 1] === b1 && bytes[i + 2] === b2 && bytes[i + 3] === b3) {
      count++;
      i += 3;
    }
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
 * Checks a .docx before mammoth sees it: at most `maxEntries` raw central-directory records, a
 * ZIP with `[Content_Types].xml` and `word/document.xml`, and no entry or total that inflates
 * past its budget. Returns the first problem, or `null` when none of those budgets is exceeded.
 * This bounds the inflated bytes only, not the cost of parsing the XML afterwards: that is
 * bounded by running this whole file in a Worker with a heap cap and a deadline.
 */
async function checkDocxPackage(bytes, limits) {
  if (countCentralDirectoryRecords(bytes) > limits.maxEntries) return 'too_many_entries';

  const JSZip = require('jszip');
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

  const mammoth = require('mammoth');
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result = await mammoth.extractRawText({ buffer });
  const text = normalizeExtractedText(result.value);
  const truncated = text.length > options.maxTextLength;
  return { ok: true, text: truncated ? text.slice(0, options.maxTextLength) : text, truncated };
}

if (!isMainThread && parentPort && workerData && workerData.task === 'docx-extract') {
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
