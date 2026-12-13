// @vitest-environment node
import {
  type DocxPackageLimits,
  checkDocxPackage,
  countCentralDirectoryRecords,
} from '@/lib/docx/docx-extract-worker.cjs';
import { extractDocxText } from '@/lib/docx/extract-docx-text.server';
import { Document, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const logEvent = vi.hoisted(() => vi.fn());
vi.mock('@/lib/observability/logger', () => ({ logEvent }));

const KIB = 1024;
const MIB = 1024 * KIB;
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

  it('counts raw central-directory records before JSZip, which collapses duplicate names', async () => {
    const bytes = await duplicateNameZip(1_001);
    const zip = await JSZip.loadAsync(bytes);
    // JSZip sees a handful of entries (the parts plus their folder), far under the limit.
    expect(Object.keys(zip.files).length).toBeLessThan(10);
    expect(countCentralDirectoryRecords(bytes)).toBe(1_004); // 1,001 + two parts + word/
    expect(
      await checkDocxPackage(bytes, { maxEntries: 1_000, maxEntryBytes: MIB, maxTotalBytes: MIB })
    ).toBe('too_many_entries');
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
      reason: 'entry_too_large',
    });
    expect(await extractDocxText(new Uint8Array(Buffer.from('plain text')))).toEqual({
      ok: false,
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

    expect(result).toEqual({ ok: false, reason: 'extraction_failed' });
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

    expect(result).toEqual({ ok: false, reason: 'extraction_failed' });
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
