import {
  isLegacyWordFile,
  isPlainUtf8Text,
  resolveKnowledgeFileKind,
  verifyKnowledgeFileBytes,
} from '@/lib/ai/knowledge-file';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';

// The .docx package check runs in the extraction Worker: tests/lib/docx-extract.test.ts.

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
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
    expect(verifyKnowledgeFileBytes('pdf', Buffer.from('%PDF-1.7\n'))).toBeNull();
    expect(verifyKnowledgeFileBytes('pdf', Buffer.from('<html></html>'))).toBe('content_mismatch');
  });

  it('accepts plain UTF-8 text and refuses NUL, binary and invalid UTF-8', async () => {
    expect(isPlainUtf8Text(Buffer.from('Héllo\tworld\r\nline two\n', 'utf-8'))).toBe(true);
    expect(isPlainUtf8Text(Buffer.from([0x68, 0x00, 0x69]))).toBe(false);
    expect(isPlainUtf8Text(Buffer.from([0x68, 0x01, 0x69]))).toBe(false);
    expect(isPlainUtf8Text(Buffer.from([0x68, 0xff, 0xfe, 0x69]))).toBe(false);
    const zip = new JSZip();
    zip.file('word/document.xml', '<w:document/>');
    const zipBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    expect(verifyKnowledgeFileBytes('txt', zipBytes)).toBe('content_mismatch');
  });
});
