// @vitest-environment node
import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Bulk import with staged files (how the browser sends them, since Vercel caps request bodies at
 * 4.5 MB): each staged file is downloaded only when its turn comes, and its staged object is
 * removed straight after, so the request holds one résumé at a time instead of up to 50.
 */

const USER_ID = randomUUID();
const mocks = vi.hoisted(() => ({
  events: [] as Array<string>,
  inFlight: { now: 0, max: 0 },
  sizes: new Map<string, number>(),
  send: vi.fn(),
  inserts: [] as Array<Record<string, unknown>>,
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
vi.mock('@/lib/inngest/client', () => ({ inngest: { send: mocks.send } }));
vi.mock('@/lib/observability/logger', () => ({ logEvent: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: USER_ID } } }) },
  }),
  createSupabaseAdminClient: () => ({
    storage: {
      from: (bucket: string) => ({
        download: async (path: string) => {
          const name = path.slice(path.lastIndexOf('-') + 1);
          mocks.inFlight.now += 1;
          mocks.inFlight.max = Math.max(mocks.inFlight.max, mocks.inFlight.now);
          mocks.events.push(`download:${name}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          mocks.inFlight.now -= 1;
          const size = mocks.sizes.get(name) ?? 10;
          return { data: new Blob([new Uint8Array(size)]), error: null };
        },
        remove: async (paths: Array<string>) => {
          for (const path of paths)
            mocks.events.push(`remove:${path.slice(path.lastIndexOf('-') + 1)}`);
          return { data: [], error: null };
        },
        upload: async (path: string) => {
          mocks.events.push(`store:${bucket}`);
          return { error: null, path };
        },
      }),
    },
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        mocks.inserts.push(row);
        return {
          select: () => ({ single: async () => ({ data: { id: randomUUID() }, error: null }) }),
        };
      },
    }),
  }),
}));

import { POST } from '@/app/api/applications/bulk-import/route';
import { STAGED_FIELD_PREFIX, buildStagedKey } from '@/lib/storage/upload-staging';

function stagedImport(names: Array<string>): NextRequest {
  const formData = new FormData();
  formData.append('job_posting_id', 'job-1');
  for (const name of names) {
    formData.append(
      `${STAGED_FIELD_PREFIX}files`,
      JSON.stringify({
        path: buildStagedKey(USER_ID, undefined, randomUUID(), name),
        name,
        type: 'application/pdf',
      })
    );
  }
  return { formData: async () => formData } as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  mocks.inserts.length = 0;
  mocks.inFlight.now = 0;
  mocks.inFlight.max = 0;
  mocks.sizes.clear();
  mocks.send.mockImplementation(async () => {
    mocks.events.push('send');
    return { ids: ['evt'] };
  });
});

describe('bulk import of staged files', () => {
  it('downloads, handles and releases each file before reading the next', async () => {
    const response = await POST(stagedImport(['a.pdf', 'b.pdf', 'c.pdf']));

    expect(response.status).toBe(200);
    expect(mocks.inFlight.max).toBe(1);
    // Each staged object is removed as soon as it has been read, before the next download.
    expect(mocks.events).toEqual([
      'download:a.pdf',
      'remove:a.pdf',
      'store:applications',
      'send',
      'download:b.pdf',
      'remove:b.pdf',
      'store:applications',
      'send',
      'download:c.pdf',
      'remove:c.pdf',
      'store:applications',
      'send',
    ]);
  });

  it('each row is inserted queued under a fresh generation, and its event carries it', async () => {
    await POST(stagedImport(['a.pdf', 'b.pdf']));

    const generations = mocks.inserts.map((row) => row.ai_evaluation_generation);
    expect(mocks.inserts.map((row) => row.ai_evaluation_status)).toEqual(['queued', 'queued']);
    expect(new Set(generations).size).toBe(2);
    expect(mocks.send.mock.calls.map(([payload]) => payload)).toEqual(
      generations.map((generation) => ({
        id: `ats-resume-upload-${generation}`,
        name: 'ats/resume.upload',
        data: expect.objectContaining({ generation }),
      }))
    );
  });

  it('a staged file over the limit is reported once read, and the rest are still imported', async () => {
    mocks.sizes.set('big.pdf', 10 * 1024 * 1024 + 1);

    const response = await POST(stagedImport(['a.pdf', 'big.pdf', 'c.pdf']));
    const body = (await response.json()) as {
      data: { summary: { queued: number; failed: number }; errors: Array<{ error: string }> };
    };

    expect(body.data.summary).toMatchObject({ queued: 2, failed: 1 });
    expect(body.data.errors[0]?.error).toMatch(/exceeds 10MB/);
    // The oversized file was released without being stored.
    expect(mocks.events.filter((e) => e.startsWith('store'))).toHaveLength(2);
    expect(mocks.events).toContain('remove:big.pdf');
  });

  it('removes staged objects it never read when the request stops early', async () => {
    const formData = new FormData();
    // No job posting: the route refuses before reading any file.
    formData.append(
      `${STAGED_FIELD_PREFIX}files`,
      JSON.stringify({
        path: buildStagedKey(USER_ID, undefined, randomUUID(), 'a.pdf'),
        name: 'a.pdf',
        type: 'application/pdf',
      })
    );
    const response = await POST({ formData: async () => formData } as unknown as NextRequest);

    expect(response.status).toBe(400);
    expect(mocks.events).toEqual(['remove:a.pdf']);
  });
});
