import path from 'node:path';
import { Worker, type WorkerOptions } from 'node:worker_threads';
// @vitest-environment node
import {
  type DocxPackageLimits,
  checkDocxPackage,
  countCentralDirectoryRecords,
} from '@/lib/docx/docx-extract-worker.cjs';
import {
  MIN_DOCX_RUN_WINDOW_MS,
  createDocxExtractor,
  extractDocxText,
} from '@/lib/docx/extract-docx-text.server';
import { Document, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const logEvent = vi.hoisted(() => vi.fn());
vi.mock('@/lib/observability/logger', () => ({ logEvent }));

const KIB = 1024;
const MIB = 1024 * KIB;
const WORKER_PATH = path.join(
  process.cwd(),
  'apps',
  'web',
  'src',
  'lib',
  'docx',
  'docx-extract-worker.cjs'
);
const PHRASE = 'Aurora Cafe staff accrue two leave days per month';

const TINY_LIMITS: DocxPackageLimits = {
  maxEntries: 5,
  maxEntryBytes: 2 * MIB,
  maxTotalBytes: 3 * MIB,
};

/** A real Word file built in memory. */
async function buildDocx(paragraphs: Array<string>): Promise<Uint8Array> {
  const doc = new Document({
    sections: [{ children: paragraphs.map((text) => new Paragraph(text)) }],
  });
  return new Uint8Array(await Packer.toBuffer(doc));
}

/** A real Word file whose `word/document.xml` is replaced, so mammoth reaches the XML. */
async function docxWithDocumentXml(xml: string): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(await buildDocx(['placeholder']));
  zip.file('word/document.xml', xml);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

/** One element with `count` attributes: quadratic in xmldom. */
function attributeFloodXml(count: number): string {
  const attributes = Array.from({ length: count }, (_, i) => `a${i}="1"`).join(' ');
  return `<?xml version="1.0"?><w:document ${W_NS}><w:body><w:p ${attributes}/></w:body></w:document>`;
}

/** About `bytes` of empty elements: tiny compressed, a huge DOM. */
function elementFloodXml(bytes: number): string {
  return `<?xml version="1.0"?><w:document ${W_NS}><w:body>${'<a/>'.repeat(bytes / 4)}</w:body></w:document>`;
}

async function buildZip(extra: Array<{ name: string; data: string | Uint8Array }> = []) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file('word/document.xml', '<w:document/>');
  for (const entry of extra) zip.file(entry.name, entry.data);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

/** Rewrites the uncompressed size a ZIP declares (central directory and local header). */
function declareUncompressedSize(zip: Uint8Array, entryName: string, declared: number) {
  const out = Buffer.from(zip);
  const name = Buffer.from(entryName);
  let patched = 0;
  for (const [signature, sizeOffset, nameOffset] of [
    [0x02014b50, 24, 46],
    [0x04034b50, 22, 30],
  ] as const) {
    const marker = Buffer.from(Uint32Array.of(signature).buffer);
    for (let at = out.indexOf(marker); at >= 0; at = out.indexOf(marker, at + 4)) {
      if (out.subarray(at + nameOffset, at + nameOffset + name.length).equals(name)) {
        out.writeUInt32LE(declared, at + sizeOffset);
        patched += 1;
      }
    }
  }
  expect(patched).toBe(2);
  return new Uint8Array(out);
}

/**
 * `count` entries that all carry the same name in the ZIP headers. JSZip keys files by name, so
 * it sees one entry; the raw central directory still has `count` records.
 */
async function duplicateNameZip(count: number): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file('word/document.xml', '<w:document/>');
  for (let i = 0; i < count; i++) zip.file(`d${String(i).padStart(5, '0')}`, 'x');
  const out = Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
  for (const [signature, nameOffset] of [
    [0x02014b50, 46],
    [0x04034b50, 30],
  ] as const) {
    const marker = Buffer.from(Uint32Array.of(signature).buffer);
    for (let at = out.indexOf(marker); at >= 0; at = out.indexOf(marker, at + 4)) {
      const name = out.subarray(at + nameOffset, at + nameOffset + 6);
      if (/^d\d{5}$/.test(name.toString('latin1'))) name.write('d00000', 'latin1');
    }
  }
  return new Uint8Array(out);
}

const loggedCauses = () =>
  logEvent.mock.calls
    .filter(([, event]) => event === 'docx_extraction_failed')
    .map(([, , fields]) => (fields as { cause: string }).cause);

beforeEach(() => {
  logEvent.mockClear();
});

