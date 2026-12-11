import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/inngest/client', () => ({ inngest: { send: vi.fn() } }));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: vi.fn(() => ({})) }));
vi.mock('@/lib/audit', () => ({ insertAuditRow: vi.fn(async () => ({ ok: true })) }));
vi.mock('@/lib/ai/rag/bsb-reconcile', () => ({ runReconcile: vi.fn() }));

import { GET } from '@/app/api/cron/bsb-index-reconcile/route';
import type { ReconcileReport } from '@/lib/ai/rag/bsb-reconcile';
import { runReconcile } from '@/lib/ai/rag/bsb-reconcile';
import { insertAuditRow } from '@/lib/audit';
import { inngest } from '@/lib/inngest/client';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import type { NextRequest } from 'next/server';

function request(secret?: string, query = '') {
  const url = `http://localhost/api/cron/bsb-index-reconcile${query}`;
  const plain = new Request(url, { headers: secret ? { Authorization: `Bearer ${secret}` } : {} });
  return Object.assign(plain, { nextUrl: new URL(url) }) as unknown as NextRequest;
}

function report(overrides: Partial<ReconcileReport> = {}): ReconcileReport {
  return {
    sweepRuns: [
      { sources_swept: 200, sources_skipped: 0, chunks_deleted: 9, answers_purged: 1 },
      { sources_swept: 2, sources_skipped: 3, chunks_deleted: 4, answers_purged: 0 },
    ],
    sweepIncomplete: false,
    purgeRuns: [7],
    purgeIncomplete: false,
    candidates: 12,
    enqueued: 12,
    failed: [],
    ...overrides,
  };
}

describe('BSB index reconcile cron', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = 'local-test-secret';
    vi.mocked(runReconcile).mockResolvedValue(report());
  });

  it('rejects a missing or wrong secret before touching the service role', async () => {
    for (const secret of [undefined, 'wrong-secret']) {
      const response = await GET(request(secret));
      expect(response.status).toBe(401);
    }
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
    expect(runReconcile).not.toHaveBeenCalled();
  });

  it('rejects any query parameter (Zod, strict)', async () => {
    const response = await GET(request('local-test-secret', '?limit=5000'));
    expect(response.status).toBe(400);
    expect(runReconcile).not.toHaveBeenCalled();
  });

  it('runs the reconcile within a deadline and returns totals only', async () => {
    const started = Date.now();
    const response = await GET(request('local-test-secret'));
    expect(response.status).toBe(200);
    const deps = vi.mocked(runReconcile).mock.calls[0]?.[0];
    expect(deps?.deadline).toBeGreaterThan(started);
    expect(deps?.deadline).toBeLessThanOrEqual(Date.now() + 50_000);
    expect(await response.json()).toEqual({
      sweep: {
        runs: 2,
        sourcesSwept: 202,
        sourcesSkipped: 3,
        chunksDeleted: 13,
        answersPurged: 1,
        incomplete: false,
      },
      purge: { runs: 1, answersPurged: 7, incomplete: false },
      reconcile: { candidates: 12, enqueued: 12 },
      failed: [],
    });
  });

  it('sends index events through Inngest', async () => {
    await GET(request('local-test-secret'));
    const deps = vi.mocked(runReconcile).mock.calls[0]?.[0];
    const events = [
      {
        name: 'bsb/source.index.requested' as const,
        data: { sourceId: '00000000-0000-4000-8000-000000000001', reason: 'reconcile' as const },
      },
    ];
    await deps?.send(events);
    expect(inngest.send).toHaveBeenCalledWith(events);
  });

  it('writes one counts-only audit row', async () => {
    await GET(request('local-test-secret'));
    expect(insertAuditRow).toHaveBeenCalledTimes(1);
    const row = vi.mocked(insertAuditRow).mock.calls[0]?.[1];
    expect(row).toMatchObject({
      action: 'bsb_index_reconcile',
      operation: 'DELETE',
      table_name: 'bsb_note_chunks',
      performed_by: null,
    });
    expect(row?.metadata).toMatchObject({
      sweep: { sourcesSkipped: 3 },
      reconcile: { enqueued: 12 },
    });
  });

  it('answers 503 when a step failed, so the cron run shows as failed', async () => {
    vi.mocked(runReconcile).mockResolvedValue(report({ failed: ['sweep'] }));
    const response = await GET(request('local-test-secret'));
    expect(response.status).toBe(503);
    expect((await response.json()).failed).toEqual(['sweep']);
  });

  it('answers 500 with a fixed message when the run throws', async () => {
    vi.mocked(runReconcile).mockRejectedValue(new Error('note text must not leak'));
    const response = await GET(request('local-test-secret'));
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('note text');
  });
});
