import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: vi.fn() }));

import { GET } from '@/app/api/cron/uhp-staging-sweep/route';
import { createSupabaseAdminClient } from '@/lib/supabase/server';

const insert = vi.fn();
const remove = vi.fn();
const list = vi.fn();

function req(headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/cron/uhp-staging-sweep', {
    headers,
  }) as unknown as NextRequest;
}

const SECRET = randomUUID();

describe('GET /api/cron/uhp-staging-sweep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    insert.mockResolvedValue({ error: null });
    remove.mockResolvedValue({ error: null });
    list.mockResolvedValue({ data: [], error: null });
    vi.mocked(createSupabaseAdminClient).mockReturnValue({
      storage: { from: vi.fn(() => ({ list, remove })) },
      from: vi.fn(() => ({ insert })),
    } as unknown as ReturnType<typeof createSupabaseAdminClient>);
  });

  async function expect401(r: NextRequest) {
    expect((await GET(r)).status).toBe(401);
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  }

  it('401 with no CRON_SECRET configured', async () => {
    process.env.CRON_SECRET = '';
    await expect401(req({ authorization: 'Bearer ' }));
  });
  it('401 with no CRON_SECRET at all', async () => {
    // biome-ignore lint/performance/noDelete: unset env var, not assignment of "undefined"
    delete process.env.CRON_SECRET;
    await expect401(req({ authorization: 'Bearer undefined' }));
  });
  it('401 with a missing header', async () => expect401(req()));
  it('401 with a wrong secret', async () =>
    expect401(req({ authorization: `Bearer ${randomUUID()}` })));
  it('401 with the wrong scheme', async () => expect401(req({ authorization: `Basic ${SECRET}` })));
  it('401 with x-vercel-cron alone', async () => expect401(req({ 'x-vercel-cron': '1' })));

  it('sweeps, writes one count-only audit row and returns counts without paths', async () => {
    const u = '00000000-0000-4000-8000-000000000001';
    const file = '00000000-0000-4000-8000-000000000002-a.png';
    const old = new Date(Date.now() - 48 * 3600_000).toISOString();
    list.mockImplementation(async (prefix: string) => {
      if (prefix === '') return { data: [{ name: u, id: null }], error: null };
      if (prefix === `${u}/uhp`)
        return { data: [{ name: file, id: 'x', created_at: old }], error: null };
      return { data: [], error: null };
    });
    const res = await GET(req({ authorization: `Bearer ${SECRET}` }));
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain(u);
    expect(text).not.toContain(file);
    for (const k of ['foldersScanned', 'candidates', 'deleted', 'failed', 'capped'])
      expect(text).toContain(k);
    expect(remove).toHaveBeenCalledWith([`${u}/uhp/${file}`]);
    expect(insert).toHaveBeenCalledTimes(1);
    const row = insert.mock.calls[0]?.[0];
    const rows = Array.isArray(row) ? row : [row];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'sweep_uhp_staged_uploads' });
    const auditText = JSON.stringify(rows[0]);
    expect(auditText).not.toContain(u);
    expect(auditText).not.toContain(file);
  });

  it('still succeeds when the audit insert fails', async () => {
    insert.mockResolvedValue({ error: { message: 'boom' } });
    const res = await GET(req({ authorization: `Bearer ${SECRET}` }));
    expect(res.status).toBe(200);
  });
});
