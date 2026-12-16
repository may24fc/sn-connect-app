import {
  type ChildProcess,
  type ForkOptions,
  fork,
  spawn as spawnProcess,
} from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
// @vitest-environment node
import {
  CHILD_ROLE,
  type DocxPackageLimits,
  EXIT_CODES,
  checkDocxPackage,
  countCentralDirectoryRecords,
  heapUncapped,
} from '@/lib/docx/docx-extract-worker.cjs';
import {
  DOCX_PACKAGE_LIMITS,
  MIN_DOCX_RUN_WINDOW_MS,
  createDocxExtractor,
  extractDocxText,
} from '@/lib/docx/extract-docx-text.server';
import { Document, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const logEvent = vi.hoisted(() => vi.fn());
vi.mock('@/lib/observability/logger', () => ({ logEvent }));

/** Starts `code` instead of the worker module, with the options the extractor chose. */
function spawnScript(code: string) {
  return (_file: string, _args: ReadonlyArray<string>, options: ForkOptions) =>
    spawnProcess(process.execPath, [...(options.execArgv ?? []), '-e', code], {
      env: options.env,
      stdio: options.stdio,
      serialization: options.serialization,
    });
}

interface Exit {
  code: number | null;
  signal: string | null;
}

/** The real child module, its exit recorded in `exits` (in spawn order). */
function forkRecordingExit(exits: Array<Exit>) {
  return (file: string, args: ReadonlyArray<string>, options: ForkOptions) => {
    const child = fork(file, [...args], options);
    child.on('exit', (code, signal) => exits.push({ code, signal }));
    return child;
  };
}

/** Resolves with the process's exit, once its output has ended. */
function exitOf(child: ChildProcess): Promise<Exit> {
  return new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
}

/** The real worker module, with the task message rewritten before the child sees it. */
function forkWithTask(rewrite: (task: Record<string, unknown>) => Record<string, unknown>) {
  return (file: string, args: ReadonlyArray<string>, options: ForkOptions) => {
    const child = fork(file, [...args], options);
    const send = child.send.bind(child) as (message: unknown, callback?: unknown) => boolean;
    (child as { send: unknown }).send = (message: Record<string, unknown>, callback?: unknown) =>
      send(rewrite(message), callback);
    return child;
  };
}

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
  }, 30_000);

  it('cuts the text at maxTextLength and says so', async () => {
    const result = await extractDocxText(await buildDocx([PHRASE]), { maxTextLength: 10 });
    expect(result).toEqual({ ok: true, text: PHRASE.slice(0, 10), truncated: true });
  }, 30_000);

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
  }, 30_000);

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

  it('stops an element flood at the child heap cap', async () => {
    const bytes = await docxWithDocumentXml(elementFloodXml(4 * MIB));
    expect(bytes.length).toBeLessThan(64 * KIB);

    const exits: Array<Exit> = [];
    const startedAt = Date.now();
    const result = await createDocxExtractor({ spawn: forkRecordingExit(exits) }).extract(bytes, {
      timeoutMs: 20_000,
      heapLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
    });

    expect(result).toEqual({ ok: false, kind: 'unreadable', reason: 'extraction_failed' });
    // Only the Worker ran out of heap: the child reported it and exited normally.
    expect(loggedCauses()).toEqual(['out_of_memory']);
    expect(exits).toEqual([{ code: 0, signal: null }]);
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
  }, 60_000);
});

