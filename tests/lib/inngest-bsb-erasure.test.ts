// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Review round 1, B3: the erasure sweep and purge also run every 6 hours from Inngest, so an
 * incomplete daily sweep is followed up inside the 24-hour window. An unfinished run (or a failed
 * audit write) throws, so Inngest retries it and shows it as failed.
 */

type Handler = (ctx: {
  step: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> };
}) => Promise<unknown>;
const created: Array<{ config: unknown; trigger: unknown }> = [];

vi.mock('@/lib/inngest/client', () => ({
  inngest: {
    createFunction: (config: unknown, trigger: unknown, handler: Handler) => {
      created.push({ config, trigger });
      return handler;
    },
  },
}));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: vi.fn(() => ({})) }));
vi.mock('@/lib/audit', () => ({ insertAuditRow: vi.fn(async () => true) }));
vi.mock('@/lib/ai/rag/bsb-reconcile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/rag/bsb-reconcile')>()),
  runErasure: vi.fn(),
}));

const { bsbErasureSweep } = await import('@/lib/inngest/functions/bsb-erasure-sweep');
const { runErasure, emptyReport } = await import('@/lib/ai/rag/bsb-reconcile');
const { insertAuditRow } = await import('@/lib/audit');

const handler = bsbErasureSweep as unknown as Handler;
const step = { run: <T>(_id: string, fn: () => Promise<T>) => fn() };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(insertAuditRow).mockResolvedValue(true);
});

describe('bsb-erasure-sweep (Inngest, every 6 hours)', () => {
  it('is scheduled every 6 hours in UTC, one run at a time', () => {
    expect(created[0]?.trigger).toEqual({ cron: 'TZ=UTC 15 */6 * * *' });
    expect(created[0]?.config).toMatchObject({
      id: 'bsb-erasure-sweep',
      concurrency: { limit: 1 },
    });
  });

  it('returns counts and writes one counts-only audit row when drained', async () => {
    vi.mocked(runErasure).mockResolvedValue({
      ...emptyReport(),
      sweepRuns: [
        {
          sources_swept: 2,
          sources_skipped: 0,
          chunks_deleted: 5,
          answers_purged: 1,
          drained: true,
          busy: false,
        },
      ],
      purgeRuns: [0],
    });
    const result = await handler({ step });
    expect(result).toMatchObject({ sweep: { sourcesSwept: 2, drained: true }, purge: { runs: 1 } });
    expect(vi.mocked(insertAuditRow).mock.calls[0]?.[1]).toMatchObject({
      action: 'bsb_index_erasure',
      table_name: 'bsb_note_chunks',
    });
  });

  it.each([
    ['the sweep did not drain', { sweepIncomplete: true }],
    ['the purge stopped early', { purgeIncomplete: true }],
    ['a step failed', { failed: ['sweep' as const] }],
  ])('throws a fixed error when %s, so Inngest retries', async (_label, overrides) => {
    vi.mocked(runErasure).mockResolvedValue({ ...emptyReport(), ...overrides });
    await expect(handler({ step })).rejects.toThrow('bsb erasure sweep incomplete');
  });

  it('throws when the audit row could not be written', async () => {
    vi.mocked(runErasure).mockResolvedValue(emptyReport());
    vi.mocked(insertAuditRow).mockResolvedValue(false);
    await expect(handler({ step })).rejects.toThrow('bsb erasure sweep incomplete');
  });
});
