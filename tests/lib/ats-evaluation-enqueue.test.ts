// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The evaluation retry rule (one definition, used by the route's conditional update and by the
 * applications page) and the run-fenced status writes of the résumé parser.
 */

const calls = vi.hoisted(() => [] as Array<[string, ...Array<unknown>]>);
const result = vi.hoisted(() => ({ data: { id: 'app-1' } as Record<string, unknown> | null }));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => {
    const chain: Record<string, (...args: Array<unknown>) => unknown> = {};
    for (const name of ['from', 'update', 'eq', 'is', 'in', 'lt', 'not', 'or', 'select']) {
      chain[name] = (...args: Array<unknown>) => {
        calls.push([name, ...args]);
        return chain;
      };
    }
    chain.maybeSingle = async () => ({ data: result.data, error: null });
    return chain;
  },
}));

import {
  claimResumeParse,
  queueApplicationForEvaluation,
  releaseResumeParse,
  revertEvaluationEnqueue,
} from '@/lib/ats/evaluation';
import {
  LEGACY_PARSE_STALE_AFTER_MS,
  PARSE_STALE_AFTER_MS,
  QUEUED_STALE_AFTER_MS,
  canRequestEvaluation,
  evaluationRetryConditions,
} from '@/lib/ats/resume-parse-timing';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const updateOf = () => calls.find(([name]) => name === 'update')?.[1] as Record<string, unknown>;

beforeEach(() => {
  calls.length = 0;
  result.data = { id: 'app-1', updated_at: '2026-12-13T12:00:00.123456+00:00' };
});

describe('canRequestEvaluation', () => {
  it.each([
    ['idle', 0, null, true],
    ['completed', 0, null, true],
    ['failed', 0, null, true],
    ['evaluating', LEGACY_PARSE_STALE_AFTER_MS * 2, null, false],
    // A fresh queue or parse is running; an old one has no live run behind it.
    ['queued', QUEUED_STALE_AFTER_MS - 1_000, null, false],
    ['queued', QUEUED_STALE_AFTER_MS + 1_000, null, true],
    ['parsing', PARSE_STALE_AFTER_MS - 1_000, 'run-1', false],
    ['parsing', PARSE_STALE_AFTER_MS + 1_000, 'run-1', true],
    // No run id: claimed by the legacy function, whose writes are not fenced, so it waits longer.
    ['parsing', PARSE_STALE_AFTER_MS + 1_000, null, false],
    ['parsing', LEGACY_PARSE_STALE_AFTER_MS + 1_000, null, true],
  ] as const)('%s, %i ms old, run %s → %s', (status, age, runId, expected) => {
    expect(
      canRequestEvaluation(
        { ai_evaluation_status: status, updated_at: ago(age), ai_evaluation_run_id: runId },
        NOW
      )
    ).toBe(expected);
  });

  it('waits for any legacy run to be gone: 6 h, past its worst case of 5.8 h', () => {
    expect(LEGACY_PARSE_STALE_AFTER_MS).toBe(6 * 60 * 60_000);
    expect(PARSE_STALE_AFTER_MS).toBeGreaterThan(10 * 60_000);
  });

  it('the database conditions are the same list the page checks', () => {
    expect(evaluationRetryConditions(NOW)).toEqual([
      { statuses: ['idle', 'completed', 'failed'] },
      { statuses: ['queued'], writtenBefore: ago(QUEUED_STALE_AFTER_MS) },
      { statuses: ['parsing'], runId: 'set', writtenBefore: ago(PARSE_STALE_AFTER_MS) },
      { statuses: ['parsing'], runId: 'unset', writtenBefore: ago(LEGACY_PARSE_STALE_AFTER_MS) },
    ]);
  });
});

describe('queueApplicationForEvaluation', () => {
  it('tries one plain conditional update per condition and stops at the first that matches', async () => {
    result.data = null;
    expect(await queueApplicationForEvaluation('app-1', NOW)).toBeNull();
    expect(calls.filter(([name]) => name === 'update')).toHaveLength(4);
    expect(calls).toContainEqual(['in', 'ai_evaluation_status', ['queued']]);
    expect(calls).toContainEqual(['lt', 'updated_at', ago(QUEUED_STALE_AFTER_MS)]);
    expect(calls).toContainEqual(['not', 'ai_evaluation_run_id', 'is', null]);
    expect(calls.some(([name]) => name === 'or')).toBe(false);

    calls.length = 0;
    result.data = { updated_at: '2026-12-13T12:00:00.123456+00:00' };
    expect(await queueApplicationForEvaluation('app-1', NOW)).toBe(
      '2026-12-13T12:00:00.123456+00:00'
    );
    expect(calls.filter(([name]) => name === 'update')).toHaveLength(1);
    expect(updateOf()).toMatchObject({
      ai_evaluation_status: 'queued',
      ai_evaluation_run_id: null,
    });
  });

  it('returns null when the row is busy or another request took it', async () => {
    result.data = null;
    expect(await queueApplicationForEvaluation('app-1', NOW)).toBeNull();
  });
});

describe('revertEvaluationEnqueue', () => {
  it('only undoes the exact enqueue it was given', async () => {
    expect(await revertEvaluationEnqueue('app-1', 'stamp-1')).toBe(true);
    expect(calls).toContainEqual(['eq', 'ai_evaluation_status', 'queued']);
    expect(calls).toContainEqual(['eq', 'updated_at', 'stamp-1']);
    expect(updateOf()).toMatchObject({ ai_evaluation_status: 'failed' });
  });
});

describe('run-fenced parse writes', () => {
  it('a claim stamps the run id, only from a state with nothing running', async () => {
    expect(await claimResumeParse('app-1', 'run-1')).toBe(true);
    expect(updateOf()).toMatchObject({
      ai_evaluation_status: 'parsing',
      ai_evaluation_run_id: 'run-1',
    });
    expect(calls).toContainEqual(['in', 'ai_evaluation_status', ['idle', 'queued', 'failed']]);
  });

  it('a release applies only while the row is parsing under the same run, and clears the id', async () => {
    expect(await releaseResumeParse('app-1', 'run-1', { ai_evaluation_status: 'failed' })).toBe(
      true
    );
    expect(calls).toContainEqual(['eq', 'ai_evaluation_status', 'parsing']);
    expect(calls).toContainEqual(['eq', 'ai_evaluation_run_id', 'run-1']);
    expect(updateOf()).toMatchObject({
      ai_evaluation_status: 'failed',
      ai_evaluation_run_id: null,
    });
  });

  it('a run that lost its claim changes nothing', async () => {
    result.data = null;
    expect(await releaseResumeParse('app-1', 'run-old', { ai_evaluation_status: 'queued' })).toBe(
      false
    );
  });
});
