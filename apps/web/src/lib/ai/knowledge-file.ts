import JSZip from 'jszip';

/**
 * File-type and content checks for the AI knowledge upload route.
 *
 * The 10 MiB upload cap bounds only the compressed bytes. A .docx is a ZIP whose entries mammoth
 * inflates fully in memory, so {@link checkDocxPackage} first inflates every entry as a stream
 * and counts the bytes that actually come out (the sizes declared in ZIP headers can lie).
 */

export type KnowledgeFileType = 'pdf' | 'docx' | 'txt';

export interface KnowledgeFileKind {
  type: KnowledgeFileType;
  /** Canonical MIME type stored with the file and used as the storage content type. */
  mime: string;
  /** Declared MIME types that agree with the extension. */
  acceptedMimes: ReadonlyArray<string>;
}

const MIB = 1024 * 1024;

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

// ── DOCX package budget ──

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

interface InflateStream {
  on(event: 'data', callback: (chunk: Uint8Array) => void): InflateStream;
  on(event: 'end', callback: () => void): InflateStream;
  on(event: 'error', callback: () => void): InflateStream;
  pause(): InflateStream;
  resume(): InflateStream;
}

/** `internalStream` exists at runtime but is missing from JSZip's type declarations. */
interface StreamableEntry {
  internalStream(type: 'uint8array'): InflateStream;
}

type InflateOutcome = { ok: true; bytes: number } | { ok: false; problem: DocxPackageProblem };

/**
 * Inflates one entry, counting the bytes produced, and stops as soon as a budget is exceeded.
 * The output is discarded as it is counted. Overshoot is bounded by the output of one input
 * block (about 16.5 MiB at deflate's maximum ratio), not by the entry's size.
 */
function inflateWithinBudget(
  entry: StreamableEntry,
  entryLimit: number,
  totalRemaining: number
): Promise<InflateOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let bytes = 0;
    const settle = (outcome: InflateOutcome, stream: InflateStream) => {
      if (settled) return;
      settled = true;
      stream.pause();
      resolve(outcome);
    };
    const stream = entry.internalStream('uint8array');
    stream
      .on('data', (chunk) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > entryLimit) settle({ ok: false, problem: 'entry_too_large' }, stream);
        else if (bytes > totalRemaining)
          settle({ ok: false, problem: 'package_too_large' }, stream);
      })
      .on('error', () => settle({ ok: false, problem: 'corrupt_entry' }, stream))
      .on('end', () => settle({ ok: true, bytes }, stream))
      .resume();
  });
}

/**
 * Checks a .docx before mammoth sees it: a ZIP with `[Content_Types].xml` and `word/document.xml`,
 * at most `maxEntries` entries, and no entry or total that inflates past its budget. Returns the
 * first problem, or `null` when none of those budgets is exceeded. This bounds the inflated
 * bytes only; it does not bound the cost of parsing the package afterwards.
 */
export async function checkDocxPackage(
  bytes: Uint8Array | ArrayBuffer,
  limits: DocxPackageLimits = DOCX_PACKAGE_LIMITS
): Promise<DocxPackageProblem | null> {
  let zip: JSZip;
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
      entry as unknown as StreamableEntry,
      limits.maxEntryBytes,
      limits.maxTotalBytes - total
    );
    if (!outcome.ok) return outcome.problem;
    total += outcome.bytes;
  }
  return null;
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

/** Why the bytes are not the type the extension claims, or `null` when they are. */
export async function verifyKnowledgeFileBytes(
  type: KnowledgeFileType,
  bytes: Uint8Array
): Promise<KnowledgeFileProblem | null> {
  if (type === 'docx') return checkDocxPackage(bytes);
  const matches = type === 'pdf' ? hasPdfSignature(bytes) : isPlainUtf8Text(bytes);
  return matches ? null : 'content_mismatch';
}
