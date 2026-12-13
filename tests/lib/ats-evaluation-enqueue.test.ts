// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The evaluation retry rule (one definition, used by the route's conditional update and by the
 * applications page) and the generation- and run-fenced writes of the parser, the evaluator and
 * the legacy parser.
 */

/** Each update is recorded as its own list of calls. */
const updates = vi.hoisted(() => [] as Array<Array<[string, ...Array<unknown>]>>);
/** Result of each `maybeSingle()` in order; `fallback` once the list is used up. */
const results = vi.hoisted(() => ({
  queue: [] as Array<Record<string, unknown> | null>,
  fallback: { id: 'app-1' } as Record<string, unknown> | null,
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => {
    let current: Array<[string, ...Array<unknown>]> = [];
    const chain: Record<string, (...args: Array<unknown>) => unknown> = {};
    for (const name of ['from', 'update', 'eq', 'is', 'in', 'lt', 'not', 'or', 'select']) {
      chain[name] = (...args: Array<unknown>) => {
        if (name === 'update') {
          current = [];
          updates.push(current);
        }
        current.push([name, ...args]);
        return chain;
      };
    }
    chain.maybeSingle = async () => ({
      data: results.queue.length > 0 ? results.queue.shift() : results.fallback,
      error: null,
    });
    return chain;
  },
}));

import {
  claimApplicationEvaluationStatus,
  claimResumeEvaluation,
  claimResumeParse,
  failResumeEvaluation,
  queueApplicationForEvaluation,
  releaseResumeParse,
  revertEvaluationEnqueue,
  saveResumeEvaluation,
  saveResumeParse,
  updateApplicationEvaluationStatus,
} from '@/lib/ats/evaluation';
import { evaluationEventId } from '@/lib/ats/evaluation-generation';
import {
  EVALUATION_STALE_AFTER_MS,
  LEGACY_STALE_AFTER_MS,
  PARSE_STALE_AFTER_MS,
  QUEUED_STALE_AFTER_MS,
  canRequestEvaluation,
  evaluationRetryConditions,
} from '@/lib/ats/resume-parse-timing';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MINUTE_MS = 60_000;
const G1 = '11111111-1111-4111-8111-111111111111';
const R1 = '01JRUNFICTIONALAAAAAAAAAAAA';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const valuesOf = (update: Array<[string, ...Array<unknown>]>) =>
  update.find(([name]) => name === 'update')?.[1] as Record<string, unknown>;

beforeEach(() => {
  updates.length = 0;
  results.queue.length = 0;
  results.fallback = { id: 'app-1' };
});

describe('canRequestEvaluation', () => {
  it.each([
    ['idle', 0, null, true],
    ['completed', 0, null, true],
    ['failed', 0, G1, true],
    // In progress under a generation: retryable once past that stage's finish timeout + margin.
    ['queued', QUEUED_STALE_AFTER_MS - 1_000, G1, false],
    ['queued', QUEUED_STALE_AFTER_MS + 1_000, G1, true],
    ['parsing', PARSE_STALE_AFTER_MS - 1_000, G1, false],
    ['parsing', PARSE_STALE_AFTER_MS + 1_000, G1, true],
    ['evaluating', EVALUATION_STALE_AFTER_MS - 1_000, G1, false],
    ['evaluating', EVALUATION_STALE_AFTER_MS + 1_000, G1, true],
  ] as const)('%s, %i ms old, generation %s → %s', (status, age, generation, expected) => {
    expect(
      canRequestEvaluation(
        {
          ai_evaluation_status: status,
          updated_at: ago(age),
          ai_evaluation_generation: generation,
        },
        NOW
      )
    ).toBe(expected);
  });

  it.each(['queued', 'parsing', 'evaluating'])(
    'a %s row with no generation (legacy) is refused at 5 h 59 m and accepted at 6 h 01 m',
    (status) => {
      const legacy = (age: number) =>
        canRequestEvaluation(
          { ai_evaluation_status: status, updated_at: ago(age), ai_evaluation_generation: null },
          NOW
        );
      expect(LEGACY_STALE_AFTER_MS).toBe(6 * 60 * MINUTE_MS);
      expect(legacy(0)).toBe(false);
      expect(legacy(5 * 60 * MINUTE_MS + 59 * MINUTE_MS)).toBe(false);
      expect(legacy(6 * 60 * MINUTE_MS + 1 * MINUTE_MS)).toBe(true);
    }
  );

  it('the database conditions are the same list the page checks', () => {
    expect(evaluationRetryConditions(NOW)).toEqual([
      { statuses: ['idle', 'completed', 'failed'] },
      { statuses: ['queued'], generation: 'set', writtenBefore: ago(QUEUED_STALE_AFTER_MS) },
      { statuses: ['parsing'], generation: 'set', writtenBefore: ago(PARSE_STALE_AFTER_MS) },
      {
        statuses: ['evaluating'],
        generation: 'set',
        writtenBefore: ago(EVALUATION_STALE_AFTER_MS),
      },
      {
        statuses: ['queued', 'parsing', 'evaluating'],
        generation: 'unset',
        writtenBefore: ago(LEGACY_STALE_AFTER_MS),
      },
    ]);
  });
});

