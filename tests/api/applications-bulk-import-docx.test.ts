// @vitest-environment node
import { Document, Packer, Paragraph } from 'docx';
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Bulk import reads Word résumés only for contact details, through the isolated Worker with a
 * short per-file deadline. Real extraction; auth, storage, database and Inngest are stubbed.
 */

const mocks = vi.hoisted(() => ({
  inserted: [] as Array<Record<string, unknown>>,
  send: vi.fn(),
}));

vi.mock('@/app/api/jobs/_lib', () => ({
  getAuthedSupabase: async () => ({
    user: { id: 'user-1' },
    role: 'admin',
    hasAtsGrant: false,
    error: null,
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            is: () => ({ single: async () => ({ data: { id: 'job-1', title: 'Barista' } }) }),
          }),
        }),
      }),
    },
  }),
  hasAtsAccess: () => true,
}));
vi.mock('@/lib/api/rate-limit', () => ({
  RATE_LIMITS: { bulkImports: 'bulkImports' },
  enforceRateLimit: async () => null,
}));
vi.mock('@/lib/audit', () => ({ insertAuditRow: vi.fn(async () => undefined) }));
vi.mock('@/lib/storage/upload-staging.server', () => ({
  resolveStagedFormData: async (formData: FormData) => formData,
}));
vi.mock('@/lib/inngest/client', () => ({ inngest: { send: mocks.send } }));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => ({
    storage: { from: () => ({ upload: async () => ({ error: null }) }) },
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        mocks.inserted.push(row);
        return { select: () => ({ single: async () => ({ data: { id: 'app-1' }, error: null }) }) };
      },
    }),
  }),
}));
vi.mock('@/lib/docx/extract-docx-text.server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/docx/extract-docx-text.server')>();
  return { ...actual, extractDocxText: vi.fn(actual.extractDocxText) };
});
vi.mock('@/lib/observability/logger', () => ({ logEvent: vi.fn() }));

import { POST } from '@/app/api/applications/bulk-import/route';
import { extractDocxText } from '@/lib/docx/extract-docx-text.server';

const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function importRequest(files: Array<{ name: string; bytes: Uint8Array }>): NextRequest {
  const formData = new FormData();
  formData.append('job_posting_id', 'job-1');
  for (const file of files)
    formData.append('files', new File([file.bytes], file.name, { type: DOCX_TYPE }));
  return { formData: async () => formData } as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.inserted.length = 0;
});

describe('bulk import with .docx résumés', () => {
  it('reads contact details from a real Word file through the Worker', async () => {
    const doc = new Document({
      sections: [
        { children: [new Paragraph('Jordan Vale'), new Paragraph('jordan.vale@aurora-cafe.test')] },
      ],
    });
    const response = await POST(
      importRequest([{ name: 'cv.docx', bytes: new Uint8Array(await Packer.toBuffer(doc)) }])
    );

    expect(response.status).toBe(200);
    expect(extractDocxText).toHaveBeenCalledWith(expect.any(Uint8Array), { timeoutMs: 8_000 });
    expect(mocks.inserted[0]).toMatchObject({ email: 'jordan.vale@aurora-cafe.test' });
  });

  it('still imports a Word file the Worker cannot read, with a placeholder identity', async () => {
    const response = await POST(
      importRequest([{ name: 'Casey_Moss.docx', bytes: new Uint8Array(Buffer.from('not a zip')) }])
    );
    const body = (await response.json()) as { data: { summary: { queued: number } } };

    expect(body.data.summary.queued).toBe(1);
    expect(mocks.inserted[0]?.email).toMatch(/@placeholder\.local$/);
    expect(mocks.inserted[0]?.full_name).toBe('Casey Moss');
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
});