describe('package check (runs inside the worker)', () => {
  it('accepts a normal package', async () => {
    expect(await checkDocxPackage(await buildZip(), TINY_LIMITS)).toBeNull();
  });

  it('rejects bytes that are not a ZIP', async () => {
    expect(await checkDocxPackage(Buffer.from('not a zip archive'), TINY_LIMITS)).toBe('not_a_zip');
  });

  it('requires [Content_Types].xml and word/document.xml', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    expect(
      await checkDocxPackage(await zip.generateAsync({ type: 'uint8array' }), TINY_LIMITS)
    ).toBe('missing_parts');
  });

  it('rejects a package with too many entries', async () => {
    const extras = Array.from({ length: 4 }, (_, i) => ({ name: `media/${i}.txt`, data: 'x' }));
    expect(await checkDocxPackage(await buildZip(extras), TINY_LIMITS)).toBe('too_many_entries');
  });

  it('counts the records JSZip will read, before JSZip, even when it collapses duplicate names', async () => {
    const bytes = await duplicateNameZip(1_001);
    const zip = await JSZip.loadAsync(bytes);
    // JSZip sees a handful of entries (the parts plus their folder), far under the limit.
    expect(Object.keys(zip.files).length).toBeLessThan(10);
    expect(countCentralDirectoryRecords(bytes)).toBe(1_004); // 1,001 + two parts + word/
    expect(
      await checkDocxPackage(bytes, { maxEntries: 1_000, maxEntryBytes: MIB, maxTotalBytes: MIB })
    ).toBe('too_many_entries');
  });

  it('counts only the outer directory: a stored ZIP inside an entry does not trip the limit', async () => {
    const inner = new JSZip();
    for (let i = 0; i < 1_200; i++) inner.file(`n${i}`, 'x');
    const innerBytes = await inner.generateAsync({ type: 'uint8array' });
    const outer = new JSZip();
    outer.file('[Content_Types].xml', '<Types/>');
    outer.file('word/document.xml', '<w:document/>');
    outer.file('word/embeddings/package.zip', innerBytes, { compression: 'STORE' });
    const bytes = await outer.generateAsync({ type: 'uint8array' });

    // Exactly the records JSZip reads (parts, folders and the embedded file), not the 1,200 inside.
    expect(countCentralDirectoryRecords(bytes)).toBe(
      Object.keys((await JSZip.loadAsync(bytes)).files).length
    );
    expect(countCentralDirectoryRecords(bytes)).toBeLessThan(10);
    expect(
      await checkDocxPackage(bytes, { maxEntries: 1_000, maxEntryBytes: MIB, maxTotalBytes: MIB })
    ).toBeNull();
  });

  it('rejects an outer directory with more than 1,000 records', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:document/>');
    for (let i = 0; i < 1_000; i++) zip.file(`word/media/${i}.txt`, 'x');
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    expect(
      await checkDocxPackage(bytes, { maxEntries: 1_000, maxEntryBytes: MIB, maxTotalBytes: MIB })
    ).toBe('too_many_entries');
  });

  it('refuses bytes with no end-of-central-directory record before JSZip reads them', async () => {
    expect(countCentralDirectoryRecords(Buffer.from('PK\u0003\u0004 not really'))).toBe(-1);
  });

  it('rejects an entry that inflates past the per-entry budget', async () => {
    const zip = await buildZip([{ name: 'word/media/bomb.bin', data: new Uint8Array(3 * MIB) }]);
    expect(zip.length).toBeLessThan(64 * KIB);
    expect(await checkDocxPackage(zip, TINY_LIMITS)).toBe('entry_too_large');
  });

  it('rejects entries that together inflate past the aggregate budget', async () => {
    const zip = await buildZip([
      { name: 'word/media/a.bin', data: new Uint8Array(1.5 * MIB) },
      { name: 'word/media/b.bin', data: new Uint8Array(1.5 * MIB) },
    ]);
    expect(await checkDocxPackage(zip, { ...TINY_LIMITS, maxEntries: 20 })).toBe(
      'package_too_large'
    );
  });

  it('counts the bytes actually inflated, not the size the headers declare', async () => {
    const honest = await buildZip([{ name: 'word/media/liar.bin', data: new Uint8Array(3 * MIB) }]);
    const lying = declareUncompressedSize(honest, 'word/media/liar.bin', 100);
    expect(await checkDocxPackage(lying, TINY_LIMITS)).toBe('entry_too_large');
  });
});

