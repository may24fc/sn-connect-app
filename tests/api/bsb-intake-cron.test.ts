import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/bsb/drive', () => ({ listIntakeDocs: vi.fn() }));
vi.mock('@/lib/inngest/client', () => ({ inngest: { send: vi.fn() } }));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: vi.fn() }));

import { GET } from '@/app/api/cron/bsb-intake/route';
import { listIntakeDocs } from '@/lib/bsb/drive';
import { configuredIntakeFolders } from '@/lib/bsb/intake';
import { inngest } from '@/lib/inngest/client';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import type { NextRequest } from 'next/server';

const FIRST = '1-NUhLoTm7hHLdjvkpO5eCgLedgbOqmQh';
const SECOND = '1tzyeKvD-OCVlYdoTFaGI6SWvT9z8I454';
const VERSION = '2026-12-01T00:00:00.000Z';

function request(secret?: string) {
  return new Request('http://localhost/api/cron/bsb-intake', {
    headers: secret ? { Authorization: `Bearer ${secret}` } : {},
  }) as unknown as NextRequest;
}

describe('BSB automatic intake cron', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = 'local-test-secret';
    process.env.BSB_INTAKE_FOLDER_IDS = `${FIRST},${SECOND}`;
    vi.mocked(listIntakeDocs).mockImplementation(async (folderId) =>
      folderId === FIRST
        ? [
            { id: 'new-doc-00000000000001', modifiedTime: VERSION, folderPath: [FIRST] },
            { id: 'same-doc-0000000000001', modifiedTime: VERSION, folderPath: [FIRST] },
            { id: 'revoked-doc-000000001', modifiedTime: VERSION, folderPath: [FIRST] },
            { id: 'draft-doc-000000000001', modifiedTime: VERSION, folderPath: [FIRST] },
          ]
        : [{ id: 'second-doc-00000000001', modifiedTime: VERSION, folderPath: [SECOND] }]
    );
    vi.mocked(createSupabaseAdminClient).mockReturnValue({
      from: vi.fn((table: string) => ({
        select: vi.fn(() => ({
          in: vi.fn(async (_key: string, ids: string[]) => ({
            data:
              table === 'bsb_intake_failures'
                ? []
                : ids.includes('same-doc-0000000000001')
                  ? [
                      {
                        drive_file_id: 'same-doc-0000000000001',
                        decision: 'approved',
                        source_modified_at: VERSION,
                      },
                      {
                        drive_file_id: 'revoked-doc-000000001',
                        decision: 'revoked',
                        source_modified_at: VERSION,
                      },
                      {
                        drive_file_id: 'draft-doc-000000000001',
                        decision: 'draft',
                        source_modified_at: VERSION,
                      },
                    ]
                  : [],
            error: null,
          })),
        })),
      })),
    } as unknown as ReturnType<typeof createSupabaseAdminClient>);
    vi.mocked(inngest.send).mockResolvedValue({ ids: [] });
  });

  it('requires the configured cron secret', async () => {
    expect((await GET(request())).status).toBe(401);
    expect(listIntakeDocs).not.toHaveBeenCalled();
  });

  it('requires explicit folder IDs and rejects malformed configuration', async () => {
    expect(configuredIntakeFolders(`${FIRST},${FIRST},${SECOND}`)).toEqual([FIRST, SECOND]);
    process.env.BSB_INTAKE_FOLDER_IDS = 'not-a-folder';
    expect((await GET(request('local-test-secret'))).status).toBe(503);
    expect(listIntakeDocs).not.toHaveBeenCalled();
  });

  it('queues new and existing draft Docs, skipping unchanged approved or revoked rows', async () => {
    const response = await GET(request('local-test-secret'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ scanned: 5, queued: 3, skipped: 2 });
    expect(listIntakeDocs).toHaveBeenCalledWith(FIRST);
    expect(listIntakeDocs).toHaveBeenCalledWith(SECOND);
    expect(inngest.send).toHaveBeenCalledTimes(2);
    expect(inngest.send).toHaveBeenCalledWith([
      {
        name: 'bsb/document.discovered',
        data: { fileId: 'new-doc-00000000000001', folderPath: [FIRST], modifiedTime: VERSION },
      },
      {
        name: 'bsb/document.discovered',
        data: { fileId: 'draft-doc-000000000001', folderPath: [FIRST], modifiedTime: VERSION },
      },
    ]);
  });
});
