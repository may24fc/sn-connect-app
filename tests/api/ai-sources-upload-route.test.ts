import { inspect } from 'node:util';
import { Document, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthedSupabase: vi.fn(),
  getAdminClient: vi.fn(),
  insertAuditRow: vi.fn(),
  enforceRateLimit: vi.fn(),
  embedTexts: vi.fn(),
  chunkOverride: { current: null as null | (() => { chunks: Array<never> }) },
}));

vi.mock('@/app/api/ai/_lib', () => ({
  getAuthedSupabase: mocks.getAuthedSupabase,
  getAdminClient: mocks.getAdminClient,
  isAiAdmin: (role: string | null) => role === 'admin' || role === 'super_admin',
}));
vi.mock('@/lib/audit', () => ({ insertAuditRow: mocks.insertAuditRow }));
vi.mock('@/lib/api/rate-limit', () => ({
  RATE_LIMITS: { aiKnowledgeUpload: 'aiKnowledgeUpload' },
  enforceRateLimit: mocks.enforceRateLimit,
}));
vi.mock('@/lib/storage/upload-staging.server', () => ({
  resolveStagedFormData: vi.fn(async (formData: FormData) => formData),
}));
vi.mock('@hr-portal/ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hr-portal/ai')>();
  return {
    ...actual,
    embedTexts: mocks.embedTexts,
    // Real chunker unless a test overrides it.
    chunkDocument: (...args: Parameters<typeof actual.chunkDocument>) =>
      mocks.chunkOverride.current ? mocks.chunkOverride.current() : actual.chunkDocument(...args),
  };
});
// The real Worker extraction unless a test overrides one call.
vi.mock('@/lib/docx/extract-docx-text.server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/docx/extract-docx-text.server')>();
  return { ...actual, extractDocxText: vi.fn(actual.extractDocxText) };
});

import { POST, maxDuration } from '@/app/api/ai/sources/upload/route';
import { extractDocxText } from '@/lib/docx/extract-docx-text.server';

const SOURCE_ID = '55555555-5555-4555-8555-555555555555';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const LEAVE_PHRASE = 'Aurora Cafe staff accrue two leave days per month';
const SECRET_FILE_NAME = 'payroll-q4-private.docx';
const RAW_ERROR_TEXT = 'raw-driver-detail relation knowledge_sources constraint';
const MIB = 1024 * 1024;

/** A real, minimal Word file built in memory: a ZIP of compressed XML, like any .docx. */
async function buildDocx(paragraphs: Array<string>): Promise<Buffer> {
  const doc = new Document({
    sections: [{ children: paragraphs.map((text) => new Paragraph(text)) }],
  });
  return Packer.toBuffer(doc);
}

/** Enough paragraphs to force more than one chunk. */
function longPolicyParagraphs(): Array<string> {
  return Array.from(
    { length: 40 },
    (_, i) =>
      `${LEAVE_PHRASE}. Section ${i + 1}: requests go to the rota lead for the Harbour Street branch at least two weeks ahead, and the roster is published every Friday afternoon for the next fortnight.`
  );
}

function uploadRequest(
  bytes: Uint8Array | Buffer,
  fileName: string,
  mimeType: string,
  title = 'Leave policy'
): NextRequest {
  const formData = new FormData();
  const file = new File([bytes], fileName, { type: mimeType });
  const copy = new Uint8Array(bytes).buffer;
  Object.defineProperty(file, 'arrayBuffer', { value: vi.fn(async () => copy.slice(0)) });
  formData.append('file', file);
  formData.append('title', title);
  return { formData: vi.fn(async () => formData) } as unknown as NextRequest;
}

interface AdminOptions {
  embeddingInsertError?: { code: string; message: string };
  uploadError?: { message: string };
  sourceInsertError?: { code: string; message: string };
  /** Which `processing_status` writes fail: only `ready`, or all of them. */
  statusWriteFails?: 'ready' | 'all';
  statusWriteThrows?: boolean;
  /** The delete of a source's chunks fails (error result), or throws. */
  chunkDeleteFails?: 'error' | 'throws';
  getBucketThrows?: Error;
}

