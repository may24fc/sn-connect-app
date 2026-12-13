import { inspect } from 'node:util';
import { Document, Packer, Paragraph } from 'docx';
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthedSupabase: vi.fn(),
  getAdminClient: vi.fn(),
  insertAuditRow: vi.fn(),
  generateBatchEmbeddings: vi.fn(),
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
  enforceRateLimit: vi.fn(async () => null),
}));
vi.mock('@/lib/storage/upload-staging.server', () => ({
  resolveStagedFormData: vi.fn(async (formData: FormData) => formData),
}));
vi.mock('@hr-portal/ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hr-portal/ai')>();
  return {
    ...actual,
    generateBatchEmbeddings: mocks.generateBatchEmbeddings,
    // Real chunker unless a test overrides it.
    chunkDocument: (...args: Parameters<typeof actual.chunkDocument>) =>
      mocks.chunkOverride.current ? mocks.chunkOverride.current() : actual.chunkDocument(...args),
  };
});

import { POST } from '@/app/api/ai/sources/upload/route';

const SOURCE_ID = '55555555-5555-4555-8555-555555555555';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const LEAVE_PHRASE = 'Aurora Cafe staff accrue two leave days per month';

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

interface AdminStub {
  insertedEmbeddings: Array<Array<Record<string, unknown>>>;
  statusUpdates: Array<string>;
  upload: ReturnType<typeof vi.fn>;
  sourceInsert: ReturnType<typeof vi.fn>;
}

function setupAdmin(options?: { embeddingInsertError?: { code: string; message: string } }) {
  const stub: AdminStub = {
    insertedEmbeddings: [],
    statusUpdates: [],
    upload: vi.fn(async (path: string) => ({ data: { path }, error: null })),
    sourceInsert: vi.fn(),
  };
  const sourceRow = () => ({
    id: SOURCE_ID,
    title: 'Leave policy',
    source_type: 'docx',
    file_name: 'leave-policy.docx',
    file_path: 'knowledge-sources/docx/1_leave-policy.docx',
    created_at: '2026-12-13T00:00:00.000Z',
    created_by: 'admin-1',
    processing_status: stub.statusUpdates.at(-1) ?? 'pending',
    access_level: 'all',
    description: null,
    tags: [],
    is_active: true,
  });

  const admin = {
    storage: {
      getBucket: vi.fn(async () => ({ error: null })),
      createBucket: vi.fn(),
      from: vi.fn(() => ({ upload: stub.upload, remove: vi.fn(async () => ({ error: null })) })),
    },
    from: vi.fn((table: string) => {
      if (table === 'knowledge_embeddings') {
        return {
          insert: vi.fn(async (rows: Array<Record<string, unknown>>) => {
            stub.insertedEmbeddings.push(rows);
            return { error: options?.embeddingInsertError ?? null };
          }),
        };
      }
      return {
        insert: stub.sourceInsert.mockImplementation(() => ({
          select: () => ({ single: async () => ({ data: sourceRow(), error: null }) }),
        })),
        update: (values: { processing_status: string }) => ({
          eq: async () => {
            stub.statusUpdates.push(values.processing_status);
            return { error: null };
          },
        }),
        select: () => ({
          eq: () => ({ single: async () => ({ data: sourceRow(), error: null }) }),
        }),
      };
    }),
  };
  mocks.getAdminClient.mockReturnValue(admin);
  return stub;
}

function embedAll(inputs: Array<string>) {
  return {
    results: inputs.map((text) => ({ text, embedding: [0.1, 0.2, 0.3], tokenCount: 5 })),
    totalTokens: inputs.length * 5,
    successCount: inputs.length,
    failureCount: 0,
    errors: {},
  };
}

function loggedText(...spies: Array<ReturnType<typeof vi.spyOn>>): string {
  return spies
    .flatMap((spy) => spy.mock.calls)
    .map((call) => call.map((part: unknown) => inspect(part, { depth: 6 })).join(' '))
    .join('\n');
}

/** Reasons from the route's structured `ai_knowledge_index_failed` log lines. */
function loggedReasons(spy: ReturnType<typeof vi.spyOn>): Array<string> {
  return spy.mock.calls.flatMap((call) => {
    try {
      const line = JSON.parse(String(call[0])) as { event?: string; reason?: string };
      return line.event === 'ai_knowledge_index_failed' && line.reason ? [line.reason] : [];
    } catch {
      return [];
    }
  });
}