describe('extractDocxText (isolated worker)', () => {
  it('extracts the text of a real .docx', async () => {
    const result = await extractDocxText(await buildDocx([PHRASE, 'Second paragraph.']));
    expect(result).toEqual({ ok: true, text: `${PHRASE}\n\nSecond paragraph.`, truncated: false });
    expect(loggedCauses()).toEqual([]);
  });

  it('cuts the text at maxTextLength and says so', async () => {
    const result = await extractDocxText(await buildDocx([PHRASE]), { maxTextLength: 10 });
    expect(result).toEqual({ ok: true, text: PHRASE.slice(0, 10), truncated: true });
  });

  it('passes package problems through with their own code', async () => {
    const bomb = await buildZip([{ name: 'word/media/bomb.bin', data: new Uint8Array(3 * MIB) }]);
    expect(await extractDocxText(bomb, { packageLimits: TINY_LIMITS })).toEqual({
      ok: false,
      kind: 'unreadable',
      reason: 'entry_too_large',
    });
    expect(await extractDocxText(new Uint8Array(Buffer.from('plain text')))).toEqual({
      ok: false,
      kind: 'unreadable',
      reason: 'not_a_zip',
    });
  });

  it('terminates an attribute flood at the deadline while the main thread keeps running', async () => {
    const bytes = await docxWithDocumentXml(attributeFloodXml(60_000));
    expect(bytes.length).toBeLessThan(400 * KIB);

    // If the parse ran on this thread, the interval could not fire until it finished.
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 50);
    const startedAt = Date.now();
    const result = await extractDocxText(bytes, { timeoutMs: 1_500 });
    const elapsed = Date.now() - startedAt;
    clearInterval(interval);

    expect(result).toEqual({ ok: false, kind: 'unreadable', reason: 'extraction_failed' });
    expect(loggedCauses()).toEqual(['timeout']);
    expect(elapsed).toBeGreaterThanOrEqual(1_400);
    expect(elapsed).toBeLessThan(4_000);
    expect(ticks).toBeGreaterThanOrEqual(15);
  }, 15_000);

  it('stops an element flood at the worker heap cap', async () => {
    const bytes = await docxWithDocumentXml(elementFloodXml(4 * MIB));
    expect(bytes.length).toBeLessThan(64 * KIB);

    const startedAt = Date.now();
    const result = await extractDocxText(bytes, {
      timeoutMs: 20_000,
      resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
    });

    expect(result).toEqual({ ok: false, kind: 'unreadable', reason: 'extraction_failed' });
    // Only a Worker can fail with ERR_WORKER_OUT_OF_MEMORY: the parse was not in this process.
    expect(loggedCauses()).toEqual(['out_of_memory']);
    expect(Date.now() - startedAt).toBeLessThan(20_000);
  }, 30_000);

  it('logs only a fixed cause, never a message or document text', async () => {
    await extractDocxText(await docxWithDocumentXml(attributeFloodXml(60_000)), {
      timeoutMs: 500,
    });
    for (const [, , fields] of logEvent.mock.calls) {
      expect(Object.keys(fields as object)).toEqual(['cause']);
    }
  }, 10_000);

  it('runs more files than worker slots by queueing them', async () => {
    const files = await Promise.all([1, 2, 3, 4].map((n) => buildDocx([`${PHRASE} ${n}`])));
    const results = await Promise.all(files.map((file) => extractDocxText(file)));
    expect(results.map((r) => r.ok && r.text)).toEqual([1, 2, 3, 4].map((n) => `${PHRASE} ${n}`));
  }, 20_000);
});

