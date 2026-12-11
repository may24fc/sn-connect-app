import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/inngest/client', () => ({ inngest: { send: vi.fn() } }));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: vi.fn(() => ({})) }));
vi.mock('@/lib/audit', () => ({ insertAuditRow: vi.fn(async () => true) }));
vi.mock('@/lib/ai/rag/bsb-reconcile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/rag/bsb-reconcile')>()),
  runReconcile: vi.fn(),
}));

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
      {
        sources_swept: 200,
        sources_skipped: 0,
        chunks_deleted: 9,
        answers_purged: 1,
        drained: false,
        busy: false,
      },
      {
        sources_swept: 2,
        sources_skipped: 3,
        chunks_deleted: 4,
        answers_purged: 0,
        drained: true,
        busy: false,
      },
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
    vi.mocked(insertAuditRow).mockResolvedValue(true);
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
        drained: true,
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
      sweep: { sourcesSkipped: 3, incomplete: false },
      reconcile: { enqueued: 12 },
    });
  });

  it('S2: a failed audit write (the helper resolves false) answers 503 and is reported', async () => {
    vi.mocked(insertAuditRow).mockResolvedValue(false);
    const response = await GET(request('local-test-secret'));
    expect(response.status).toBe(503);
    expect((await response.json()).failed).toEqual(['audit']);
  });

  it.each([
    ['a failed step', { failed: ['sweep'] as ReconcileReport['failed'] }],
    ['a sweep that never drained (B3)', { sweepIncomplete: true }],
    ['a purge that stopped early', { purgeIncomplete: true }],
    [
      'reconcile skipped for time (S2)',
      { failed: ['reconcile_skipped'] as ReconcileReport['failed'] },
    ],
    [
      'a send batch skipped for time (S2)',
      { failed: ['enqueue_skipped'] as ReconcileReport['failed'] },
    ],
  ])('answers 503 for %s, and the audit row records it', async (_label, overrides) => {
    vi.mocked(runReconcile).mockResolvedValue(report(overrides));
    const response = await GET(request('local-test-secret'));
    expect(response.status).toBe(503);
    const metadata = vi.mocked(insertAuditRow).mock.calls[0]?.[1]?.metadata as {
      sweep: { incomplete: boolean };
      purge: { incomplete: boolean };
      failed: Array<string>;
    };
    expect(
      metadata.sweep.incomplete || metadata.purge.incomplete || metadata.failed.length > 0
    ).toBe(true);
  });

  it('answers 500 with a fixed message when the run throws', async () => {
    vi.mocked(runReconcile).mockRejectedValue(new Error('note text must not leak'));
    const response = await GET(request('local-test-secret'));
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('note text');
  });
});