describe('POST /api/ai/sources/upload', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.chunkOverride.current = null;
    mocks.getAuthedSupabase.mockResolvedValue({
      user: { id: 'admin-1' },
      role: 'admin',
      error: null,
    });
    mocks.insertAuditRow.mockResolvedValue(true);
    mocks.generateBatchEmbeddings.mockImplementation(async (inputs: Array<string>) =>
      embedAll(inputs)
    );
  });

  it('extracts the real text of a .docx, chunks it and marks the source ready', async () => {
    const admin = setupAdmin();
    const docx = await buildDocx(longPolicyParagraphs());

    const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));
    const body = (await response.json()) as { data: { status: string; fileType: string } };

    expect(response.status).toBe(201);
    expect(body.data.status).toBe('ready');
    expect(body.data.fileType).toBe('docx');
    expect(admin.statusUpdates).toEqual(['ready']);

    const rows = admin.insertedEmbeddings[0] ?? [];
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.map((r) => r.chunk_index)).toEqual(rows.map((_, i) => i));
    const embeddedInputs = mocks.generateBatchEmbeddings.mock.calls[0]?.[0] as Array<string>;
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
    expect(mocks.generateBatchEmbeddings).not.toHaveBeenCalled();
  });

  it('marks the source error when the file is not a readable .docx', async () => {
    const admin = setupAdmin();

    const response = await POST(
      uploadRequest(Buffer.from('plainly not a zip archive at all'), 'broken.docx', DOCX_MIME)
    );

    expect(response.status).toBe(201);
    expect(admin.statusUpdates).toEqual(['error']);
    expect(loggedReasons(errorSpy)).toEqual(['extraction_failed']);
    expect(admin.insertedEmbeddings).toEqual([]);
  });

  it('marks the source error when the text produces no chunks', async () => {
    const admin = setupAdmin();
    mocks.chunkOverride.current = () => ({ chunks: [] });
    const docx = await buildDocx(longPolicyParagraphs());

    await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

    expect(admin.statusUpdates).toEqual(['error']);
    expect(loggedReasons(errorSpy)).toEqual(['no_chunks']);
    expect(mocks.generateBatchEmbeddings).not.toHaveBeenCalled();
  });

  it('inserts nothing and marks the source error when any chunk fails to embed', async () => {
    const admin = setupAdmin();
    mocks.generateBatchEmbeddings.mockImplementation(async (inputs: Array<string>) => {
      const batch = embedAll(inputs);
      batch.results[1] = { text: inputs[1] ?? '', embedding: [], tokenCount: 0 };
      return { ...batch, successCount: inputs.length - 1, failureCount: 1 };
    });
    const docx = await buildDocx(longPolicyParagraphs());

    const response = await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));
    const body = (await response.json()) as { data: { status: string } };

    expect(body.data.status).toBe('error');
    expect(admin.insertedEmbeddings).toEqual([]);
    expect(admin.statusUpdates).toEqual(['error']);
    expect(loggedReasons(errorSpy)).toEqual(['embedding_failed']);
  });

  it('marks the source error when the embedding insert fails', async () => {
    const admin = setupAdmin({ embeddingInsertError: { code: '23505', message: 'boom' } });
    const docx = await buildDocx(longPolicyParagraphs());

    await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

    expect(admin.insertedEmbeddings).toHaveLength(1);
    expect(admin.statusUpdates).toEqual(['error']);
    expect(loggedReasons(errorSpy)).toEqual(['insert_failed']);
  });

  it('marks the source error when embedding throws', async () => {
    const admin = setupAdmin();
    mocks.generateBatchEmbeddings.mockRejectedValue(new Error(`provider echoed ${LEAVE_PHRASE}`));
    const docx = await buildDocx(longPolicyParagraphs());

    await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));

    expect(admin.statusUpdates).toEqual(['error']);
    expect(loggedReasons(errorSpy)).toEqual(['processing_failed']);
    expect(admin.insertedEmbeddings).toEqual([]);
  });

  it('logs only the source id and a fixed reason, never document text or error objects', async () => {
    setupAdmin({ embeddingInsertError: { code: '23505', message: `dup ${LEAVE_PHRASE}` } });
    const spies = [
      errorSpy,
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
    ];
    mocks.generateBatchEmbeddings.mockRejectedValueOnce(
      new Error(`provider echoed ${LEAVE_PHRASE}`)
    );
    const docx = await buildDocx(longPolicyParagraphs());

    await POST(uploadRequest(docx, 'leave-policy.docx', DOCX_MIME));
    const output = loggedText(...spies);
    for (const spy of spies.slice(1)) spy.mockRestore();

    expect(output).toContain(SOURCE_ID);
    expect(output).not.toContain('provider echoed');
    expect(output).toContain('processing_failed');
    expect(output).not.toContain(LEAVE_PHRASE);
    expect(output).not.toContain('Harbour Street');
  });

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
});