interface AdminStub {
  insertedEmbeddings: Array<Array<Record<string, unknown>>>;
  embeddingDeletes: Array<string>;
  /** Every status the route tried to write, in order. */
  statusAttempts: Array<string>;
  /** Statuses that were written successfully. */
  statusUpdates: Array<string>;
  upload: ReturnType<typeof vi.fn>;
  sourceInsert: ReturnType<typeof vi.fn>;
}

function setupAdmin(options: AdminOptions = {}) {
  const stub: AdminStub = {
    insertedEmbeddings: [],
    embeddingDeletes: [],
    statusAttempts: [],
    statusUpdates: [],
    upload: vi.fn(async (path: string) =>
      options.uploadError
        ? { data: null, error: options.uploadError }
        : { data: { path }, error: null }
    ),
    sourceInsert: vi.fn(),
  };
  const sourceRow = (status: string) => ({
    id: SOURCE_ID,
    title: 'Leave policy',
    source_type: 'docx',
    file_name: SECRET_FILE_NAME,
    file_path: 'knowledge-sources/docx/1_stored.docx',
    created_at: '2026-12-13T00:00:00.000Z',
    created_by: 'admin-1',
    processing_status: status,
    access_level: 'all',
    description: null,
    tags: [],
    is_active: true,
  });

  const admin = {
    storage: {
      getBucket: vi.fn(async () => {
        if (options.getBucketThrows) throw options.getBucketThrows;
        return { error: null };
      }),
      createBucket: vi.fn(),
      from: vi.fn(() => ({ upload: stub.upload, remove: vi.fn(async () => ({ error: null })) })),
    },
    from: vi.fn((table: string) => {
      if (table === 'knowledge_embeddings') {
        return {
          insert: vi.fn(async (rows: Array<Record<string, unknown>>) => {
            stub.insertedEmbeddings.push(rows);
            return { error: options.embeddingInsertError ?? null };
          }),
          delete: () => ({
            eq: async (_column: string, sourceId: string) => {
              stub.embeddingDeletes.push(sourceId);
              if (options.chunkDeleteFails === 'throws') throw new Error(RAW_ERROR_TEXT);
              return { error: options.chunkDeleteFails ? { message: RAW_ERROR_TEXT } : null };
            },
          }),
        };
      }
      return {
        insert: stub.sourceInsert.mockImplementation(() => ({
          select: () => ({
            single: async () =>
              options.sourceInsertError
                ? { data: null, error: options.sourceInsertError }
                : { data: sourceRow('pending'), error: null },
          }),
        })),
        update: (values: { processing_status: string }) => ({
          eq: () => ({
            select: () => ({
              single: async () => {
                stub.statusAttempts.push(values.processing_status);
                if (options.statusWriteThrows) throw new Error(RAW_ERROR_TEXT);
                if (
                  options.statusWriteFails === 'all' ||
                  (options.statusWriteFails === 'ready' && values.processing_status === 'ready')
                ) {
                  return { data: null, error: { code: '57014', message: RAW_ERROR_TEXT } };
                }
                stub.statusUpdates.push(values.processing_status);
                return { data: sourceRow(values.processing_status), error: null };
              },
            }),
          }),
        }),
      };
    }),
  };
  mocks.getAdminClient.mockReturnValue(admin);
  return stub;
}

function embedAll(texts: ReadonlyArray<string>) {
  return {
    embeddings: texts.map(() => [0.1, 0.2, 0.3]),
    totalTokens: texts.length * 5,
    requests: 1,
  };
}

function loggedText(...spies: Array<ReturnType<typeof vi.spyOn>>): string {
  return spies
    .flatMap((spy) => spy.mock.calls)
    .map((call) => call.map((part: unknown) => inspect(part, { depth: 6 })).join(' '))
    .join('\n');
}

/** Reasons from the route's structured failure log lines. */
function loggedReasons(spy: ReturnType<typeof vi.spyOn>): Array<string> {
  return spy.mock.calls.flatMap((call) => {
    try {
      const line = JSON.parse(String(call[0])) as { reason?: string };
      return line.reason ? [line.reason] : [];
    } catch {
      return [];
    }
  });
}

