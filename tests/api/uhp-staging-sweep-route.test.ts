import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: vi.fn() }));

import { GET } from '@/app/api/cron/uhp-staging-sweep/route';
import { UHP_SWEEP_CURSOR_PATH } from '@/lib/storage/uhp-staging-sweep';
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
const download = vi.fn();
const upload = vi.fn();
const auditSelect = vi.fn();
const fromTable = vi.fn();
const readBlob = (b: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsText(b);
  });
const never = () => new Promise<never>(() => {});
const authed = () => req({ authorization: `Bearer ${SECRET}` });
const rootOffsets = () =>
  list.mock.calls.filter((c) => c[0] === '').map((c) => (c[1] as { offset: number }).offset);

describe('GET /api/cron/uhp-staging-sweep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    insert.mockResolvedValue({ error: null });
    download.mockResolvedValue({ data: null, error: { message: 'Object not found' } });
    upload.mockResolvedValue({ data: {}, error: null });
    remove.mockResolvedValue({ error: null });
    list.mockResolvedValue({ data: [], error: null });
    vi.mocked(createSupabaseAdminClient).mockReturnValue({
      storage: { from: vi.fn(() => ({ list, remove, download, upload })) },
      from: fromTable.mockImplementation(() => ({ insert, select: auditSelect })),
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

  describe('storage cursor', () => {
    const cursorBody = (text: string) => ({ data: { text: async () => text }, error: null });

    it('feeds a valid cursor into the sweep and reads it from the cursor object', async () => {
      download.mockResolvedValue(cursorBody(JSON.stringify({ nextOffset: 7 })));
      list.mockImplementation(async (prefix: string, o: { offset: number }) => ({
        data: prefix === '' && o.offset === 7 ? [{ name: 'junk', id: null }] : [],
        error: null,
      }));
      const res = await GET(authed());
      expect(res.status).toBe(200);
      expect(download).toHaveBeenCalledWith(UHP_SWEEP_CURSOR_PATH);
      expect(rootOffsets()[0]).toBe(7);
    });

    it.each([
      ['invalid JSON', '{nope'],
      ['negative', JSON.stringify({ nextOffset: -1 })],
      ['float', JSON.stringify({ nextOffset: 1.5 })],
      ['string', JSON.stringify({ nextOffset: '5' })],
      ['null', JSON.stringify({ nextOffset: null })],
      ['missing key', JSON.stringify({})],
      ['unsafe integer', '{"nextOffset":1e400}'],
    ])('uses 0 for %s', async (_l, text) => {
      download.mockResolvedValue(cursorBody(text));
      const res = await GET(authed());
      expect(res.status).toBe(200);
      expect(rootOffsets().length).toBeGreaterThan(0);
      expect(rootOffsets().every((o) => o === 0)).toBe(true);
    });

    it('uses 0 for a missing object and for a download error', async () => {
      download.mockResolvedValue({ data: null, error: { message: 'Object not found' } });
      expect((await GET(authed())).status).toBe(200);
      download.mockRejectedValue(new Error('boom'));
      expect((await GET(authed())).status).toBe(200);
      expect(rootOffsets().every((o) => o === 0)).toBe(true);
    });

    it('uploads the nextOffset the sweep returned, with upsert, and records it in the audit', async () => {
      const res = await GET(authed());
      const body = (await res.json()) as { nextOffset: number };
      expect(upload).toHaveBeenCalledTimes(1);
      const [path, blob, opts] = upload.mock.calls[0] as [string, Blob, { upsert: boolean }];
      expect(path).toBe(UHP_SWEEP_CURSOR_PATH);
      expect(opts.upsert).toBe(true);
      expect(JSON.parse(await readBlob(blob))).toEqual({ nextOffset: body.nextOffset });
      const row = insert.mock.calls[0]?.[0];
      const r = Array.isArray(row) ? row[0] : row;
      expect(r.metadata).toHaveProperty('nextOffset', body.nextOffset);
      expect(r.metadata).toHaveProperty('indeterminate');
      expect(body).toHaveProperty('indeterminate');
    });

    it('persists a non-zero cursor when the run is cut off by the deadline', async () => {
      vi.useFakeTimers();
      try {
        const junk = Array.from({ length: 100 }, (_, i) => ({ name: `junk-${i}`, id: null }));
        list.mockImplementation((_p: string, o: { offset: number }) =>
          o.offset === 0 ? Promise.resolve({ data: junk, error: null }) : never()
        );
        const p = GET(authed());
        await vi.advanceTimersByTimeAsync(41_000);
        await vi.advanceTimersByTimeAsync(6_000);
        const res = await p;
        vi.useRealTimers();
        expect(res.status).toBe(200);
        const [, blob] = upload.mock.calls[0] as [string, Blob];
        expect(JSON.parse(await readBlob(blob))).toEqual({ nextOffset: 100 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('never selects from audit_logs', async () => {
      download.mockResolvedValue(cursorBody(JSON.stringify({ nextOffset: 3 })));
      await GET(authed());
      expect(auditSelect).not.toHaveBeenCalled();
      for (const call of fromTable.mock.calls) expect(call[0]).toBe('audit_logs');
    });
  });

  describe('hung requests', () => {
    it('does not hang on a hung audit insert', async () => {
      vi.useFakeTimers();
      try {
        insert.mockImplementation(never);
        const p = GET(authed());
        await vi.advanceTimersByTimeAsync(6000);
        expect((await p).status).toBe(200);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not hang on a hung cursor upload', async () => {
      vi.useFakeTimers();
      try {
        upload.mockImplementation(never);
        const p = GET(authed());
        await vi.advanceTimersByTimeAsync(6000);
        expect((await p).status).toBe(200);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not hang on a hung cursor download and falls back to 0', async () => {
      vi.useFakeTimers();
      try {
        download.mockImplementation(never);
        const p = GET(authed());
        await vi.advanceTimersByTimeAsync(6000);
        expect((await p).status).toBe(200);
        expect(rootOffsets().every((o) => o === 0)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
