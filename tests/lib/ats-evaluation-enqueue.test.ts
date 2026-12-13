// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The evaluation retry rule (one definition, used by the route's conditional update and by the
 * applications page) and the generation-fenced writes of the parser, the evaluator and the legacy
 * parser.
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
  PARSE_STALE_AFTER_MS,
  QUEUED_STALE_AFTER_MS,
  canRequestEvaluation,
  evaluationRetryConditions,
} from '@/lib/ats/resume-parse-timing';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const updateOf = () => calls.find(([name]) => name === 'update')?.[1] as Record<string, unknown>;
const G1 = '11111111-1111-4111-8111-111111111111';
const DAY_MS = 24 * 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

beforeEach(() => {
  calls.length = 0;
  result.data = { id: 'app-1' };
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
    'a %s row with no generation (legacy) is never retryable, at any age',
    (status) => {
      for (const age of [0, PARSE_STALE_AFTER_MS + 1, 6 * 60 * 60_000 + 1, 30 * DAY_MS]) {
        expect(
          canRequestEvaluation(
            { ai_evaluation_status: status, updated_at: ago(age), ai_evaluation_generation: null },
            NOW
          )
        ).toBe(false);
      }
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
    ]);
  });
});

describe('queueApplicationForEvaluation', () => {
  it('tries one plain conditional update per condition, in-progress ones only with a generation', async () => {
    result.data = null;
    expect(await queueApplicationForEvaluation('app-1', NOW)).toBeNull();
    expect(calls.filter(([name]) => name === 'update')).toHaveLength(4);
    expect(calls.filter(([name]) => name === 'not')).toEqual([
      ['not', 'ai_evaluation_generation', 'is', null],
      ['not', 'ai_evaluation_generation', 'is', null],
      ['not', 'ai_evaluation_generation', 'is', null],
    ]);
    expect(calls).toContainEqual(['in', 'ai_evaluation_status', ['evaluating']]);
    expect(calls).toContainEqual(['lt', 'updated_at', ago(EVALUATION_STALE_AFTER_MS)]);
    expect(calls.some(([name]) => name === 'or')).toBe(false);
  });

  it('mints a new generation in the same write that sets queued, and returns it', async () => {
    const generation = await queueApplicationForEvaluation('app-1', NOW);
    expect(generation).toMatch(UUID);
    expect(calls.filter(([name]) => name === 'update')).toHaveLength(1);
    expect(updateOf()).toMatchObject({
      ai_evaluation_status: 'queued',
      ai_evaluation_generation: generation,
      ai_match_score: null,
    });

    calls.length = 0;
    const next = await queueApplicationForEvaluation('app-1', NOW);
    expect(next).not.toBe(generation);
  });
});

describe('revertEvaluationEnqueue', () => {
  it('only undoes the enqueue of that generation', async () => {
    expect(await revertEvaluationEnqueue('app-1', G1)).toBe(true);
    expect(calls).toContainEqual(['eq', 'ai_evaluation_status', 'queued']);
    expect(calls).toContainEqual(['eq', 'ai_evaluation_generation', G1]);
    expect(updateOf()).toEqual({ ai_evaluation_status: 'failed', updated_at: expect.any(String) });
  });
});

describe('generation-fenced writes', () => {
  it.each([
    ['parse claim', () => claimResumeParse('app-1', G1), ['queued', 'parsing'], 'parsing'],
    [
      'parse save',
      () => saveResumeParse('app-1', G1, { parsed_resume_markdown: 'x' }),
      ['parsing', 'queued'],
      'queued',
    ],
    ['parse failure', () => releaseResumeParse('app-1', G1), ['parsing'], 'failed'],
    [
      'evaluation claim',
      () => claimResumeEvaluation('app-1', G1),
      ['queued', 'evaluating'],
      'evaluating',
    ],
    [
      'evaluation save',
      () => saveResumeEvaluation('app-1', G1, { ai_match_score: 1 }),
      ['evaluating', 'completed'],
      'completed',
    ],
    [
      'evaluation failure',
      () => failResumeEvaluation('app-1', G1),
      ['queued', 'evaluating'],
      'failed',
    ],
  ] as const)('%s applies only under the event generation', async (_name, write, from, next) => {
    expect(await write()).toBe(true);
    expect(calls).toContainEqual(['eq', 'ai_evaluation_generation', G1]);
    expect(calls).toContainEqual(['in', 'ai_evaluation_status', from]);
    expect(updateOf()).toMatchObject({ ai_evaluation_status: next });
    // A write never changes the generation: only an enqueue mints one.
    expect(updateOf()).not.toHaveProperty('ai_evaluation_generation');
  });

  it('a write for an older generation matches nothing and reports it', async () => {
    result.data = null;
    expect(await claimResumeParse('app-1', G1)).toBe(false);
    expect(await saveResumeEvaluation('app-1', G1, {})).toBe(false);
  });

  it('an event without a generation writes only rows that have none, under the previous claim rule', async () => {
    await claimResumeParse('app-1', null);
    expect(calls).toContainEqual(['is', 'ai_evaluation_generation', null]);
    expect(calls).toContainEqual(['in', 'ai_evaluation_status', ['idle', 'queued', 'failed']]);
    calls.length = 0;
    await claimResumeEvaluation('app-1', null);
    expect(calls).toContainEqual(['in', 'ai_evaluation_status', ['queued', 'failed']]);
  });

  it('the legacy parser helpers write only rows with no generation', async () => {
    await updateApplicationEvaluationStatus('app-1', 'failed');
    expect(calls).toContainEqual(['is', 'ai_evaluation_generation', null]);
    calls.length = 0;
    await claimApplicationEvaluationStatus('app-1', 'parsing', ['idle', 'queued', 'failed']);
    expect(calls).toContainEqual(['is', 'ai_evaluation_generation', null]);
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
