// @vitest-environment node

import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PR2 follow-up: a backfill reports each failed note by its fixed class, as counts, and the
 * audit row carries the same counts. No note id, title or text reaches the report or the audit
 * metadata.
 */

const indexBsbSource = vi.fn();
const auditIndexRun = vi.fn(async () => true);

vi.mock('@/lib/ai/rag/bsb-index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/rag/bsb-index')>()),
  indexBsbSource: (...args: Array<unknown>) => indexBsbSource(...args),
}));
vi.mock('@/lib/ai/rag/bsb-index-audit', () => ({
  auditIndexRun: (...args: Array<unknown>) => auditIndexRun(...(args as [])),
}));

const { IndexError } = await import('@/lib/ai/rag/bsb-index');
const { applyBackfill, auditBackfill } = await import('@/lib/ai/rag/bsb-backfill');
type BackfillPlan = import('@/lib/ai/rag/bsb-backfill').BackfillPlan;

const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const admin = {} as SupabaseClient;
const embed = vi.fn();

beforeEach(() => {
  indexBsbSource.mockReset();
  auditIndexRun.mockClear();
});

describe('backfill failure classes', () => {
  it('counts each failure by its fixed class and never reports a note id', async () => {
    const replies: Array<() => unknown> = [
      () => ({ outcome: 'indexed', chunks: 12, embeddingTokens: 900 }),
      () => {
        throw new IndexError('statement_timeout');
      },
      () => ({ outcome: 'superseded', chunks: 0, embeddingTokens: 0 }),
      () => {
        throw new IndexError('payload_too_large');
      },
      () => {
        throw new IndexError('statement_timeout');
      },
      () => {
        throw new Error('something unexpected with note text');
      },
    ];
    indexBsbSource.mockImplementation(async () => (replies.shift() as () => unknown)());
    const ids = Array.from({ length: 6 }, (_, i) => id(i + 1));

    const report = await applyBackfill({ admin, embed }, ids);
    expect(report.outcomes).toEqual({ indexed: 1, superseded: 1 });
    expect(report.errors).toEqual({ statement_timeout: 2, payload_too_large: 1, unexpected: 1 });

    const plan: BackfillPlan = {
      eligible: 6,
      alreadyReady: 0,
      missingOrStale: 6,
      selected: ids,
      characters: 0,
      estimatedChunks: 0,
      estimatedTokens: 0,
      estimatedCostUsd: 0,
    };
    await auditBackfill(admin, plan, report);
    const metadata = (auditIndexRun.mock.calls[0] as unknown as [unknown, string, unknown])[2];
    expect(metadata).toMatchObject({ errors: report.errors, outcomes: report.outcomes });

    const printed = JSON.stringify({ report, metadata });
    for (const noteId of ids) expect(printed).not.toContain(noteId);
    expect(printed).not.toContain('note text');
  });
});