describe('admission and deadlines', () => {
  /** A child factory that records each spawn, input and exit, in order. */
  function recordingSpawn(events: Array<string>, inputs: Array<unknown> = []) {
    let n = 0;
    return (file: string, args: ReadonlyArray<string>, options: ForkOptions) => {
      const id = n++;
      events.push(`spawn:${id}`);
      const child = forkWithTask((task) => {
        inputs.push(new Uint8Array(task.bytes as Uint8Array));
        return task;
      })(file, args, options);
      child.on('exit', () => events.push(`exit:${id}`));
      return child;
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
      spawn: spawnScript(
        "process.send({ type: 'result', ok: false, reason: 'worker_unavailable' }, () => process.exit(0))"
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
    // 30 s budget: its window is MIN_DOCX_RUN_WINDOW_MS. 26 s pass while it waits, leaving 4 s.
    // (Its real queue timer allows the first file 25 s, so a slow child start can't expire it.)
    const queued = extractor.extract(await buildDocx([PHRASE]), { timeoutMs: 30_000 });
    offset = 30_000 - MIN_DOCX_RUN_WINDOW_MS + 1_000;

    expect((await first).ok).toBe(true);
    expect(await queued).toEqual({ ok: false, kind: 'unavailable' });
    expect(events.filter((e) => e.startsWith('spawn'))).toEqual(['spawn:0']);
    // Refused at grant, before any file lookup for it.
    expect(findWorkerFile).toHaveBeenCalledTimes(1);
    expect(loggedCauses()).toEqual(['no_time_left']);
  }, 60_000);

  it('a short budget still runs: the window is half the budget when that is less than 5 s', async () => {
    const extractor = createDocxExtractor();
    // 8 s: its window is 4 s (half), not MIN_DOCX_RUN_WINDOW_MS.
    expect(await extractor.extract(await buildDocx([PHRASE]), { timeoutMs: 8_000 })).toMatchObject({
      ok: true,
      text: PHRASE,
    });
  }, 15_000);

  it('checks the time left again immediately before creating the Worker', async () => {
    let offset = 0;
    const spawn = vi.fn((file: string, args: ReadonlyArray<string>, options: ForkOptions) =>
      fork(file, [...args], options)
    );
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

  it('reports a child that dies after starting for another reason as unavailable', async () => {
    const docx = await buildDocx([PHRASE]);
    const dying = (code: string) => createDocxExtractor({ spawn: spawnScript(code) });

    // Exits without answering.
    expect(await dying('process.exit(3)').extract(docx)).toEqual({
      ok: false,
      kind: 'unavailable',
    });
    // Throws outside the parse (the child catches parse errors itself).
    expect(
      await dying("setTimeout(() => { throw new Error('host fault') }, 10)").extract(docx)
    ).toEqual({ ok: false, kind: 'unavailable' });
    // Aborts natively (as V8 does at a process heap limit): not blamed on the file.
    expect(await dying('process.abort()').extract(docx)).toEqual({
      ok: false,
      kind: 'unavailable',
    });
    // Says it is ready, then dies with the task.
    expect(
      await dying(
        "process.send({ type: 'ready' }); process.once('message', () => process.exit(1))"
      ).extract(docx)
    ).toEqual({ ok: false, kind: 'unavailable' });
    expect(loggedCauses()).toEqual(Array(4).fill('worker_crashed'));
  }, 20_000);

  it('a child not ready by the deadline is a host fault, not the file', async () => {
    const neverReady = createDocxExtractor({ spawn: spawnScript('setInterval(() => {}, 1000)') });
    expect(await neverReady.extract(await buildDocx([PHRASE]), { timeoutMs: 1_000 })).toEqual({
      ok: false,
      kind: 'unavailable',
    });
    expect(loggedCauses()).toEqual(['start_timeout']);
  }, 15_000);

  it('a result before the task was sent is refused', async () => {
    const premature = createDocxExtractor({
      spawn: spawnScript("process.send({ type: 'result', ok: true, text: 'x', truncated: false })"),
    });
    expect(await premature.extract(await buildDocx([PHRASE]))).toEqual({
      ok: false,
      kind: 'unavailable',
    });
    expect(loggedCauses()).toEqual(['bad_message']);
  }, 15_000);

  it('a child whose heap is larger than its limits reads nothing and reports unavailable', async () => {
    const docx = await buildDocx([PHRASE]);
    // Told 48 MiB of old generation, started with 512: as if a host heap flag reached it.
    const uncapped = createDocxExtractor({
      spawn: (file, args, options) =>
        fork(file, [...args], {
          ...options,
          execArgv: ['--max-old-space-size=512', '--max-semi-space-size=4'],
        }),
    });
    expect(
      await uncapped.extract(docx, {
        heapLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
      })
    ).toEqual({ ok: false, kind: 'unavailable' });
    expect(loggedCauses()).toEqual(['heap_uncapped']);
  }, 15_000);

  it('fails closed on limits it cannot enforce, before starting anything', async () => {
    const docx = await buildDocx([PHRASE]);
    const spawn = vi.fn((file: string, args: ReadonlyArray<string>, options: ForkOptions) =>
      fork(file, [...args], options)
    );
    const extractor = createDocxExtractor({ spawn });
    for (const heapLimits of [
      { maxOldGenerationSizeMb: Number.NaN },
      { maxOldGenerationSizeMb: 0 },
      { maxOldGenerationSizeMb: Number.POSITIVE_INFINITY },
      { maxYoungGenerationSizeMb: 0 },
      { maxYoungGenerationSizeMb: 0.5 }, // resourceLimits take whole MiB
      { maxYoungGenerationSizeMb: -8 },
    ]) {
      expect(await extractor.extract(docx, { heapLimits })).toEqual({
        ok: false,
        kind: 'unavailable',
      });
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(loggedCauses()).toEqual(Array(6).fill('heap_uncapped'));
    // A limit left out takes its default: still extracts.
    expect(await extractor.extract(docx, { heapLimits: { maxOldGenerationSizeMb: 128 } })).toEqual({
      ok: true,
      text: PHRASE,
      truncated: false,
    });
  }, 20_000);

  it('the child reads nothing when the limits on its command line are missing or invalid', async () => {
    const docx = await buildDocx([PHRASE]);
    for (const limits of [[], ['256'], ['NaN', '16'], ['256', '0'], ['-256', '16'], ['x', 'y']]) {
      const tampered = createDocxExtractor({
        spawn: (file, args, options) => fork(file, [...args.slice(0, 3), ...limits], options),
      });
      expect(await tampered.extract(docx)).toEqual({ ok: false, kind: 'unavailable' });
    }
    expect(loggedCauses()).toEqual(Array(6).fill('heap_uncapped'));
  }, 30_000);

  it('the child ends itself at its own deadline when the host cannot kill it', async () => {
    const flood = await docxWithDocumentXml(attributeFloodXml(60_000));
    let readyAt = 0;
    let exit: Exit | null = null;
    const unkillable = createDocxExtractor({
      spawn: (file, args, options) => {
        const child = fork(file, [...args], options);
        (child as { kill: unknown }).kill = () => true; // the host's kill does nothing
        child.on('message', (message: { type?: string }) => {
          if (message.type === 'ready') readyAt = Date.now();
        });
        child.on('exit', (code, signal) => {
          exit = { code, signal };
        });
        return child;
      },
    });
    const startedAt = Date.now();
    // The host gives up at 3 s; the child's own deadline is 2 s after that.
    expect(await unkillable.extract(flood, { timeoutMs: 3_000 })).toEqual({
      ok: false,
      kind: 'unreadable',
      reason: 'extraction_failed',
    });
    const elapsed = Date.now() - startedAt;
    // `timeout`, not `start_timeout`: the child was ready and parsing when the host gave up.
    expect(loggedCauses()).toEqual(['timeout']);
    expect(readyAt).toBeGreaterThan(0);
    expect(exit).toEqual({ code: EXIT_CODES.deadline, signal: null });
    expect(elapsed).toBeGreaterThanOrEqual(4_900);
    // The parse alone would take about 17 s.
    expect(elapsed).toBeLessThan(9_000);
  }, 30_000);

  it('moves the input to the child when asked, and copies it otherwise', async () => {
    const extractor = createDocxExtractor();
    const copied = await buildDocx([PHRASE]);
    expect((await extractor.extract(copied)).ok).toBe(true);
    expect(copied.byteLength).toBeGreaterThan(0);

    const moved = await buildDocx([PHRASE]);
    expect(await extractor.extract(moved, { transfer: true })).toMatchObject({
      ok: true,
      text: PHRASE,
    });
    expect(moved.byteLength).toBe(0); // released once sent
  }, 15_000);
});

describe('aborting', () => {
  it('an already aborted call is refused without starting anything', async () => {
    const spawn = vi.fn((file: string, args: ReadonlyArray<string>, options: ForkOptions) =>
      fork(file, [...args], options)
    );
    const extractor = createDocxExtractor({ spawn });
    expect(
      await extractor.extract(await buildDocx([PHRASE]), { signal: AbortSignal.abort() })
    ).toEqual({ ok: false, kind: 'unavailable' });
    expect(spawn).not.toHaveBeenCalled();
    expect(loggedCauses()).toEqual(['aborted']);
  });

  it('removes a queued file at once, and the running one is unaffected', async () => {
    const exits: Array<Exit> = [];
    const extractor = createDocxExtractor({ spawn: forkRecordingExit(exits) });
    const first = extractor.extract(await buildDocx([PHRASE]));
    const queuedFile = await buildDocx([PHRASE]);
    const controller = new AbortController();
    const queued = extractor.extract(queuedFile, { signal: controller.signal });
    expect(extractor.stats()).toMatchObject({ queued: 1, queuedBytes: queuedFile.length });

    controller.abort();
    expect(extractor.stats()).toMatchObject({ queued: 0, queuedBytes: 0 });
    expect(await queued).toEqual({ ok: false, kind: 'unavailable' });
    expect(await first).toMatchObject({ ok: true, text: PHRASE });
    expect(exits).toHaveLength(1); // the aborted file never started a child
    expect(loggedCauses()).toEqual(['aborted']);
  }, 20_000);

  it('kills the running child and frees the slot', async () => {
    const exits: Array<Exit> = [];
    const extractor = createDocxExtractor({ spawn: forkRecordingExit(exits) });
    const controller = new AbortController();
    const flood = await docxWithDocumentXml(attributeFloodXml(60_000));
    const pending = extractor.extract(flood, { timeoutMs: 20_000, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 1_500)); // parsing by now
    const abortedAt = Date.now();
    controller.abort();
    expect(await pending).toEqual({ ok: false, kind: 'unavailable' });
    expect(Date.now() - abortedAt).toBeLessThan(2_000);
    expect(exits).toEqual([{ code: null, signal: 'SIGKILL' }]);
    expect(extractor.stats().running).toBe(0);
    expect(loggedCauses()).toEqual(['aborted']);
  }, 20_000);
});

describe('the child checks its parent', () => {
  const docxArgs = (hostPid: number) => [CHILD_ROLE, String(hostPid), '20000', '256', '16'];
  const quiet: ForkOptions = { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] };

  it('does no work for a process other than the host named on its command line', async () => {
    const child = fork(WORKER_PATH, docxArgs(process.ppid), quiet);
    const messages: Array<unknown> = [];
    child.on('message', (message) => messages.push(message));
    expect(await exitOf(child)).toEqual({ code: EXIT_CODES.wrongParent, signal: null });
    expect(messages).toEqual([]);
  }, 15_000);

  it('ends itself when its host disconnects, even while the Worker is parsing', async () => {
    const child = fork(WORKER_PATH, docxArgs(process.pid), {
      ...quiet,
      serialization: 'advanced',
    });
    // After this side disconnects, Node reports `exit` but never `close`.
    const exited = new Promise<Exit>((resolve) =>
      child.on('exit', (code, signal) => resolve({ code, signal }))
    );
    try {
      await new Promise((resolve) => child.once('message', resolve)); // ready
      child.send({
        bytes: await docxWithDocumentXml(attributeFloodXml(60_000)),
        packageLimits: DOCX_PACKAGE_LIMITS,
        maxTextLength: 1_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 500)); // parsing by now
      child.disconnect();
      expect(await exited).toEqual({ code: EXIT_CODES.parentGone, signal: null });
    } finally {
      child.kill('SIGKILL');
    }
  }, 15_000);
});

describe('heap self-check (in the parse Worker, before any package loads)', () => {
  const limits = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 16 };

  it('passes only finite, positive limits and a heap within old + 2 x young', () => {
    expect(CHILD_ROLE).toBe('docx-extract-child'); // the role the host forks with
    expect(heapUncapped(limits, 280 * MIB)).toBe(false); // what V8 gives these limits
    expect(heapUncapped(limits, 288 * MIB)).toBe(false);
    expect(heapUncapped(limits, 288 * MIB + 1)).toBe(true);
    for (const configured of [
      undefined,
      null,
      'limits',
      {},
      { maxOldGenerationSizeMb: 256 },
      { ...limits, maxOldGenerationSizeMb: Number.NaN },
      { ...limits, maxOldGenerationSizeMb: Number.POSITIVE_INFINITY },
      { ...limits, maxOldGenerationSizeMb: -256 },
      { ...limits, maxOldGenerationSizeMb: '256' },
      { ...limits, maxYoungGenerationSizeMb: 0 },
    ]) {
      expect(heapUncapped(configured, 280 * MIB)).toBe(true);
    }
    for (const observed of [undefined, Number.NaN, 0, -1, Number.POSITIVE_INFINITY, '280']) {
      expect(heapUncapped(limits, observed)).toBe(true);
    }
  });
});

/**
 * The host runs in a fresh Node process started with real heap flags, as under `next dev` (which
 * passes --max-old-space-size) or NODE_OPTIONS. The extractor module is bundled as is, with only
 * `server-only` and the logger stubbed, so the production defaults and spawn path are exercised.
 */
describe('a host started with heap flags', () => {
  const APP_DIR = path.join(process.cwd(), 'apps', 'web');
  let dir = '';
  let validFile = '';
  let floodFile = '';
  let hangFile = '';

  /** The part of esbuild used here. */
  interface Esbuild {
    build(options: {
      entryPoints: Array<string>;
      bundle: boolean;
      platform: 'node';
      format: 'cjs';
      target: string;
      outfile: string;
      logLevel: 'silent';
      plugins: Array<{
        name: string;
        setup(build: {
          onResolve(options: { filter: RegExp }, callback: () => { path: string }): void;
        }): void;
      }>;
    }): Promise<unknown>;
  }

  /** esbuild, through vitest's own dependency on vite (not a dependency of this repo). */
  function loadEsbuild(): Esbuild {
    const fromVitest = createRequire(createRequire(import.meta.url).resolve('vitest/package.json'));
    return createRequire(fromVitest.resolve('vite'))('esbuild');
  }

  const RUNNER = `
const { fork, spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const v8 = require('node:v8');
const host = require('./host.cjs');
const [mode, file] = process.argv.slice(2);
const MIB = 1024 * 1024;
// What a Worker with the production resourceLimits, and the environment, look like in a process
// started exactly as the child is.
const PROBE = "const { Worker } = require('node:worker_threads');" +
  "new Worker(\\"require('node:worker_threads').parentPort.postMessage(require('node:v8').getHeapStatistics().heap_size_limit)\\"," +
  " { eval: true, resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 16 } })" +
  ".on('message', (heap) => process.send({ heap, envKeys: Object.keys(process.env) }, () => process.exit(0)));";
const probe = (options) => new Promise((resolve) => {
  const child = spawn(process.execPath, [...options.execArgv, '-e', PROBE],
    { env: options.env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  child.on('message', resolve);
});
(async () => {
  let options = null;
  let childExit = null;
  const extractor = host.createDocxExtractor({
    spawn: (workerFile, args, forkOptions) => {
      options = forkOptions;
      const child = fork(workerFile, [...args], forkOptions);
      child.on('message', (message) => {
        if (mode === 'hang' && message.type === 'ready') {
          process.stdout.write(JSON.stringify({ childPid: child.pid }) + '\\n');
        }
      });
      child.on('exit', (code, signal) => { childExit = { code, signal }; });
      return child;
    },
  });
  const result = await extractor.extract(new Uint8Array(readFileSync(file)), {
    timeoutMs: mode === 'hang' ? 120000 : 20000,
  });
  const seen = options ? await probe(options) : null;
  process.stdout.write(JSON.stringify({
    hostHeapMb: v8.getHeapStatistics().heap_size_limit / MIB,
    workerHeapMb: seen ? seen.heap / MIB : null,
    childEnvKeys: seen ? seen.envKeys : null,
    childExit,
    result,
    causes: globalThis.__docxCauses || [],
  }) + '\\n');
})();
`;

  /** Every host started here; any still running is killed after each test. */
  const hosts = new Set<ChildProcess>();
  afterEach(() => {
    for (const host of hosts) host.kill('SIGKILL');
    hosts.clear();
  });

  beforeAll(async () => {
    mkdirSync(path.join(APP_DIR, 'node_modules', '.cache'), { recursive: true });
    // Inside the app's node_modules, so the bundle resolves mammoth and jszip like the app does.
    dir = mkdtempSync(path.join(APP_DIR, 'node_modules', '.cache', 'docx-host-'));
    writeFileSync(path.join(dir, 'server-only.cjs'), '');
    writeFileSync(
      path.join(dir, 'logger.cjs'),
      'exports.logEvent = (_level, _event, fields) => { (globalThis.__docxCauses ||= []).push(fields.cause); };'
    );
    await loadEsbuild().build({
      entryPoints: [path.join(APP_DIR, 'src', 'lib', 'docx', 'extract-docx-text.server.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      outfile: path.join(dir, 'host.cjs'),
      logLevel: 'silent',
      plugins: [
        {
          name: 'stubs',
          setup(build) {
            build.onResolve({ filter: /^server-only$/ }, () => ({
              path: path.join(dir, 'server-only.cjs'),
            }));
            build.onResolve({ filter: /^@\/lib\/observability\/logger$/ }, () => ({
              path: path.join(dir, 'logger.cjs'),
            }));
          },
        },
      ],
    });
    writeFileSync(path.join(dir, 'runner.cjs'), RUNNER);
    validFile = path.join(dir, 'valid.docx');
    floodFile = path.join(dir, 'flood.docx');
    hangFile = path.join(dir, 'hang.docx');
    writeFileSync(validFile, await buildDocx([PHRASE]));
    writeFileSync(floodFile, await docxWithDocumentXml(elementFloodXml(4 * MIB)));
    writeFileSync(hangFile, await docxWithDocumentXml(attributeFloodXml(60_000)));
  }, 60_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  interface HostRun {
    hostHeapMb: number;
    workerHeapMb: number;
    childEnvKeys: Array<string>;
    childExit: Exit;
    result: unknown;
    causes: Array<string>;
  }

  function startHost(hostFlags: HostFlags, mode: string, file: string): ChildProcess {
    const { NODE_OPTIONS: _vitestOptions, ...env } = process.env;
    const host = spawnProcess(
      process.execPath,
      [...hostFlags.argv, path.join(dir, 'runner.cjs'), mode, file],
      {
        cwd: process.cwd(),
        env: { ...env, ...hostFlags.env },
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    hosts.add(host);
    return host;
  }

  async function runHost(hostFlags: HostFlags, file: string): Promise<HostRun> {
    const host = startHost(hostFlags, 'run', file);
    let out = '';
    host.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    const exit = await exitOf(host);
    expect(exit).toEqual({ code: 0, signal: null });
    return JSON.parse(out.trim().split('\n').at(-1) ?? 'null') as HostRun;
  }

  interface HostFlags {
    name: string;
    argv: Array<string>;
    env?: Record<string, string>;
  }
  const HOSTS: Array<HostFlags> = [
    { name: '--max-old-space-size=4096', argv: ['--max-old-space-size=4096'] },
    {
      name: "NODE_OPTIONS='--max-old-space-size=4096 --max-semi-space-size=64'",
      argv: [],
      env: { NODE_OPTIONS: '--max-old-space-size=4096 --max-semi-space-size=64' },
    },
  ];

  for (const hostFlags of HOSTS) {
    it(`${hostFlags.name}: a valid .docx extracts with production limits, the Worker heap at its cap`, async () => {
      const run = await runHost(hostFlags, validFile);
      expect(run.hostHeapMb).toBeGreaterThan(4_000); // the host really has the big heap
      expect(run.result).toEqual({ ok: true, text: PHRASE, truncated: false });
      expect(run.causes).toEqual([]);
      expect(run.childExit).toEqual({ code: 0, signal: null });
      // 256 MiB old + 16 MiB young: V8 gives 280, the guard allows up to 288.
      expect(run.workerHeapMb).toBeGreaterThanOrEqual(256);
      expect(run.workerHeapMb).toBeLessThanOrEqual(288);
    }, 60_000);

    it(`${hostFlags.name}: the element flood ends out of memory and the child exits normally`, async () => {
      const run = await runHost(hostFlags, floodFile);
      expect(run.result).toEqual({ ok: false, kind: 'unreadable', reason: 'extraction_failed' });
      expect(run.causes).toEqual(['out_of_memory']);
      // Not a V8 abort of the whole child (SIGABRT, or exit code 134 on Windows).
      expect(run.childExit).toEqual({ code: 0, signal: null });
    }, 60_000);
  }

  it('no app secret and no NODE_* variable, in any casing, reaches the child', async () => {
    const preload = path.join(dir, 'preload.cjs');
    const loadedIn = path.join(dir, 'preload-ran-in-child');
    writeFileSync(
      preload,
      `if (process.argv.includes(${JSON.stringify(CHILD_ROLE)})) require('node:fs').writeFileSync(${JSON.stringify(loadedIn)}, '1');`
    );
    // NODE_OPTIONS reads a backslash in quotes as an escape: give the path with forward slashes.
    const requirePreload = `--require "${preload.replaceAll('\\', '/')}"`;
    // Windows reads variable names case-insensitively, so this one is NODE_OPTIONS there too.
    for (const optionsName of ['NODE_OPTIONS', 'Node_Options']) {
      const canaryValue = `canary-${process.pid}-${Date.now()}`;
      const run = await runHost(
        {
          name: optionsName,
          argv: [],
          env: {
            [optionsName]: requirePreload,
            DOCX_CANARY_SECRET_MARKER: canaryValue,
            NODE_EXTRA_CA_CERTS_MARKER: canaryValue,
          },
        },
        validFile
      );
      expect(run.result).toEqual({ ok: true, text: PHRASE, truncated: false });
      expect(existsSync(loadedIn)).toBe(false);
      expect(run.childEnvKeys.filter((key) => /MARKER|^NODE_/i.test(key))).toEqual([]);
    }
  }, 120_000);

  it('a child does not outlive a host that is killed mid-parse', async () => {
    const host = startHost(HOSTS[0] as HostFlags, 'hang', hangFile);
    const childPid = await new Promise<number>((resolve) => {
      host.stdout?.once('data', (chunk: Buffer) => resolve(JSON.parse(chunk.toString()).childPid));
    });
    /** Alive and not a zombie (a dead child stays one until something reaps it). */
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
      } catch {
        return true;
      }
    };
    try {
      await new Promise((resolve) => setTimeout(resolve, 500)); // ready, then parsing
      expect(isAlive(childPid)).toBe(true);
      host.kill('SIGKILL'); // no exit handler of the host runs
      expect(await exitOf(host)).toEqual({ code: null, signal: 'SIGKILL' });
      const deadline = Date.now() + 5_000;
      while (isAlive(childPid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(isAlive(childPid)).toBe(false);
    } finally {
      if (isAlive(childPid)) process.kill(childPid, 'SIGKILL');
    }
  }, 30_000);
});
