import {
  type DocxPackageLimits,
  checkDocxPackage,
  isLegacyWordFile,
  isPlainUtf8Text,
  resolveKnowledgeFileKind,
  verifyKnowledgeFileBytes,
} from '@/lib/ai/knowledge-file';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const KIB = 1024;
const MIB = 1024 * KIB;

const TINY_LIMITS: DocxPackageLimits = {
  maxEntries: 5,
  maxEntryBytes: 2 * MIB,
  maxTotalBytes: 3 * MIB,
};

interface PackageEntry {
  name: string;
  data: string | Uint8Array;
}

async function buildZip(extra: Array<PackageEntry> = [], withParts = true): Promise<Uint8Array> {
  const zip = new JSZip();
  if (withParts) {
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:document/>');
  }
  for (const entry of extra) zip.file(entry.name, entry.data);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

/** Rewrites the uncompressed size a ZIP declares (central directory and local header). */
function declareUncompressedSize(zip: Uint8Array, entryName: string, declared: number): Uint8Array {
  const out = Buffer.from(zip);
  const name = Buffer.from(entryName);
  let patched = 0;
  for (const [signature, sizeOffset, nameOffset] of [
    [0x02014b50, 24, 46],
    [0x04034b50, 22, 30],
  ] as const) {
    for (let at = out.indexOf(Buffer.from(Uint32Array.of(signature).buffer)); at >= 0; ) {
      if (out.subarray(at + nameOffset, at + nameOffset + name.length).equals(name)) {
        out.writeUInt32LE(declared, at + sizeOffset);
        patched += 1;
      }
      at = out.indexOf(Buffer.from(Uint32Array.of(signature).buffer), at + 4);
    }
  }
  expect(patched).toBe(2);
  return out;
}

const zeros = (bytes: number) => new Uint8Array(bytes);

describe('checkDocxPackage', () => {
  it('accepts a normal package', async () => {
    expect(await checkDocxPackage(await buildZip(), TINY_LIMITS)).toBeNull();
  });

  it('rejects bytes that are not a ZIP', async () => {
    expect(await checkDocxPackage(Buffer.from('not a zip archive'), TINY_LIMITS)).toBe('not_a_zip');
  });

  it('requires [Content_Types].xml and word/document.xml', async () => {
    expect(await checkDocxPackage(await buildZip([{ name: 'a.txt', data: 'x' }], false))).toBe(
      'missing_parts'
    );
    const noDocument = new JSZip();
    noDocument.file('[Content_Types].xml', '<Types/>');
    expect(
      await checkDocxPackage(await noDocument.generateAsync({ type: 'uint8array' }), TINY_LIMITS)
    ).toBe('missing_parts');
  });

  it('rejects a package with too many entries', async () => {
    const extras = Array.from({ length: 4 }, (_, i) => ({ name: `media/${i}.txt`, data: 'x' }));
    expect(await checkDocxPackage(await buildZip(extras), TINY_LIMITS)).toBe('too_many_entries');
  });

  it('rejects an entry that inflates past the per-entry budget', async () => {
    const zip = await buildZip([{ name: 'word/media/bomb.bin', data: zeros(3 * MIB) }]);
    expect(zip.length).toBeLessThan(64 * KIB); // tiny on the wire, 3 MiB once inflated
    expect(await checkDocxPackage(zip, TINY_LIMITS)).toBe('entry_too_large');
  });

  it('rejects entries that together inflate past the aggregate budget', async () => {
    const zip = await buildZip([
      { name: 'word/media/a.bin', data: zeros(1.5 * MIB) },
      { name: 'word/media/b.bin', data: zeros(1.5 * MIB) },
    ]);
    expect(await checkDocxPackage(zip, { ...TINY_LIMITS, maxEntries: 20 })).toBe(
      'package_too_large'
    );
  });

  it('counts the bytes actually inflated, not the size the headers declare', async () => {
    const honest = await buildZip([{ name: 'word/media/liar.bin', data: zeros(3 * MIB) }]);
    const lying = declareUncompressedSize(honest, 'word/media/liar.bin', 100);
    expect(await checkDocxPackage(lying, TINY_LIMITS)).toBe('entry_too_large');
  });
});

describe('file type resolution', () => {
  it('resolves the type from a required allowed extension', () => {
    expect(resolveKnowledgeFileKind('policy.DOCX', DOCX_MIME)).toMatchObject({
      ok: true,
      kind: { type: 'docx', mime: DOCX_MIME },
    });
    expect(resolveKnowledgeFileKind('notes.md', 'text/markdown')).toMatchObject({
      ok: true,
      kind: { type: 'txt', mime: 'text/markdown' },
    });
    expect(resolveKnowledgeFileKind('policy.docx', '')).toMatchObject({ ok: true });
    expect(resolveKnowledgeFileKind('policy.docx', 'application/octet-stream')).toMatchObject({
      ok: true,
    });
  });

  it('refuses an extension that is not allowed, however the MIME type looks', () => {
    expect(resolveKnowledgeFileKind('policy', DOCX_MIME)).toEqual({
      ok: false,
      reason: 'unsupported_extension',
    });
    expect(resolveKnowledgeFileKind('photo.png', 'image/png')).toMatchObject({ ok: false });
  });

  it('refuses a declared MIME type that contradicts the extension', () => {
    expect(resolveKnowledgeFileKind('policy.pdf', DOCX_MIME)).toEqual({
      ok: false,
      reason: 'mime_conflict',
    });
    expect(resolveKnowledgeFileKind('policy.docx', 'application/msword')).toMatchObject({
      ok: false,
      reason: 'mime_conflict',
    });
  });

  it('flags legacy Word by extension or by Word MIME without a .docx name', () => {
    expect(isLegacyWordFile('a.doc', '')).toBe(true);
    expect(isLegacyWordFile('a', 'application/msword')).toBe(true);
    expect(isLegacyWordFile('a.docx', 'application/msword')).toBe(false);
    expect(isLegacyWordFile('a.docx', DOCX_MIME)).toBe(false);
  });
});

describe('byte checks', () => {
  it('requires the PDF signature for a PDF', async () => {
    expect(await verifyKnowledgeFileBytes('pdf', Buffer.from('%PDF-1.7\n'))).toBeNull();
    expect(await verifyKnowledgeFileBytes('pdf', Buffer.from('<html></html>'))).toBe(
      'content_mismatch'
    );
  });

  it('accepts plain UTF-8 text and refuses NUL, binary and invalid UTF-8', async () => {
    expect(isPlainUtf8Text(Buffer.from('Héllo\tworld\r\nline two\n', 'utf-8'))).toBe(true);
    expect(isPlainUtf8Text(Buffer.from([0x68, 0x00, 0x69]))).toBe(false);
    expect(isPlainUtf8Text(Buffer.from([0x68, 0x01, 0x69]))).toBe(false);
    expect(isPlainUtf8Text(Buffer.from([0x68, 0xff, 0xfe, 0x69]))).toBe(false);
    expect(await verifyKnowledgeFileBytes('txt', await buildZip())).toBe('content_mismatch');
  });
});