describe('queueApplicationForEvaluation', () => {
  it('tries one plain conditional update per condition', async () => {
    results.fallback = null;
    expect(await queueApplicationForEvaluation('app-1', NOW)).toBeNull();
    expect(updates).toHaveLength(5);
    const legacy = updates[4] ?? [];
    expect(legacy).toContainEqual([
      'in',
      'ai_evaluation_status',
      ['queued', 'parsing', 'evaluating'],
    ]);
    expect(legacy).toContainEqual(['is', 'ai_evaluation_generation', null]);
    expect(legacy).toContainEqual(['lt', 'updated_at', ago(LEGACY_STALE_AFTER_MS)]);
    for (const update of updates.slice(1, 4)) {
      expect(update).toContainEqual(['not', 'ai_evaluation_generation', 'is', null]);
    }
    expect(updates.flat().some(([name]) => name === 'or')).toBe(false);
  });

  it('mints a new generation and clears the run in the same write that sets queued', async () => {
    const generation = await queueApplicationForEvaluation('app-1', NOW);
    expect(generation).toMatch(UUID);
    expect(updates).toHaveLength(1);
    expect(valuesOf(updates[0] ?? [])).toMatchObject({
      ai_evaluation_status: 'queued',
      ai_evaluation_generation: generation,
      ai_evaluation_run_id: null,
      ai_match_score: null,
    });
    expect(await queueApplicationForEvaluation('app-1', NOW)).not.toBe(generation);
  });
});

describe('revertEvaluationEnqueue', () => {
  it('only undoes the enqueue of that generation', async () => {
    expect(await revertEvaluationEnqueue('app-1', G1)).toBe(true);
    expect(updates[0]).toContainEqual(['eq', 'ai_evaluation_status', 'queued']);
    expect(updates[0]).toContainEqual(['eq', 'ai_evaluation_generation', G1]);
  });
});

describe('claims bind the generation and the run', () => {
  it('parse claim: from queued only while no run holds the row, and records this run', async () => {
    expect(await claimResumeParse('app-1', G1, R1)).toBe(true);
    expect(updates).toHaveLength(1);
    const claim = updates[0] ?? [];
    expect(claim).toContainEqual(['in', 'ai_evaluation_status', ['queued']]);
    expect(claim).toContainEqual(['eq', 'ai_evaluation_generation', G1]);
    expect(claim).toContainEqual(['is', 'ai_evaluation_run_id', null]);
    expect(valuesOf(claim)).toMatchObject({
      ai_evaluation_status: 'parsing',
      ai_evaluation_run_id: R1,
    });
  });

  it('parse claim retried by the same run: accepted only for parsing under this generation and run', async () => {
    results.queue.push(null); // the first claim already committed: the row is no longer queued
    expect(await claimResumeParse('app-1', G1, R1)).toBe(true);
    const retry = updates[1] ?? [];
    expect(retry).toContainEqual(['in', 'ai_evaluation_status', ['parsing']]);
    expect(retry).toContainEqual(['eq', 'ai_evaluation_generation', G1]);
    expect(retry).toContainEqual(['eq', 'ai_evaluation_run_id', R1]);
    expect(valuesOf(retry)).not.toHaveProperty('ai_evaluation_run_id');
  });

  it('a distinct run of the same event claims nothing', async () => {
    results.fallback = null;
    expect(await claimResumeParse('app-1', G1, 'run-other')).toBe(false);
    expect(await claimResumeEvaluation('app-1', G1, 'run-other')).toBe(false);
  });

  it('evaluation claim: from queued, records this run; a retry needs evaluating under this run', async () => {
    expect(await claimResumeEvaluation('app-1', G1, R1)).toBe(true);
    expect(updates[0]).toContainEqual(['in', 'ai_evaluation_status', ['queued']]);
    expect(valuesOf(updates[0] ?? [])).toMatchObject({
      ai_evaluation_status: 'evaluating',
      ai_evaluation_run_id: R1,
    });

    updates.length = 0;
    results.queue.push(null);
    expect(await claimResumeEvaluation('app-1', G1, R1)).toBe(true);
    expect(updates[1]).toContainEqual(['in', 'ai_evaluation_status', ['evaluating']]);
    expect(updates[1]).toContainEqual(['eq', 'ai_evaluation_run_id', R1]);
  });
});

