// Rule 12: the wall-clock budget. The remaining work budget (wall clock minus a write reserve)
// caps setup, every step, every call and every judge attempt; an abandoned embedding commits
// nothing. No model calls, no database, no network.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from '../unified-rag/fake-supabase';
import { WRITE_RESERVE_MS, capped, createWallClock } from './deadline';
import { EmbedAbandoned, createEmbedCache } from './embed-cache';
import { type CompleteJsonFn, JUDGE_ABORTED, judge, judgeOnce, judgeRun } from './judge';
import type { JudgeInput } from './judge-prompt';
import { RUNNER_ERROR_LABELS, type RunnerDeps, errorLabel, runQuestion } from './runner';
import type { BenchQuestion } from './types';

const never = () => new Promise<never>(() => {});

describe('createWallClock with a write reserve', () => {
  it('remainingMs is max(0, ms - reserve - elapsed) and never negative', () => {
    let now = 1_000;
    const clock = createWallClock(1_000, () => now, 100);
    expect(clock.remainingMs()).toBe(900);
    now = 1_400;
    expect(clock.remainingMs()).toBe(500);
    now = 1_900;
    expect(clock.remainingMs()).toBe(0);
    now = 9_999;
    expect(clock.remainingMs()).toBe(0);
  });

  it('expired is remainingMs() <= 0, so it fires a reserve BEFORE the wall clock', () => {
    let now = 0;
    const clock = createWallClock(1_000, () => now, 100);
    now = 899;
    expect(clock.expired()).toBe(false);
    now = 900;
    expect(clock.expired()).toBe(true);
    // elapsed keeps counting wall time, reserve included.
    expect(clock.elapsedMs()).toBe(900);
  });

  it('with no reserve it keeps the old behaviour', () => {
    let now = 0;
    const clock = createWallClock(100, () => now);
    expect(clock.remainingMs()).toBe(100);
    now = 100;
    expect(clock.expired()).toBe(true);
    expect(clock.remainingMs()).toBe(0);
  });

  it('a reserve larger than the budget leaves nothing to start', () => {
    const clock = createWallClock(100, () => 0, 500);
    expect(clock.remainingMs()).toBe(0);
    expect(clock.expired()).toBe(true);
  });

  it('keeps three minutes back for the writes', () => {
    expect(WRITE_RESERVE_MS).toBe(3 * 60_000);
  });
});

describe('capped', () => {
  it('is the smaller of the limit and the remaining budget', () => {
    expect(capped(1_000, () => 400)).toBe(400);
    expect(capped(1_000, () => 5_000)).toBe(1_000);
    expect(capped(1_000, () => 1_000)).toBe(1_000);
  });

  it('is 0 when nothing remains, never negative, and uncapped without a budget', () => {
    expect(capped(1_000, () => 0)).toBe(0);
    expect(capped(1_000, () => -50)).toBe(0);
    expect(capped(1_000)).toBe(1_000);
    expect(capped(1_000, undefined)).toBe(1_000);
  });

  it('reads the budget at call time, not before', () => {
    let left = 500;
    const remaining = () => left;
    expect(capped(1_000, remaining)).toBe(500);
    left = 100;
    expect(capped(1_000, remaining)).toBe(100);
  });
});

