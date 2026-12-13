import type { DocxPackageProblem } from '@/lib/docx/extract-docx-text.server';

/**
 * File-type and content checks for the AI knowledge upload route.
 *
 * A .docx is not checked here: `extractDocxText` (`@/lib/docx/extract-docx-text.server`) checks
 * its package against the inflate budget and reads its text in a resource-limited Worker. The
 * inflate budget bounds inflated bytes; the Worker's heap cap and deadline bound the parse cost.
 */

export type KnowledgeFileType = 'pdf' | 'docx' | 'txt';

export interface KnowledgeFileKind {
  type: KnowledgeFileType;
  /** Canonical MIME type stored with the file and used as the storage content type. */
  mime: string;
  /** Declared MIME types that agree with the extension. */
  acceptedMimes: ReadonlyArray<string>;
}

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Browsers send these when they do not know the type; the bytes are verified instead. */
const GENERIC_MIMES: ReadonlyArray<string> = ['', 'application/octet-stream'];

const KINDS: Record<string, KnowledgeFileKind> = {
  '.pdf': { type: 'pdf', mime: 'application/pdf', acceptedMimes: ['application/pdf'] },
  '.docx': { type: 'docx', mime: DOCX_MIME, acceptedMimes: [DOCX_MIME] },
  '.txt': { type: 'txt', mime: 'text/plain', acceptedMimes: ['text/plain'] },
  '.md': {
    type: 'txt',
    mime: 'text/markdown',
    acceptedMimes: ['text/markdown', 'text/x-markdown', 'text/plain'],
  },
};

export const ACCEPTED_EXTENSIONS: ReadonlyArray<string> = Object.keys(KINDS);

/** Canonical MIME types of the accepted kinds (the storage bucket's allow-list). */
export const ACCEPTED_MIME_TYPES: ReadonlyArray<string> = [
  ...new Set(Object.values(KINDS).map((kind) => kind.mime)),
];

export const LEGACY_WORD_MIME_TYPE = 'application/msword';

export function getFileExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  return lastDot >= 0 ? filename.slice(lastDot).toLowerCase() : '';
}

/** Legacy binary Word (.doc) cannot be read by mammoth, so it is refused up front. */
export function isLegacyWordFile(filename: string, declaredMime: string): boolean {
  const extension = getFileExtension(filename);
  return extension === '.doc' || (declaredMime === LEGACY_WORD_MIME_TYPE && extension !== '.docx');
}

export type FileKindResult =
  | { ok: true; kind: KnowledgeFileKind }
  | { ok: false; reason: 'unsupported_extension' | 'mime_conflict' };

/**
 * Resolves the one file type used for validation, the storage path and the parser. The type comes
 * from a required allowed extension; a declared MIME type that contradicts it is refused.
 */
export function resolveKnowledgeFileKind(filename: string, declaredMime: string): FileKindResult {
  const kind = KINDS[getFileExtension(filename)];
  if (!kind) return { ok: false, reason: 'unsupported_extension' };
  const mime = declaredMime.trim().toLowerCase();
  if (!GENERIC_MIMES.includes(mime) && !kind.acceptedMimes.includes(mime)) {
    return { ok: false, reason: 'mime_conflict' };
  }
  return { ok: true, kind };
}

// ── Byte checks for the other types ──

const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

export function hasPdfSignature(bytes: Uint8Array): boolean {
  return PDF_SIGNATURE.every((byte, i) => bytes[i] === byte);
}

/** Valid UTF-8 with no NUL or other binary control bytes (tab, line feed, form feed and carriage return are fine). */
export function isPlainUtf8Text(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d) {
      return false;
    }
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export type KnowledgeFileProblem = DocxPackageProblem | 'content_mismatch';

/** Why PDF or text bytes are not the type the extension claims, or `null` when they are. */
export function verifyKnowledgeFileBytes(
  type: Exclude<KnowledgeFileType, 'docx'>,
  bytes: Uint8Array
): 'content_mismatch' | null {
  const matches = type === 'pdf' ? hasPdfSignature(bytes) : isPlainUtf8Text(bytes);
  return matches ? null : 'content_mismatch';
}