describe('saves and failure writes require the generation and the run', () => {
  it.each([
    [
      'parse save',
      () => saveResumeParse('app-1', G1, R1, { parsed_resume_markdown: 'x' }),
      ['parsing', 'queued'],
      'queued',
    ],
    ['parse failure', () => releaseResumeParse('app-1', G1, R1), ['parsing'], 'failed'],
    [
      'evaluation save',
      () => saveResumeEvaluation('app-1', G1, R1, { ai_match_score: 1 }),
      ['evaluating', 'completed'],
      'completed',
    ],
    ['evaluation failure', () => failResumeEvaluation('app-1', G1, R1), ['evaluating'], 'failed'],
  ] as const)('%s', async (_name, write, from, next) => {
    expect(await write()).toBe(true);
    const update = updates[0] ?? [];
    expect(update).toContainEqual(['eq', 'ai_evaluation_generation', G1]);
    expect(update).toContainEqual(['eq', 'ai_evaluation_run_id', R1]);
    expect(update).toContainEqual(['in', 'ai_evaluation_status', from]);
    expect(valuesOf(update)).toMatchObject({ ai_evaluation_status: next });
    // Writes never change the generation (only an enqueue mints one) or the run (only a claim).
    expect(valuesOf(update)).not.toHaveProperty('ai_evaluation_generation');
    expect(valuesOf(update)).not.toHaveProperty('ai_evaluation_run_id');
  });

  it('a distinct run cannot overwrite a completed result', async () => {
    results.fallback = null;
    expect(await saveResumeEvaluation('app-1', G1, 'run-other', { ai_match_score: 1 })).toBe(false);
    expect(updates).toHaveLength(1); // with a generation there is no second, run-less attempt
  });

  it('an evaluation in flight at deploy (no generation, claimed before run ids) still saves', async () => {
    results.queue.push(null); // not under this run id: claimed by the previous code
    expect(await saveResumeEvaluation('app-1', null, R1, { ai_match_score: 1 })).toBe(true);
    expect(updates[1]).toContainEqual(['is', 'ai_evaluation_generation', null]);
    expect(updates[1]).toContainEqual(['is', 'ai_evaluation_run_id', null]);
  });
});

describe('writes for events without a generation, and the legacy parser', () => {
  it('write only rows that have no generation', async () => {
    results.fallback = null;
    await claimResumeParse('app-1', null, R1);
    await claimResumeEvaluation('app-1', null, R1);
    await saveResumeParse('app-1', null, R1, {});
    await releaseResumeParse('app-1', null, R1);
    await saveResumeEvaluation('app-1', null, R1, {});
    await failResumeEvaluation('app-1', null, R1);
    await updateApplicationEvaluationStatus('app-1', 'failed');
    await claimApplicationEvaluationStatus('app-1', 'parsing', ['idle', 'queued', 'failed']);
    expect(updates.length).toBeGreaterThan(8);
    for (const update of updates) {
      expect(update).toContainEqual(['is', 'ai_evaluation_generation', null]);
    }
  });
});

describe('evaluationEventId', () => {
  it('is fixed per generation and kind, so a resend is deduplicated and a new enqueue is not', () => {
    expect(evaluationEventId('parsed', G1)).toBe(evaluationEventId('parsed', G1));
    expect(evaluationEventId('upload', G1)).not.toBe(evaluationEventId('parsed', G1));
    expect(evaluationEventId('parsed', G1)).not.toBe(
      evaluationEventId('parsed', '22222222-2222-4222-8222-222222222222')
    );
  });
});