describe('the bench budget wiring (static)', () => {
  const bench = readFileSync(path.join(__dirname, 'bench.eval.ts'), 'utf8');

  it('uses min(3 min, wall/10) as the write reserve', () => {
    expect(bench).toMatch(/Math\.min\(WRITE_RESERVE_MS, Math\.floor\(wallClockMs \/ 10\)\)/);
  });

  it('runs setup under withDeadline(remaining, "setup")', () => {
    expect(bench).toMatch(/withDeadline\(clock\.remainingMs\(\), 'setup'/);
    for (const call of ['loadManifest', 'foreignEligibleSources', 'signIn']) {
      expect(bench, call).toMatch(new RegExp(`setup\\([^\\n]*${call}`));
    }
  });

  it('hands the remaining budget to the runner and the judge', () => {
    expect(bench).toMatch(/remainingMs: clock\.remainingMs/);
    expect(bench.match(/remainingMs: clock\.remainingMs/g)?.length).toBeGreaterThanOrEqual(2);
  });
});

describe('runQuestion under the remaining budget', () => {
  const { client } = fakeSupabase({ tables: {} });
  const user = { userId: '00000000-0000-4000-8000-00000000a11c', client };
  const question = {
    id: 'q-budget',
    type: 'lookup',
    role: 'admin',
    gating: 'gated',
    steps: [
      {
        question: 'What did the ops huddle decide?',
        expect: 'answer',
        gold: [],
        requiredFacts: [],
      },
      { question: 'And then?', expect: 'answer', gold: [], requiredFacts: [] },
    ],
  } as unknown as BenchQuestion;

  const calls = { embed: 0, search: 0, intent: 0, planner: 0, map: 0, stream: 0 };
  const deps = (over: Partial<RunnerDeps>): RunnerDeps => {
    for (const key of Object.keys(calls) as Array<keyof typeof calls>) calls[key] = 0;
    return {
      corpus: { notes: [], documents: [] },
      manifest: { lockHash: 'x', notes: {}, documents: {} },
      admin: client,
      users: { admin: user, employee: user },
      embed: () => {
        calls.embed += 1;
        return never();
      },
      search: () => {
        calls.search += 1;
        return never();
      },
      models: {
        intentCall: () => {
          calls.intent += 1;
          return never();
        },
        plannerCall: () => {
          calls.planner += 1;
          return never();
        },
        mapCall: () => {
          calls.map += 1;
          return never();
        },
        stream: async function* () {
          calls.stream += 1;
          await never();
          yield '';
        },
      },
      mode: 'full',
      ...over,
    } as unknown as RunnerDeps;
  };

  it("'wall_clock' is on the closed label list", () => {
    expect(RUNNER_ERROR_LABELS).toContain('wall_clock');
  });

  it('with no budget the step never starts and carries the label wall_clock', async () => {
    const run = await runQuestion(deps({ remainingMs: () => 0 }), question);
    expect(run.steps).toHaveLength(1);
    expect(run.steps[0]?.error).toBe('wall_clock');
    expect(run.steps[0]?.outcome).toBeNull();
    // Nothing was called: no embedding, search, intent, planner, map or stream.
    expect(calls).toEqual({ embed: 0, search: 0, intent: 0, planner: 0, map: 0, stream: 0 });
  });

  it('the budget running out between steps stops the question with wall_clock', async () => {
    // First step gets a (tiny) budget and times out; by the next step none is left.
    let left = 30;
    const run = await runQuestion(
      deps({ remainingMs: () => left, timeouts: { callMs: 60_000, stepMs: 60_000 } }),
      question
    );
    expect(run.steps.length).toBeGreaterThanOrEqual(1);
    left = 0;
    const second = await runQuestion(
      deps({ remainingMs: () => left, timeouts: { callMs: 60_000, stepMs: 60_000 } }),
      question
    );
    expect(second.steps[0]?.error).toBe('wall_clock');
  });

  it('a hang is cut at the remaining budget, not at the (much larger) step limit', async () => {
    const started = Date.now();
    const run = await runQuestion(
      deps({ remainingMs: () => 60, timeouts: { callMs: 60_000, stepMs: 60_000 } }),
      question
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(run.steps[0]?.error).toMatch(/^timeout_/);
  });

  it('reads the budget when each call starts: it is consulted more than once per step', async () => {
    const remaining = vi.fn(() => 80);
    await runQuestion(
      deps({ remainingMs: remaining, timeouts: { callMs: 60_000, stepMs: 60_000 } }),
      question
    );
    expect(remaining.mock.calls.length).toBeGreaterThan(1);
  });

  it('a budget larger than the limits changes nothing (the limits still apply)', async () => {
    const run = await runQuestion(
      deps({ remainingMs: () => 600_000, timeouts: { callMs: 60_000, stepMs: 100 } }),
      question
    );
    expect(run.steps[0]?.error).toBe('timeout_step');
  });

  it('errorLabel keeps wall_clock out of provider text', () => {
    expect(errorLabel(new Error('wall_clock'))).toBe('step_failed');
  });
});

describe('judge attempts under the remaining budget', () => {
  const input: JudgeInput = {
    question: 'Which vendor was chosen?',
    answer: 'Umberfield Joinery was chosen [1].',
    sources: [{ n: 1, title: 'Weekly Ops Huddle', text: 'Umberfield Joinery was chosen.' }],
    requiredFacts: [],
    expect: 'answer',
  };
  const counting = () => {
    const complete = vi.fn(async () => {
      throw new Error('must not be called');
    });
    return { complete, fn: complete as unknown as CompleteJsonFn };
  };

  it('judgeOnce with no budget returns judge_error:aborted and makes NO call', async () => {
    const { complete, fn } = counting();
    const result = await judgeOnce(input, { complete: fn, remainingMs: () => 0 });
    expect(result).toEqual({ ok: false, error: JUDGE_ABORTED });
    expect(JUDGE_ABORTED).toBe('judge_error:aborted');
    expect(complete).not.toHaveBeenCalled();
  });

  it('a negative remaining budget is the same as none', async () => {
    const { complete, fn } = counting();
    const result = await judgeOnce(input, { complete: fn, remainingMs: () => -10 });
    expect(result.ok).toBe(false);
    expect(complete).not.toHaveBeenCalled();
  });

  it('judgeRun and judge with no budget make no call at all, retry included', async () => {
    const { complete, fn } = counting();
    const run = await judgeRun(input, { complete: fn, remainingMs: () => 0 });
    expect(run.ok).toBe(false);
    const merged = await judge(input, { runs: 2, complete: fn, remainingMs: () => 0 });
    expect(merged.result.ok).toBe(false);
    expect(complete).not.toHaveBeenCalled();
  });

  it('the attempt limit is capped by the remaining budget: a hung call ends at the budget', async () => {
    const hung = vi.fn(() => never()) as unknown as CompleteJsonFn;
    const started = Date.now();
    const result = await judgeOnce(input, {
      complete: hung,
      remainingMs: () => 40,
      attemptTimeoutMs: 60_000,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.ok).toBe(false);
  });

  it('with no budget option the call is made as before', async () => {
    const complete = vi.fn(async () => {
      throw new Error('stop here');
    });
    await judgeOnce(input, { complete: complete as unknown as CompleteJsonFn });
    expect(complete).toHaveBeenCalledTimes(1);
  });
});

describe('an abandoned embedding commits nothing', () => {
  const DIMS = 4;
  const dirs: Array<string> = [];
  const fresh = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rag-bench-abandon-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const vector = [1, 2, 3, 4];
  const abandoningBackends = (controller: AbortController) => ({
    // The call "returns late": the signal aborts while the backend works, then it returns.
    batch: vi.fn(async (texts: ReadonlyArray<string>) => {
      controller.abort();
      return { embeddings: texts.map(() => vector), totalTokens: 7 };
    }),
    query: vi.fn(async () => {
      controller.abort();
      return vector;
    }),
  });

  it('a query whose signal aborted before the backend returned throws EmbedAbandoned', async () => {
    const root = fresh();
    const controller = new AbortController();
    const cache = createEmbedCache({
      root,
      offline: false,
      backends: abandoningBackends(controller),
      dims: DIMS,
    });
    await expect(cache.query('what', controller.signal)).rejects.toBeInstanceOf(EmbedAbandoned);
    expect(cache.stats).toEqual({ hits: 0, misses: 0, sent: 0, requests: 0, indexTokens: 0 });
    // No vector was written, in memory or on disk.
    expect(cache.get('what')).toBeNull();
    const reread = createEmbedCache({
      root,
      offline: true,
      backends: abandoningBackends(new AbortController()),
      dims: DIMS,
    });
    expect(reread.get('what')).toBeNull();
  });

  it('a batch whose signal aborted before the backend returned throws and counts nothing', async () => {
    const root = fresh();
    const controller = new AbortController();
    const backends = abandoningBackends(controller);
    const cache = createEmbedCache({ root, offline: false, backends, dims: DIMS });
    await expect(cache.batch(['aa', 'bb'], { signal: controller.signal })).rejects.toBeInstanceOf(
      EmbedAbandoned
    );
    expect(cache.stats).toEqual({ hits: 0, misses: 0, sent: 0, requests: 0, indexTokens: 0 });
    expect(cache.get('aa')).toBeNull();
    expect(cache.get('bb')).toBeNull();
  });

  it('hits count only when the call succeeds: an abandoned partial batch adds none', async () => {
    const root = fresh();
    const warm = createEmbedCache({
      root,
      offline: false,
      backends: {
        batch: async (texts: ReadonlyArray<string>) => ({
          embeddings: texts.map(() => vector),
          totalTokens: 1,
        }),
        query: async () => vector,
      },
      dims: DIMS,
    });
    await warm.batch(['cached'], {});
    const controller = new AbortController();
    const cache = createEmbedCache({
      root,
      offline: false,
      backends: abandoningBackends(controller),
      dims: DIMS,
    });
    await expect(
      cache.batch(['cached', 'fresh'], { signal: controller.signal })
    ).rejects.toBeInstanceOf(EmbedAbandoned);
    expect(cache.stats.hits).toBe(0);
    expect(cache.stats.misses).toBe(0);
    expect(cache.get('fresh')).toBeNull();
    // The earlier, completed write is untouched.
    expect(cache.get('cached')).not.toBeNull();
  });

  it('a call whose signal stays live commits and counts as before', async () => {
    const root = fresh();
    const controller = new AbortController();
    const cache = createEmbedCache({
      root,
      offline: false,
      backends: {
        batch: async (texts: ReadonlyArray<string>) => ({
          embeddings: texts.map(() => vector),
          totalTokens: 5,
        }),
        query: async () => vector,
      },
      dims: DIMS,
    });
    await cache.query('q', controller.signal);
    expect(cache.stats).toMatchObject({ misses: 1, sent: 1, requests: 1 });
    await cache.query('q', controller.signal);
    expect(cache.stats.hits).toBe(1);
    await cache.batch(['q', 'new'], { signal: controller.signal });
    expect(cache.stats.hits).toBe(2);
    expect(cache.stats.sent).toBe(2);
    expect(cache.get('new')).not.toBeNull();
  });

  it('a fully cached batch counts its hits only on success', async () => {
    const root = fresh();
    const cache = createEmbedCache({
      root,
      offline: false,
      backends: {
        batch: async (texts: ReadonlyArray<string>) => ({
          embeddings: texts.map(() => vector),
          totalTokens: 1,
        }),
        query: async () => vector,
      },
      dims: DIMS,
    });
    await cache.batch(['a', 'b'], {});
    expect(cache.stats.hits).toBe(0);
    await cache.batch(['a', 'b'], {});
    expect(cache.stats.hits).toBe(2);
  });

  it('EmbedAbandoned is its own error with a fixed message', () => {
    const error = new EmbedAbandoned();
    expect(error.name).toBe('EmbedAbandoned');
    expect(error.message).not.toMatch(/key|token/i);
    expect(error).toBeInstanceOf(Error);
  });
});