describe('POST /api/ai/sources/upload', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.chunkOverride.current = null;
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.getAuthedSupabase.mockResolvedValue({
      user: { id: 'admin-1' },
      role: 'admin',
      error: null,
    });
    mocks.enforceRateLimit.mockResolvedValue(null);
    mocks.insertAuditRow.mockResolvedValue(true);
    mocks.embedTexts.mockImplementation(async (texts: ReadonlyArray<string>) => embedAll(texts));
  });

  describe('indexing a .docx', () => {
    it('extracts the real text, chunks it, and returns the confirmed ready row', async () => {
      const admin = setupAdmin();
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, SECRET_FILE_NAME, DOCX_MIME));

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({
        data: {
          id: SOURCE_ID,
          fileName: SECRET_FILE_NAME,
          fileType: 'docx',
          uploadedAt: '2026-12-13T00:00:00.000Z',
          uploadedBy: 'admin-1',
          status: 'ready',
          accessLevel: 'all',
          title: 'Leave policy',
          description: null,
          sourceType: 'docx',
          filePath: 'knowledge-sources/docx/1_stored.docx',
          tags: [],
          isActive: true,
        },
      });
      expect(admin.statusUpdates).toEqual(['ready']);

      const rows = admin.insertedEmbeddings[0] ?? [];
      expect(rows.length).toBeGreaterThan(1);
      expect(rows.map((r) => r.chunk_index)).toEqual(rows.map((_, i) => i));
      const embeddedInputs = mocks.embedTexts.mock.calls[0]?.[0] as Array<string>;
      expect(embeddedInputs).toHaveLength(rows.length);
      for (const row of rows) {
        const text = String(row.chunk_text);
        expect(text).toContain('Harbour Street');
        expect(text).not.toContain('PK'); // ZIP signature of the raw bytes
        expect(text).not.toMatch(/<\/?w:|<[a-z]+[ >]/); // no XML left over
        expect(row.source_id).toBe(SOURCE_ID);
      }
      expect(rows[0]?.chunk_text).toContain(LEAVE_PHRASE);
    });

    it('stores the file under the canonical type and writes the audit row before indexing', async () => {
      const admin = setupAdmin();
      const docx = await buildDocx(longPolicyParagraphs());

      // The browser reported no type: the extension and verified bytes decide.
      await POST(uploadRequest(docx, SECRET_FILE_NAME, ''));

      const [path, , uploadOptions] = admin.upload.mock.calls[0] as [
        string,
        unknown,
        { contentType: string },
      ];
      expect(path).toMatch(/^knowledge-sources\/docx\/\d+_payroll-q4-private\.docx$/);
      expect(uploadOptions.contentType).toBe(DOCX_MIME);
      expect(admin.sourceInsert.mock.calls[0]?.[0]).toMatchObject({
        source_type: 'docx',
        mime_type: DOCX_MIME,
      });
      expect(mocks.insertAuditRow).toHaveBeenCalledOnce();
      expect(mocks.insertAuditRow.mock.calls[0]?.[1]).toEqual({
        table_name: 'knowledge_sources',
        record_id: SOURCE_ID,
        operation: 'INSERT',
        performed_by: 'admin-1',
        action: 'upload_knowledge_source',
        metadata: {
          title: 'Leave policy',
          source_type: 'docx',
          file_name: SECRET_FILE_NAME,
          file_size: docx.length,
        },
      });
      expect(mocks.insertAuditRow.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.embedTexts.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
      );
    });

    it('reads the .docx in the Worker before anything is stored', async () => {
      const admin = setupAdmin();
      const docx = await buildDocx(longPolicyParagraphs());

      await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(extractDocxText).toHaveBeenCalledTimes(1);
      expect(vi.mocked(extractDocxText).mock.invocationCallOrder[0]).toBeLessThan(
        admin.upload.mock.invocationCallOrder[0] ?? Number.NEGATIVE_INFINITY
      );
    });

    it('rejects a .docx the Worker cannot read with a 400 and stores nothing', async () => {
      const admin = setupAdmin();
      vi.mocked(extractDocxText).mockResolvedValueOnce({
        ok: false,
        kind: 'unreadable',
        reason: 'extraction_failed',
      });
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));
      const body = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(body.error).toMatch(/could not be read/);
      expect(admin.upload).not.toHaveBeenCalled();
      expect(admin.sourceInsert).not.toHaveBeenCalled();
      expect(admin.insertedEmbeddings).toEqual([]);
    });

    it('answers 503 when Word files cannot be read right now, and stores nothing', async () => {
      const admin = setupAdmin();
      vi.mocked(extractDocxText).mockResolvedValueOnce({ ok: false, kind: 'unavailable' });
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));
      const body = (await response.json()) as { error: string };

      expect(response.status).toBe(503);
      expect(body.error).toMatch(/cannot be read right now/);
      expect(admin.upload).not.toHaveBeenCalled();
      expect(admin.sourceInsert).not.toHaveBeenCalled();
    });

    it('marks the source error when the Worker had to cut the text at the cap', async () => {
      const admin = setupAdmin();
      vi.mocked(extractDocxText).mockResolvedValueOnce({
        ok: true,
        text: `${LEAVE_PHRASE}. `.repeat(10),
        truncated: true,
      });
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));
      const body = (await response.json()) as { data: { status: string } };

      expect(response.status).toBe(201);
      expect(body.data.status).toBe('error');
      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['text_too_large']);
      expect(mocks.embedTexts).not.toHaveBeenCalled();
    });
  });

  describe('file type validation', () => {
    it('rejects a legacy .doc with a clear 400 before storing anything', async () => {
      const admin = setupAdmin();
      const legacy = Buffer.from('\xd0\xcf\x11\xe0 not a zip', 'latin1');

      const response = await POST(uploadRequest(legacy, 'old-policy.doc', 'application/msword'));
      const body = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(body.error).toMatch(/\.doc/);
      expect(body.error).toMatch(/\.docx/);
      expect(admin.upload).not.toHaveBeenCalled();
      expect(admin.sourceInsert).not.toHaveBeenCalled();
      expect(admin.insertedEmbeddings).toEqual([]);
    });

    it('also rejects a Word MIME type that has no .docx name', async () => {
      const admin = setupAdmin();

      const response = await POST(
        uploadRequest(Buffer.from('legacy'), 'old-policy', 'application/msword')
      );
      const body = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(body.error).toMatch(/save it as \.docx/);
      expect(admin.upload).not.toHaveBeenCalled();
    });

    it('rejects an extensionless file even when its MIME type says .docx', async () => {
      const admin = setupAdmin();
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy', DOCX_MIME));
      const body = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(body.error).toMatch(/not allowed/);
      expect(admin.upload).not.toHaveBeenCalled();
      expect(admin.sourceInsert).not.toHaveBeenCalled();
    });

    it('rejects ZIP bytes named .txt instead of indexing them as text', async () => {
      const admin = setupAdmin();
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'notes.txt', 'text/plain'));

      expect(response.status).toBe(400);
      expect(admin.upload).not.toHaveBeenCalled();
      expect(mocks.embedTexts).not.toHaveBeenCalled();
    });

    it('rejects a declared MIME type that conflicts with the extension', async () => {
      const admin = setupAdmin();
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', 'application/pdf'));
      const body = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(body.error).toMatch(/does not match/);
      expect(admin.upload).not.toHaveBeenCalled();
    });

    it('does not fall back to the PDF parser for bytes that are not a PDF', async () => {
      const admin = setupAdmin();

      const response = await POST(
        uploadRequest(Buffer.from('<html>not a pdf</html>'), 'scan.pdf', 'application/pdf')
      );

      expect(response.status).toBe(400);
      expect(admin.upload).not.toHaveBeenCalled();
    });

    it('rejects a .docx name on bytes that are not a Word package', async () => {
      const admin = setupAdmin();

      const response = await POST(
        uploadRequest(Buffer.from('plainly not a zip archive at all'), 'broken.docx', DOCX_MIME)
      );
      const body = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(body.error).toMatch(/not a valid \.docx/);
      expect(admin.upload).not.toHaveBeenCalled();
    });
  });

  describe('decompression budget', () => {
    it('rejects a high-ratio .docx before mammoth or storage see it', async () => {
      const admin = setupAdmin();
      const bomb = new JSZip();
      bomb.file('[Content_Types].xml', '<Types/>');
      bomb.file('word/document.xml', '<w:document/>');
      bomb.file('word/media/bomb.bin', new Uint8Array(21 * MIB)); // over the 20 MiB entry cap
      const bytes = await bomb.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
      expect(bytes.length).toBeLessThan(MIB); // tiny upload, 21 MiB once inflated

      const response = await POST(uploadRequest(bytes, 'leave-policy.docx', DOCX_MIME));
      const body = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(body.error).toMatch(/too large once unpacked/);
      // The Worker's package check refused it before mammoth ran.
      await expect(vi.mocked(extractDocxText).mock.results[0]?.value).resolves.toEqual({
        ok: false,
        kind: 'unreadable',
        reason: 'entry_too_large',
      });
      expect(admin.upload).not.toHaveBeenCalled();
      expect(admin.sourceInsert).not.toHaveBeenCalled();
    });
  });

  describe('every outcome leaves a terminal status', () => {
    it('marks the source error when the extracted text is too short', async () => {
      const admin = setupAdmin();
      const docx = await buildDocx(['Too short']);

      const response = await POST(uploadRequest(docx, 'tiny.docx', DOCX_MIME));
      const body = (await response.json()) as { data: { status: string } };

      expect(response.status).toBe(201);
      expect(body.data.status).toBe('error');
      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['text_too_short']);
      expect(admin.insertedEmbeddings).toEqual([]);
      expect(mocks.embedTexts).not.toHaveBeenCalled();
    });

    it('marks the source error when the text is over the length cap', async () => {
      const admin = setupAdmin();
      const huge = Buffer.from('a'.repeat(2_000_001));

      await POST(uploadRequest(huge, 'huge.txt', 'text/plain'));

      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['text_too_large']);
      expect(mocks.embedTexts).not.toHaveBeenCalled();
    });

    it('marks the source error when the text produces no chunks', async () => {
      const admin = setupAdmin();
      mocks.chunkOverride.current = () => ({ chunks: [] });
      const docx = await buildDocx(longPolicyParagraphs());

      await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['no_chunks']);
      expect(mocks.embedTexts).not.toHaveBeenCalled();
    });

    it('marks the source error when there are more chunks than the cap', async () => {
      const admin = setupAdmin();
      mocks.chunkOverride.current = () => ({ chunks: new Array(2_001).fill({}) });
      const docx = await buildDocx(longPolicyParagraphs());

      await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['too_many_chunks']);
      expect(mocks.embedTexts).not.toHaveBeenCalled();
    });

    it('inserts nothing and marks the source error when embedding fails', async () => {
      const admin = setupAdmin();
      mocks.embedTexts.mockRejectedValue(new Error(`provider echoed ${LEAVE_PHRASE}`));
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));
      const body = (await response.json()) as { data: { status: string } };

      expect(body.data.status).toBe('error');
      expect(admin.insertedEmbeddings).toEqual([]);
      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['embedding_failed']);
    });

    it('inserts nothing when a vector is missing or empty', async () => {
      const admin = setupAdmin();
      mocks.embedTexts.mockImplementation(async (texts: ReadonlyArray<string>) => {
        const batch = embedAll(texts);
        batch.embeddings[1] = [];
        return batch;
      });
      const docx = await buildDocx(longPolicyParagraphs());

      await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(admin.insertedEmbeddings).toEqual([]);
      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['embedding_failed']);
    });

    it('inserts nothing when fewer vectors come back than chunks', async () => {
      const admin = setupAdmin();
      mocks.embedTexts.mockImplementation(async (texts: ReadonlyArray<string>) =>
        embedAll(texts.slice(0, -1))
      );
      const docx = await buildDocx(longPolicyParagraphs());

      await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(admin.insertedEmbeddings).toEqual([]);
      expect(admin.statusUpdates).toEqual(['error']);
    });

    it('embeds in batches of at most 36 inputs', async () => {
      setupAdmin();
      const docx = await buildDocx(longPolicyParagraphs());

      await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(mocks.embedTexts.mock.calls[0]?.[1]).toMatchObject({ batchSize: 36 });
    });

    it('marks the source error when the embedding insert fails', async () => {
      const admin = setupAdmin({ embeddingInsertError: { code: '23505', message: 'boom' } });
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));
      const body = (await response.json()) as { data: { status: string } };

      expect(body.data.status).toBe('error');
      expect(admin.insertedEmbeddings).toHaveLength(1);
      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['insert_failed']);
    });
  });

  describe('time budget', () => {
    it('exports an explicit maxDuration to budget against', () => {
      expect(maxDuration).toBe(60);
    });

    it('fails with a fixed reason instead of embedding when the budget is already spent', async () => {
      const admin = setupAdmin();
      const docx = await buildDocx(longPolicyParagraphs());
      const request = uploadRequest(docx, 'leave-policy.docx', DOCX_MIME);
      // The route's first clock read is its start time: pretend 55 s have already passed.
      const now = vi.spyOn(Date, 'now').mockReturnValueOnce(Date.now() - 55_000);

      const response = await POST(request);
      now.mockRestore();
      const body = (await response.json()) as { data: { status: string } };

      expect(body.data.status).toBe('error');
      expect(mocks.embedTexts).not.toHaveBeenCalled();
      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['time_budget_exceeded']);
    });

    it('does not insert when embedding finishes after the deadline', async () => {
      const admin = setupAdmin();
      const realNow = Date.now.bind(Date);
      let offsetMs = 0;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
      mocks.embedTexts.mockImplementation(async (texts: ReadonlyArray<string>) => {
        offsetMs = 55_000; // the provider was slow: the budget is spent by the time it answers
        return embedAll(texts);
      });
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));
      now.mockRestore();
      const body = (await response.json()) as { data: { status: string } };

      expect(body.data.status).toBe('error');
      expect(admin.insertedEmbeddings).toEqual([]);
      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['time_budget_exceeded']);
    });

    it('stops embedding at the deadline and still writes error', async () => {
      const admin = setupAdmin();
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 5);
        return controller.signal;
      });
      mocks.embedTexts.mockImplementation(
        (_texts: ReadonlyArray<string>, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(new Error(RAW_ERROR_TEXT)));
          })
      );
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));
      const body = (await response.json()) as { data: { status: string } };
      const timeoutCalls = timeout.mock.calls.length;
      timeout.mockRestore();

      expect(timeoutCalls).toBe(1);
      expect(body.data.status).toBe('error');
      expect(admin.insertedEmbeddings).toEqual([]);
      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['time_budget_exceeded']);
    });
  });

  describe('confirmed terminal status', () => {
    it('removes the chunks, tries error, and returns 500 when the ready write fails', async () => {
      const admin = setupAdmin({ statusWriteFails: 'ready' });
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Failed to finalize knowledge source' });
      expect(admin.insertedEmbeddings).toHaveLength(1);
      expect(admin.embeddingDeletes).toEqual([SOURCE_ID]);
      expect(admin.statusAttempts).toEqual(['ready', 'error']);
      expect(admin.statusUpdates).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['status_write_failed']);
    });

    it('returns 500 when even the error write fails, after removing any chunks', async () => {
      const admin = setupAdmin({ statusWriteFails: 'all' });
      const docx = await buildDocx(['Too short']);

      const response = await POST(uploadRequest(docx, 'tiny.docx', DOCX_MIME));

      expect(response.status).toBe(500);
      expect(admin.embeddingDeletes).toEqual([SOURCE_ID]);
      expect(admin.statusAttempts).toEqual(['error']);
      expect(loggedReasons(errorSpy)).toEqual(['text_too_short', 'status_write_failed']);
    });

    it.each(['error', 'throws'] as const)(
      'logs cleanup_failed and still returns 500 when deleting the chunks %s',
      async (chunkDeleteFails) => {
        const admin = setupAdmin({ statusWriteFails: 'ready', chunkDeleteFails });
        const docx = await buildDocx(longPolicyParagraphs());

        const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

        expect(response.status).toBe(500);
        expect(admin.embeddingDeletes).toEqual([SOURCE_ID]);
        expect(loggedReasons(errorSpy)).toEqual(['cleanup_failed', 'status_write_failed']);
        expect(loggedText(errorSpy)).not.toContain('raw-driver-detail');
      }
    );

    it('does not log cleanup_failed when the chunks were deleted', async () => {
      setupAdmin({ statusWriteFails: 'ready' });
      const docx = await buildDocx(longPolicyParagraphs());

      await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(loggedReasons(errorSpy)).toEqual(['status_write_failed']);
    });

    it('returns 500 when the status write throws', async () => {
      const admin = setupAdmin({ statusWriteThrows: true });
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(response.status).toBe(500);
      expect(admin.embeddingDeletes).toEqual([SOURCE_ID]);
    });
  });

  describe('logs and responses carry no file name, error text, document text or id', () => {
    const cases: Array<{
      name: string;
      options: AdminOptions;
      prepare?: () => void;
      reason: string;
      status: number;
    }> = [
      {
        name: 'storage upload failure',
        options: { uploadError: { message: RAW_ERROR_TEXT } },
        reason: 'storage_upload_failed',
        status: 500,
      },
      {
        name: 'source insert failure',
        options: { sourceInsertError: { code: '23505', message: RAW_ERROR_TEXT } },
        reason: 'source_insert_failed',
        status: 500,
      },
      {
        name: 'status write failure',
        options: { statusWriteFails: 'all' },
        reason: 'status_write_failed',
        status: 500,
      },
      {
        name: 'unexpected error',
        options: { getBucketThrows: new Error(`${RAW_ERROR_TEXT} ${SECRET_FILE_NAME}`) },
        reason: 'unexpected_error',
        status: 500,
      },
      {
        name: 'embedding provider failure',
        options: {},
        prepare: () =>
          mocks.embedTexts.mockRejectedValue(new Error(`${RAW_ERROR_TEXT} ${LEAVE_PHRASE}`)),
        reason: 'embedding_failed',
        status: 201,
      },
      {
        name: 'insert failure',
        options: { embeddingInsertError: { code: '23505', message: RAW_ERROR_TEXT } },
        reason: 'insert_failed',
        status: 201,
      },
    ];

    it.each(cases)('$name', async ({ options, prepare, reason, status }) => {
      setupAdmin(options);
      prepare?.();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, SECRET_FILE_NAME, DOCX_MIME));
      const responseText = JSON.stringify(await response.json());
      const logs = loggedText(errorSpy, warn, info);
      warn.mockRestore();
      info.mockRestore();

      expect(response.status).toBe(status);
      expect(loggedReasons(errorSpy)).toContain(reason);
      // A 201 legitimately carries the source's own fields, so only its logs are checked.
      const haystack = status === 201 ? logs : logs + responseText;
      for (const forbidden of [
        'payroll-q4-private',
        'raw-driver-detail',
        LEAVE_PHRASE,
        'Harbour Street',
        SOURCE_ID,
      ]) {
        expect(haystack).not.toContain(forbidden);
      }
    });
  });

  describe('access and limits', () => {
    it('keeps the admin check', async () => {
      const admin = setupAdmin();
      mocks.getAuthedSupabase.mockResolvedValue({
        user: { id: 'user-1' },
        role: 'employee',
        error: null,
      });
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(response.status).toBe(403);
      expect(admin.upload).not.toHaveBeenCalled();
    });

    it('keeps the rate limit', async () => {
      const admin = setupAdmin();
      mocks.enforceRateLimit.mockResolvedValue(new Response(null, { status: 429 }));
      const docx = await buildDocx(longPolicyParagraphs());

      const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

      expect(response.status).toBe(429);
      expect(admin.upload).not.toHaveBeenCalled();
    });
  });
});