describe('admission and deadlines', () => {
  /** A Worker factory that records each spawn and exit, in order. */
  function recordingSpawn(events: Array<string>, inputs: Array<unknown> = []) {
    let n = 0;
    return (file: string, options: WorkerOptions) => {
      const id = n++;
      inputs.push((options.workerData as { bytes: Uint8Array }).bytes);
      events.push(`spawn:${id}`);
      const worker = new Worker(file, options);
      worker.on('exit', () => events.push(`exit:${id}`));
      return worker;
    };
  }

  it('runs one worker at a time, first in first out', async () => {
    const files = await Promise.all(
      ['one', 'two', 'three'].map((w) => buildDocx([`${PHRASE} ${w}`]))
    );
    const inputs: Array<unknown> = [];
    const extractor = createDocxExtractor({ spawn: recordingSpawn([], inputs) });
    const results = Promise.all(files.map((file) => extractor.extract(file)));
    expect(extractor.stats()).toMatchObject({ running: 1, queued: 2 });
    await results;
    expect(inputs).toEqual(files);
  }, 20_000);

  it('refuses at once when the queue holds its maximum number of files', async () => {
    const flood = await docxWithDocumentXml(attributeFloodXml(60_000));
    const extractor = createDocxExtractor({ maxQueued: 1 });
    const first = extractor.extract(flood, { timeoutMs: 1_500 });
    const second = extractor.extract(flood, { timeoutMs: 1_500 });
    const startedAt = performance.now();
    expect(await extractor.extract(flood, { timeoutMs: 1_500 })).toEqual({
      ok: false,
      kind: 'unavailable',
    });
    expect(performance.now() - startedAt).toBeLessThan(100);
    expect(loggedCauses()).toEqual(['queue_full']);
    await Promise.all([first, second]);
  }, 15_000);

  it('refuses at once when the queued input would pass its byte limit', async () => {
    const flood = await docxWithDocumentXml(attributeFloodXml(60_000));
    const extractor = createDocxExtractor({ maxQueuedBytes: flood.length + 10 });
    const first = extractor.extract(flood, { timeoutMs: 1_000 });
    const second = extractor.extract(flood, { timeoutMs: 1_000 }); // fits
    expect(await extractor.extract(new Uint8Array(20), { timeoutMs: 1_000 })).toEqual({
      ok: false,
      kind: 'unavailable',
    });
    expect(extractor.stats().queuedBytes).toBe(flood.length);
    await Promise.all([first, second]);
  }, 15_000);

  it('gives up on a file whose deadline passes while it waits, without starting it', async () => {
    const flood = await docxWithDocumentXml(attributeFloodXml(60_000));
    const events: Array<string> = [];
    const extractor = createDocxExtractor({ spawn: recordingSpawn(events) });
    const first = extractor.extract(flood, { timeoutMs: 1_500 });
    const startedAt = performance.now();
    const waiting = await extractor.extract(await buildDocx([PHRASE]), { timeoutMs: 300 });
    expect(waiting).toEqual({ ok: false, kind: 'unavailable' });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(extractor.stats()).toMatchObject({ queued: 0, queuedBytes: 0 });
    await first;
    expect(events.filter((e) => e.startsWith('spawn'))).toEqual(['spawn:0']);
  }, 15_000);

  it('does not start a queued file whose deadline passed before its queue timer fired', async () => {
    let offset = 0;
    const events: Array<string> = [];
    const extractor = createDocxExtractor({
      clock: () => performance.now() + offset,
      spawn: recordingSpawn(events),
    });
    const first = extractor.extract(await buildDocx([PHRASE]), { timeoutMs: 1e9 });
    const queued = extractor.extract(await buildDocx([PHRASE]), { timeoutMs: 10_000 });
    offset = 1e6; // the clock passes the queued file's deadline; its 10 s timer has not fired
    const startedAt = performance.now();
    expect(await queued).toEqual({ ok: false, kind: 'unavailable' });
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    expect((await first).ok).toBe(true);
    expect(events.filter((e) => e.startsWith('spawn'))).toEqual(['spawn:0']);
    expect(loggedCauses()).toEqual(['queue_expired']);
  }, 20_000);

  it('rejects a result that arrives after the deadline', async () => {
    let offset = 0;
    const extractor = createDocxExtractor({ clock: () => performance.now() + offset });
    const pending = extractor.extract(await buildDocx([PHRASE]), { timeoutMs: 10_000 });
    offset = 1e6;
    expect(await pending).toEqual({ ok: false, kind: 'unreadable', reason: 'extraction_failed' });
    expect(loggedCauses()).toEqual(['late_result']);
  }, 15_000);

  it('hands the slot on only after the previous worker has exited', async () => {
    const events: Array<string> = [];
    const extractor = createDocxExtractor({ spawn: recordingSpawn(events) });
    await Promise.all([
      extractor.extract(await buildDocx([PHRASE])),
      extractor.extract(await buildDocx([PHRASE])),
    ]);
    expect(events).toEqual(['spawn:0', 'exit:0', 'spawn:1', 'exit:1']);
  }, 15_000);

  it('reports a missing worker file, a failed spawn or missing packages as unavailable', async () => {
    const docx = await buildDocx([PHRASE]);
    expect(await createDocxExtractor({ findWorkerFile: () => null }).extract(docx)).toEqual({
      ok: false,
      kind: 'unavailable',
    });
    const throwing = createDocxExtractor({
      spawn: () => {
        throw new Error('EMFILE');
      },
    });
    expect(await throwing.extract(docx)).toEqual({ ok: false, kind: 'unavailable' });
    const brokenDeployment = createDocxExtractor({
      spawn: (_file, options) =>
        new Worker(
          "require('node:worker_threads').parentPort.postMessage({ ok: false, reason: 'worker_unavailable' })",
          { ...options, eval: true }
        ),
    });
    expect(await brokenDeployment.extract(docx)).toEqual({ ok: false, kind: 'unavailable' });
    expect(loggedCauses()).toEqual(['worker_missing', 'spawn_failed', 'worker_unavailable']);
  }, 15_000);

  it('does not start a file granted the worker with less than its minimum run window left', async () => {
    let offset = 0;
    const events: Array<string> = [];
    const findWorkerFile = vi.fn(() => WORKER_PATH);
    const extractor = createDocxExtractor({
      clock: () => performance.now() + offset,
      spawn: recordingSpawn(events),
      findWorkerFile,
    });
    const first = extractor.extract(await buildDocx([PHRASE]), { timeoutMs: 1e9 });
    // 10 s budget: its window is MIN_DOCX_RUN_WINDOW_MS. 6 s pass while it waits.
    const queued = extractor.extract(await buildDocx([PHRASE]), { timeoutMs: 10_000 });
    offset = 10_000 - MIN_DOCX_RUN_WINDOW_MS + 1_000;

    expect((await first).ok).toBe(true);
    expect(await queued).toEqual({ ok: false, kind: 'unavailable' });
    expect(events.filter((e) => e.startsWith('spawn'))).toEqual(['spawn:0']);
    // Refused at grant, before any file lookup for it.
    expect(findWorkerFile).toHaveBeenCalledTimes(1);
    expect(loggedCauses()).toEqual(['no_time_left']);
  }, 20_000);

  it('a short budget still runs: the window is half the budget when that is less than 5 s', async () => {
    const extractor = createDocxExtractor();
    expect(await extractor.extract(await buildDocx([PHRASE]), { timeoutMs: 3_000 })).toMatchObject({
      ok: true,
      text: PHRASE,
    });
  }, 15_000);

  it('checks the time left again immediately before creating the Worker', async () => {
    let offset = 0;
    const spawn = vi.fn((file: string, options: WorkerOptions) => new Worker(file, options));
    const extractor = createDocxExtractor({
      clock: () => performance.now() + offset,
      spawn,
      // Finding the worker file is file I/O; here it eats most of the budget.
      findWorkerFile: () => {
        offset = 20_000 - MIN_DOCX_RUN_WINDOW_MS + 1_000;
        return path.join(
          process.cwd(),
          'apps',
          'web',
          'src',
          'lib',
          'docx',
          'docx-extract-worker.cjs'
        );
      },
    });

    expect(await extractor.extract(await buildDocx([PHRASE]), { timeoutMs: 20_000 })).toEqual({
      ok: false,
      kind: 'unavailable',
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(loggedCauses()).toEqual(['no_time_left']);
    expect(extractor.stats().running).toBe(0);
  }, 15_000);

  it('reports a worker that dies after starting for another reason as unavailable', async () => {
    const docx = await buildDocx([PHRASE]);
    const dying = (code: string) =>
      createDocxExtractor({
        spawn: (_file, options) => new Worker(code, { ...options, eval: true }),
      });

    // Exits without answering.
    expect(await dying('process.exit(3)').extract(docx)).toEqual({
      ok: false,
      kind: 'unavailable',
    });
    // Throws outside the parse (the worker catches parse errors itself).
    expect(
      await dying("setTimeout(() => { throw new Error('host fault') }, 10)").extract(docx)
    ).toEqual({ ok: false, kind: 'unavailable' });
    expect(loggedCauses()).toEqual(['worker_crashed', 'worker_crashed']);
  }, 15_000);

  it('moves the input to the worker when asked, and copies it otherwise', async () => {
    const extractor = createDocxExtractor();
    const copied = await buildDocx([PHRASE]);
    expect((await extractor.extract(copied)).ok).toBe(true);
    expect(copied.byteLength).toBeGreaterThan(0);

    const moved = await buildDocx([PHRASE]);
    const result = extractor.extract(moved, { transfer: true });
    expect(moved.byteLength).toBe(0); // the host no longer holds it
    expect(await result).toMatchObject({ ok: true, text: PHRASE });
  }, 15_000);
});
