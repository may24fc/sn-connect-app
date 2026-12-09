import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getUser = vi.fn();
const createSignedUploadUrl = vi.fn();

vi.mock('@/lib/api/rate-limit', () => ({
  RATE_LIMITS: { uploads: {} },
  enforceRateLimit: vi.fn(async () => null),
}));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(async () => ({ auth: { getUser } })),
  createSupabaseAdminClient: vi.fn(() => ({
    storage: { from: vi.fn(() => ({ createSignedUploadUrl })) },
  })),
}));

import { POST } from '@/app/api/uploads/staging/route';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/uploads/staging', {
      method: 'POST',
      body: JSON.stringify(body),
    }) as unknown as NextRequest
  );
}

describe('POST /api/uploads/staging scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null });
    createSignedUploadUrl.mockImplementation(async (path: string) => ({
      data: { path, token: 't' },
      error: null,
    }));
  });

  it('issues <uid>/uhp/<uuid>-<name> for scope uhp', async () => {
    const res = await post({ files: [{ name: 'a b.png', size: 10 }], scope: 'uhp' });
    expect(res.status).toBe(200);
    expect(createSignedUploadUrl.mock.calls[0]?.[0]).toMatch(
      new RegExp(`^user-1/uhp/${UUID}-a_b\\.png$`)
    );
  });

  it('keeps <uid>/<uuid>-<name> without a scope', async () => {
    const res = await post({ files: [{ name: 'a.png', size: 10 }] });
    expect(res.status).toBe(200);
    expect(createSignedUploadUrl.mock.calls[0]?.[0]).toMatch(
      new RegExp(`^user-1/${UUID}-a\\.png$`)
    );
  });

  it('rejects an unknown scope with 400 and issues nothing', async () => {
    const res = await post({ files: [{ name: 'a.png', size: 10 }], scope: 'receipts' });
    expect(res.status).toBe(400);
    expect(createSignedUploadUrl).not.toHaveBeenCalled();
  });
});
