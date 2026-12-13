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

  it('falls back to a placeholder when Word files cannot be read right now', async () => {
    vi.mocked(extractDocxText).mockResolvedValueOnce({ ok: false, kind: 'unavailable' });
    const doc = new Document({ sections: [{ children: [new Paragraph('Jordan Vale')] }] });

    await POST(
      importRequest([
        { name: 'Casey_Moss.docx', bytes: new Uint8Array(await Packer.toBuffer(doc)) },
      ])
    );

    expect(mocks.inserted[0]?.email).toMatch(/@placeholder\.local$/);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('stops reading Word files once 60 s have passed since the import loop started', async () => {
    let now = 1_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      vi.mocked(extractDocxText).mockImplementationOnce(async () => {
        now += 60_001; // the first file used up the budget
        return { ok: true, text: 'Jordan Vale', truncated: false };
      });
      const files = ['a.docx', 'b.docx', 'c.docx'].map((name) => ({
        name,
        bytes: new Uint8Array(Buffer.from('not read')),
      }));

      const response = await POST(importRequest(files));
      const body = (await response.json()) as { data: { summary: { queued: number } } };

      expect(extractDocxText).toHaveBeenCalledTimes(1);
      expect(extractDocxText).toHaveBeenCalledWith(expect.any(Uint8Array), { timeoutMs: 8_000 });
      expect(body.data.summary.queued).toBe(3);
      expect(
        mocks.inserted.slice(1).every((row) => String(row.email).endsWith('@placeholder.local'))
      ).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('gives a file only what is left of the budget', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      vi.mocked(extractDocxText).mockImplementationOnce(async () => {
        now += 55_000;
        return { ok: false, kind: 'unreadable', reason: 'extraction_failed' };
      });
      vi.mocked(extractDocxText).mockImplementationOnce(async () => ({
        ok: false,
        kind: 'unreadable',
        reason: 'extraction_failed',
      }));
      const files = ['a.docx', 'b.docx'].map((name) => ({ name, bytes: new Uint8Array(4) }));

      await POST(importRequest(files));

      expect(vi.mocked(extractDocxText).mock.calls.map(([, options]) => options)).toEqual([
        { timeoutMs: 8_000 },
        { timeoutMs: 5_000 },
      ]);
    } finally {
      clock.mockRestore();
    }
  });
});
