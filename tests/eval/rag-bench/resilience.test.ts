// Resilience: deadlines, judge timeouts and retry, checkpoints, resume and rescore guards. No model calls, no database.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from '../unified-rag/fake-supabase';
import {
  analyse,
  classifyMismatch,
  classifyUncited,
  loadDebugEntries,
} from './analyse-judge-debug';
import {
  type CheckpointMeta,
  DebugTextRefused,
  answerHash,
  assertDebugTextAllowed,
  checkpointDir,
  judgeDebugEntry,
  loadCheckpoint,
  manifestHash,
  openCheckpoint,
  questionsToRun,
  rescoreJudgement,
  resumeRefusalMessage,
  resumeRefusals,
  reusableJudgement,
} from './checkpoint';
import {
  DeadlineError,
  createWallClock,
  guardCall,
  guardStream,
  poolUntil,
  withDeadline,
} from './deadline';
import {
  type CompleteJsonFn,
  JUDGE_ABORTED,
  type JudgeVerdict,
  judge,
  judgeRun,
  summarize,
} from './judge';
import type { JudgeInput } from './judge-prompt';
import { baselineRefusals } from './report';
import { type RunnerDeps, type StepEvidence, errorLabel, runQuestion, snapshot } from './runner';
import type { BenchQuestion } from './types';

const never = <T>() => new Promise<T>(() => undefined);

afterEach(() => {
  vi.useRealTimers();
});

describe('withDeadline', () => {
  it('resolves when the work finishes in time', async () => {
    await expect(withDeadline(1000, 'x', async () => 7)).resolves.toBe(7);
  });

  it('rejects with a labelled DeadlineError and aborts the work signal on a hang', async () => {
    let seen: AbortSignal | null = null;
    const pending = withDeadline(20, 'judge', (signal) => {
      seen = signal;
      return never<number>();
    });
    await expect(pending).rejects.toMatchObject({ name: 'DeadlineError', label: 'judge' });
    expect((seen as AbortSignal | null)?.aborted).toBe(true);
  });

  it('releases the caller even when the work ignores its signal (fake timers)', async () => {
    vi.useFakeTimers();
    const pending = withDeadline(240_000, 'stream', () => never<number>());
    const settled = expect(pending).rejects.toBeInstanceOf(DeadlineError);
    await vi.advanceTimersByTimeAsync(240_000);
    await settled;
  });

  it('follows an aborted parent signal', async () => {
    const parent = new AbortController();
    parent.abort();
    await expect(withDeadline(1000, 'x', () => never(), parent.signal)).rejects.toBeInstanceOf(
      DeadlineError
    );
  });

  it('passes a work error through unchanged', async () => {
    await expect(
      withDeadline(1000, 'x', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
  });
});

describe('guardCall and guardStream', () => {
  it('guardCall times out a hung call with its label', async () => {
    const call = guardCall(
      (_m: string, _o: { signal: AbortSignal }) => never<string>(),
      20,
      'intent'
    );
    await expect(call('m', { signal: new AbortController().signal })).rejects.toMatchObject({
      label: 'intent',
    });
  });

  it('guardStream yields a live stream and times out an inactive one', async () => {
    async function* live() {
      yield 'a';
      yield 'b';
    }
    const ok = guardStream((_o: { signal?: AbortSignal }) => live(), 50, 'stream');
    const got: Array<string> = [];
    for await (const e of ok({})) got.push(e);
    expect(got).toEqual(['a', 'b']);

    let innerSignal: AbortSignal | undefined;
    async function* stalls(o: { signal?: AbortSignal }) {
      innerSignal = o.signal;
      yield 'a';
      await never();
    }
    const hung = guardStream(stalls, 20, 'stream');
    const seen: Array<string> = [];
    await expect(
      (async () => {
        for await (const e of hung({})) seen.push(e);
      })()
    ).rejects.toMatchObject({ label: 'stream' });
    expect(seen).toEqual(['a']);
    expect(innerSignal?.aborted).toBe(true);
  });
});

describe('wall clock and pool', () => {
  it('createWallClock expires after its limit', () => {
    let now = 1000;
    const clock = createWallClock(100, () => now);
    expect(clock.expired()).toBe(false);
    now = 1100;
    expect(clock.expired()).toBe(true);
    expect(clock.elapsedMs()).toBe(100);
  });

  it('poolUntil stops starting work once shouldStop is true and counts the rest', async () => {
    let started = 0;
    const { results, skipped } = await poolUntil(
      [1, 2, 3, 4, 5, 6],
      2,
      async (n) => {
        started += 1;
        return n * 10;
      },
      () => started >= 3
    );
    expect(started).toBe(3);
    expect(skipped).toBe(3);
    expect(results.slice(0, 3)).toEqual([10, 20, 30]);
    expect(results.slice(3)).toEqual([undefined, undefined, undefined]);
  });
});

const input: JudgeInput = {
  question: 'q',
  answer: 'The budget was approved [1].',
  sources: [{ n: 1, title: 'Finance sync', text: 'The budget was approved by the committee.' }],
  requiredFacts: [],
  expect: 'answer',
};
const verdict: JudgeVerdict = {
  claims: [
    {
      text: 'The budget was approved.',
      kind: 'content',
      markers: [1],
      verdict: 'supported',
      evidenceSource: 1,
      evidenceQuote: 'The budget was approved',
    },
  ],
  requiredFacts: [],
  addressesQuestion: true,
  outcome: 'answered',
};
function scripted(script: Array<'hang' | 'ok' | 'truncated'>): {
  complete: CompleteJsonFn;
  calls: () => number;
} {
  let i = 0;
  const complete = (async () => {
    const step = script[i] ?? 'ok';
    i += 1;
    if (step === 'hang') return never();
    if (step === 'truncated')
      throw Object.assign(new Error('x'), { name: 'CompleteJsonError', reason: 'truncated' });
    return { value: verdict, usage: { inputTokens: 1, outputTokens: 1 } };
  }) as unknown as CompleteJsonFn;
  return { complete, calls: () => i };
}

describe('judge timeouts', () => {
  it('retries a timed-out attempt once with a fresh deadline', async () => {
    const fake = scripted(['hang', 'ok']);
    const result = await judgeRun(input, { complete: fake.complete, attemptTimeoutMs: 20 });
    expect(result.ok).toBe(true);
    expect(fake.calls()).toBe(2);
  });

  it('a second timeout is judge_error:aborted (unjudged)', async () => {
    const fake = scripted(['hang', 'hang', 'ok']);
    const result = await judgeRun(input, { complete: fake.complete, attemptTimeoutMs: 20 });
    expect(result).toEqual({ ok: false, error: JUDGE_ABORTED });
    expect(fake.calls()).toBe(2);
  });

  it('a non-timeout failure is not retried', async () => {
    const fake = scripted(['truncated', 'ok']);
    const result = await judgeRun(input, { complete: fake.complete, attemptTimeoutMs: 20 });
    expect(result).toEqual({ ok: false, error: 'judge_error:truncated' });
    expect(fake.calls()).toBe(1);
  });

  it('a hung run makes the merged judgement an error, which summarizes as unjudged', async () => {
    const fake = scripted(['ok', 'hang', 'hang']);
    const merged = await judge(input, { runs: 2, complete: fake.complete, attemptTimeoutMs: 20 });
    const summary = summarize(merged);
    expect(summary.error).toBe(JUDGE_ABORTED);
    expect(summary.correctness).toBeNull();
    expect(summary.faithfulness).toBeNull();
  });
});

function evidence(partial: Partial<StepEvidence> = {}): StepEvidence {
  return {
    questionId: 'q1',
    stepIndex: 0,
    question: 'q',
    expect: 'answer',
    role: 'admin',
    outcome: null,
    streamed: '',
    frameNumbers: [],
    searches: [],
    streamPrompts: [],
    mapCalls: [],
    intentCalls: 0,
    plannerCalls: 0,
    timings: { embed: [], search: [], intent: [], planner: [], map: [], stream: [] },
    error: null,
    ...partial,
  };
}

describe('runner step errors', () => {
  it('labels a deadline as timeout_<label>, with a fixed fallback', () => {
    expect(errorLabel(new DeadlineError('stream'))).toBe('timeout_stream');
    expect(errorLabel(new DeadlineError('step'))).toBe('timeout_step');
    expect(errorLabel(new DeadlineError('Not A Label!'))).toBe('timeout');
  });

  it('snapshot freezes the lists an abandoned call could still append to', () => {
    const live = evidence();
    const frozen = snapshot(live, 'timeout_step');
    live.streamPrompts.push({ systemPrompt: 's', user: 'u' });
    live.timings.stream.push(5);
    expect(frozen.error).toBe('timeout_step');
    expect(frozen.streamPrompts).toEqual([]);
    expect(frozen.timings.stream).toEqual([]);
  });
});

describe('runQuestion under hangs', () => {
  const { client } = fakeSupabase({ tables: {} });
  const user = { userId: '00000000-0000-4000-8000-00000000a11c', client };
  const question = {
    id: 'q-hang',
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
  const deps = (timeouts: RunnerDeps['timeouts']): RunnerDeps =>
    ({
      corpus: { notes: [], documents: [] },
      manifest: { lockHash: 'x', notes: {}, documents: {} },
      admin: client,
      users: { admin: user, employee: user },
      embed: () => never(),
      search: () => never(),
      models: {
        intentCall: () => never(),
        plannerCall: () => never(),
        mapCall: () => never(),
        stream: async function* () {
          await never();
          yield '';
        },
      },
      mode: 'full',
      timeouts,
    }) as unknown as RunnerDeps;

  it('every model call hanging: each call times out and the question still finishes', async () => {
    const started = Date.now();
    const run = await runQuestion(deps({ callMs: 30, stepMs: 5_000 }), question);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(run.steps.length).toBeGreaterThan(0);
  });

  it('a hang the turn does not absorb ends the step as timeout_step and stops the question', async () => {
    const run = await runQuestion(deps({ callMs: 60_000, stepMs: 100 }), question);
    expect(run.steps).toHaveLength(1);
    expect(run.steps[0]?.error).toBe('timeout_step');
  });
});

describe('checkpoint', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });
  const meta = (over: Partial<CheckpointMeta> = {}): CheckpointMeta => ({
    version: 1,
    ts: '2026-12-14T08-00-00-000Z',
    lockHash: 'lock',
    manifestHash: 'man',
    judgeFingerprint: 'fp',
    judgeRuns: 2,
    debugText: true,
    corpusSource: 'fictional',
    questionIds: ['q1', 'q2'],
    ...over,
  });
  const current = {
    lockHash: 'lock',
    manifestHash: 'man',
    judgeFingerprint: 'fp',
    judgeRuns: 2,
    corpusSource: 'fictional' as const,
    questionIds: ['q1', 'q2'],
  };

  it('refuses --debug-text in CI and for a real-note corpus', () => {
    expect(() =>
      assertDebugTextAllowed({ debugText: true, ci: true, corpusSource: 'fictional' })
    ).toThrow(DebugTextRefused);
    expect(() =>
      assertDebugTextAllowed({ debugText: true, ci: false, corpusSource: 'real' })
    ).toThrow(DebugTextRefused);
    expect(() =>
      assertDebugTextAllowed({ debugText: false, ci: true, corpusSource: 'real' })
    ).not.toThrow();
    expect(() =>
      assertDebugTextAllowed({ debugText: true, ci: false, corpusSource: 'fictional' })
    ).not.toThrow();
  });

  it('resume refuses a text-free checkpoint, with a clear message', () => {
    const refusals = resumeRefusals(meta({ debugText: false }), current);
    expect(refusals).toEqual(['checkpoint_has_no_text']);
    expect(resumeRefusalMessage(refusals)).toMatch(/--debug-text/);
  });

  it('resume refuses a changed lock, seed, judge, run count, question set or real corpus', () => {
    expect(resumeRefusals(meta(), current)).toEqual([]);
    expect(resumeRefusals(meta({ lockHash: 'other' }), current)).toEqual(['lock_hash_mismatch']);
    expect(resumeRefusals(meta({ manifestHash: 'other' }), current)).toEqual(['manifest_mismatch']);
    expect(resumeRefusals(meta({ judgeFingerprint: 'other' }), current)).toEqual([
      'judge_fingerprint_mismatch',
    ]);
    expect(resumeRefusals(meta({ judgeRuns: 1 }), current)).toEqual(['judge_runs_mismatch']);
    expect(resumeRefusals(meta({ questionIds: ['q1'] }), current)).toEqual([
      'question_set_mismatch',
    ]);
    expect(resumeRefusals(meta(), { ...current, corpusSource: 'real' })).toEqual([
      'not_fictional_corpus',
    ]);
  });

  it('writes text only with debug text, and round-trips questions and judgements', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'ragbench-ckpt-'));
    const answered = evidence({
      outcome: { text: 'ANSWER_TEXT_MARKER', sources: [] } as unknown as StepEvidence['outcome'],
    });
    const plain = openCheckpoint(dir, meta({ debugText: false, ts: '2026-12-14T08-00-00-001Z' }));
    plain.appendQuestion('q1', [answered]);
    const raw = readFileSync(path.join(plain.dir, 'questions.jsonl'), 'utf8');
    expect(raw).not.toContain('ANSWER_TEXT_MARKER');

    const withText = openCheckpoint(dir, meta());
    withText.appendQuestion('q1', [answered]);
    withText.appendQuestion('q2', [evidence({ questionId: 'q2', error: 'timeout_step' })]);
    const summary = summarize({
      result: {
        ok: true,
        verdict: { ...verdict, requiredFacts: [], quoteMismatch: 0, markerErrors: 0 },
      },
      runsAgree: true,
    });
    withText.appendJudge({ key: 'q1#0', answerHash: answerHash(answered), summary, debug: null });
    const loaded = loadCheckpoint(dir, meta().ts);
    expect(loaded.questions.get('q1')?.[0]?.outcome?.text).toBe('ANSWER_TEXT_MARKER');
    expect(questionsToRun(['q1', 'q2', 'q3'], loaded)).toEqual(['q2', 'q3']);
    expect(reusableJudgement(loaded.judged.get('q1#0'), answered)).toEqual(summary);
  });

  it('a re-answered step or a failed judgement is not reused', () => {
    const answered = evidence({
      outcome: { text: 'one', sources: [] } as unknown as StepEvidence['outcome'],
    });
    const changed = evidence({
      outcome: { text: 'two', sources: [] } as unknown as StepEvidence['outcome'],
    });
    const ok = summarize({
      result: {
        ok: true,
        verdict: { ...verdict, requiredFacts: [], quoteMismatch: 0, markerErrors: 0 },
      },
      runsAgree: true,
    });
    const line = { key: 'q1#0', answerHash: answerHash(answered), summary: ok, debug: null };
    expect(reusableJudgement(line, changed)).toBeNull();
    const failed = summarize({ result: { ok: false, error: JUDGE_ABORTED }, runsAgree: null });
    expect(reusableJudgement({ ...line, summary: failed }, answered)).toBeNull();
  });

  it('skips a judge line cut short by a kill', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'ragbench-ckpt-'));
    const cp = openCheckpoint(dir, meta());
    writeFileSync(path.join(cp.dir, 'judge.jsonl'), '{"key":"q1#0","answerHash":"x","summ');
    expect(loadCheckpoint(dir, meta().ts).judged.size).toBe(0);
  });

  it('rescoreJudgement re-derives the summary from raw verdicts with no model call', () => {
    const debug = judgeDebugEntry(
      { questionId: 'q1', stepIndex: 0, type: 'lookup' },
      input,
      [verdict, verdict],
      null
    );
    const line = {
      key: 'q1#0',
      answerHash: 'h',
      summary: summarize({ result: { ok: false, error: 'judge_error:provider' }, runsAgree: null }),
      debug,
    };
    const again = rescoreJudgement(line, { questionId: 'q1', stepIndex: 0, type: 'lookup' }, 2);
    expect(again?.summary.error).toBeNull();
    expect(again?.summary.faithfulness).toBe(1);
    expect(
      rescoreJudgement(
        { ...line, debug: null },
        { questionId: 'q1', stepIndex: 0, type: 'lookup' },
        2
      )
    ).toBeNull();
    expect(
      rescoreJudgement(line, { questionId: 'q1', stepIndex: 0, type: 'lookup' }, 1)
    ).toBeNull();
  });
});

describe('baseline gate', () => {
  const base = {
    mode: 'full' as const,
    foreign: 0,
    limit: 0,
    judgeTrusted: true,
    safety: 0,
    errors: 0,
    judgeErrors: 0,
  };
  it('refuses unjudged steps and a partial run', () => {
    expect(baselineRefusals(base)).toEqual([]);
    expect(baselineRefusals({ ...base, unjudged: 3 })).toEqual(['unjudged_steps']);
    expect(baselineRefusals({ ...base, partial: true })).toEqual(['partial_run']);
  });
});

describe('judge debug analysis', () => {
  const sources = [
    { n: 1, title: 'Ops huddle', text: 'Budget: $12,000 approved\nfor “site” safety.' },
    { n: 2, title: 'Site walk', text: 'The dock light needs repair.' },
  ];
  it('classifies quote mismatches', () => {
    const c = (evidenceQuote: string, evidenceSource: number | null = 1) =>
      classifyMismatch({ evidenceQuote, evidenceSource }, sources);
    expect(c('')).toBe('empty_quote');
    expect(c('dock light', 9)).toBe('no_or_bad_source_but_quote_exists');
    expect(c('dock light')).toBe('quote_in_other_source');
    expect(c('ops huddle')).toBe('quote_in_title');
    expect(c('Budget: $12,000 … safety')).toBe('ellipsis_joined');
    expect(c('Budget $12,000 approved for site safety')).toBe('punctuation_or_linebreak');
    expect(c('a completely different sentence')).toBe('not_in_source');
  });

  it('classifies uncited claims by whether their answer sentence has a marker', () => {
    const answer = 'The budget was approved [1]. The dock light needs repair.';
    expect(classifyUncited({ text: 'The budget was approved', kind: 'content' }, answer)).toBe(
      'sentence_has_marker_judge_missed'
    );
    expect(classifyUncited({ text: 'The dock light needs repair', kind: 'content' }, answer)).toBe(
      'sentence_uncited_in_answer'
    );
  });

  it('analyse counts per class and loads a checkpoint directory', () => {
    const debug = judgeDebugEntry(
      { questionId: 'q1', stepIndex: 0, type: 'lookup' },
      { ...input, answer: 'The budget was approved.' },
      [
        {
          ...verdict,
          claims: [
            {
              ...(verdict.claims[0] as JudgeVerdict['claims'][number]),
              markers: [],
              evidenceQuote: 'not there',
            },
          ],
        },
      ],
      null
    );
    const counts = analyse([debug]);
    expect(counts.quoteDowngraded).toBe(1);
    expect(counts.mismatch.not_in_source).toBe(1);
    expect(counts.uncitedFactual).toBe(1);
    expect(counts.uncited.sentence_uncited_in_answer).toBe(1);

    const tmp = mkdtempSync(path.join(tmpdir(), 'ragbench-an-'));
    try {
      writeFileSync(
        path.join(tmp, 'judge.jsonl'),
        `${JSON.stringify({ key: 'q1#0', answerHash: 'h', summary: {}, debug })}\n`
      );
      expect(loadDebugEntries(tmp)).toHaveLength(1);
      writeFileSync(
        path.join(tmp, 'judge.jsonl'),
        `${JSON.stringify({ key: 'q1#0', debug: null })}\n`
      );
      expect(() => loadDebugEntries(tmp)).toThrow(/--debug-text/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Added by the verifier: gaps in the implementer's draft.
// ---------------------------------------------------------------------------

describe('withDeadline and judgeRun edge cases', () => {
  it('rejects when the parent aborts mid-flight, and aborts the work signal', async () => {
    const parent = new AbortController();
    let seen: AbortSignal | null = null;
    const pending = withDeadline(
      60_000,
      'judge',
      (signal) => {
        seen = signal;
        return never<number>();
      },
      parent.signal
    );
    parent.abort();
    await expect(pending).rejects.toMatchObject({ name: 'DeadlineError', label: 'judge' });
    expect((seen as AbortSignal | null)?.aborted).toBe(true);
  });

  it('turns a synchronous throw in the work into a rejection, not a crash', async () => {
    await expect(
      withDeadline(1000, 'x', () => {
        throw new Error('sync boom');
      })
    ).rejects.toThrow('sync boom');
  });

  it('does not retry a judge attempt when the caller already aborted', async () => {
    const fake = scripted(['hang', 'ok']);
    const controller = new AbortController();
    controller.abort();
    const result = await judgeRun(input, {
      complete: fake.complete,
      attemptTimeoutMs: 20,
      signal: controller.signal,
    });
    expect(result).toEqual({ ok: false, error: JUDGE_ABORTED });
    expect(fake.calls()).toBeLessThanOrEqual(1);
  });

  it('an unjudged (aborted) step is a failure label, never a verdict', async () => {
    const fake = scripted(['hang', 'hang']);
    const merged = await judge(input, { runs: 1, complete: fake.complete, attemptTimeoutMs: 20 });
    expect(merged.result.ok).toBe(false);
    const summary = summarize(merged);
    expect(summary.outcome).toBeNull();
    expect(summary.requiredFacts).toEqual([]);
  });

  it('poolUntil with an expired wall clock starts nothing and skips everything', async () => {
    let now = 0;
    const clock = createWallClock(10, () => now);
    now = 50;
    let started = 0;
    const { results, skipped } = await poolUntil(
      [1, 2, 3],
      2,
      async () => {
        started += 1;
        return 1;
      },
      clock.expired
    );
    expect(started).toBe(0);
    expect(skipped).toBe(3);
    expect(results).toEqual([undefined, undefined, undefined]);
  });
});

describe('checkpoint guards (verifier additions)', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  const QUESTION_MARKER = 'What did the ops huddle decide about the Russet pilot?';
  const ANSWER_MARKER = 'Umberfield Joinery was chosen for the pilot';
  const SOURCE_MARKER = 'The huddle confirmed the vendor choice for the pilot';
  const PROMPT_MARKER = 'private system prompt words';
  const QUOTE_MARKER = 'verbatim evidence quote words';
  const meta = (over: Partial<CheckpointMeta> = {}): CheckpointMeta => ({
    version: 1,
    ts: '2026-12-14T09-00-00-000Z',
    lockHash: 'lock',
    manifestHash: 'man',
    judgeFingerprint: 'fp',
    judgeRuns: 1,
    debugText: false,
    corpusSource: 'fictional',
    questionIds: ['q1'],
    ...over,
  });
  const textual = (): StepEvidence =>
    evidence({
      question: QUESTION_MARKER,
      streamed: ANSWER_MARKER,
      outcome: {
        text: ANSWER_MARKER,
        sources: [{ n: 1, sourceId: 'src-1', kind: 'bsb', accessLevel: 'all' }],
      } as unknown as StepEvidence['outcome'],
      streamPrompts: [{ systemPrompt: PROMPT_MARKER, user: SOURCE_MARKER }],
      mapCalls: [{ input: SOURCE_MARKER, output: ANSWER_MARKER }],
      searches: [
        {
          queryText: QUESTION_MARKER,
          sourceIds: null,
          embedding: [0.1],
          rows: [],
        },
      ],
    });
  const debugEntry = () =>
    judgeDebugEntry(
      { questionId: 'q1', stepIndex: 0, type: 'lookup' },
      {
        ...input,
        question: QUESTION_MARKER,
        answer: `${ANSWER_MARKER} [1].`,
        sources: [{ n: 1, title: 'Ops huddle', text: SOURCE_MARKER }],
      },
      [
        {
          ...verdict,
          claims: [
            {
              ...(verdict.claims[0] as JudgeVerdict['claims'][number]),
              evidenceQuote: QUOTE_MARKER,
            },
          ],
        },
      ],
      null
    );
  const summary = () =>
    summarize({
      result: {
        ok: true,
        verdict: { ...verdict, requiredFacts: [], quoteMismatch: 0, markerErrors: 0 },
      },
      runsAgree: null,
    });

  it('a checkpoint written without --debug-text holds no question, answer, source or prompt text', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'ragbench-ckpt-'));
    const step = textual();
    const cp = openCheckpoint(dir, meta());
    cp.appendQuestion('q1', [step]);
    cp.appendJudge({
      key: 'q1#0',
      answerHash: answerHash(step),
      summary: summary(),
      debug: debugEntry(),
    });
    for (const file of ['meta.json', 'questions.jsonl', 'judge.jsonl']) {
      const text = readFileSync(path.join(cp.dir, file), 'utf8');
      for (const needle of [
        QUESTION_MARKER,
        ANSWER_MARKER,
        SOURCE_MARKER,
        PROMPT_MARKER,
        QUOTE_MARKER,
      ]) {
        expect(text, `${file} must not hold: ${needle}`).not.toContain(needle);
      }
    }
    // What it does hold: ids, labels, numbers, a hash.
    const line = JSON.parse(readFileSync(path.join(cp.dir, 'judge.jsonl'), 'utf8').trim());
    expect(line.debug).toBeNull();
    expect(line.answerHash).toMatch(/^[0-9a-f]{16}$/);
    const question = JSON.parse(readFileSync(path.join(cp.dir, 'questions.jsonl'), 'utf8').trim());
    expect(question.steps).toBeNull();
    expect(question.questionId).toBe('q1');
  });

  it('the same calls with --debug-text do write the text, proving the assertion can fail', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'ragbench-ckpt-'));
    const step = textual();
    const cp = openCheckpoint(dir, meta({ debugText: true, ts: '2026-12-14T09-00-00-001Z' }));
    cp.appendQuestion('q1', [step]);
    cp.appendJudge({
      key: 'q1#0',
      answerHash: answerHash(step),
      summary: summary(),
      debug: debugEntry(),
    });
    expect(readFileSync(path.join(cp.dir, 'questions.jsonl'), 'utf8')).toContain(ANSWER_MARKER);
    expect(readFileSync(path.join(cp.dir, 'judge.jsonl'), 'utf8')).toContain(QUOTE_MARKER);
  });

  it('the judge summary stored in a line is text-free by itself', () => {
    const text = JSON.stringify(summary());
    for (const needle of [QUESTION_MARKER, ANSWER_MARKER, SOURCE_MARKER, 'budget was approved']) {
      expect(text).not.toContain(needle);
    }
  });

  it('a resume where the judge fingerprint matches but the answer changed must re-judge', () => {
    const before = textual();
    const after = evidence({
      outcome: {
        text: `${ANSWER_MARKER}, revised`,
        sources: [{ n: 1, sourceId: 'src-1', kind: 'bsb', accessLevel: 'all' }],
      } as unknown as StepEvidence['outcome'],
    });
    const line = { key: 'q1#0', answerHash: answerHash(before), summary: summary(), debug: null };
    // The checkpoint is resumable (everything matches) ...
    expect(
      resumeRefusals(meta({ debugText: true }), {
        lockHash: 'lock',
        manifestHash: 'man',
        judgeFingerprint: 'fp',
        judgeRuns: 1,
        corpusSource: 'fictional',
        questionIds: ['q1'],
      })
    ).toEqual([]);
    // ... yet the stored judgement is not reused for the changed answer, and is for the same one.
    expect(reusableJudgement(line, after)).toBeNull();
    expect(reusableJudgement(line, before)).toEqual(line.summary);
  });

  it('a different source set or order for the same answer text also invalidates a judgement', () => {
    const answerText = 'Same answer [1].';
    const mk = (sources: Array<{ n: number; sourceId: string }>) =>
      evidence({
        outcome: {
          text: answerText,
          sources: sources.map((s) => ({ ...s, kind: 'bsb', accessLevel: 'all' })),
        } as unknown as StepEvidence['outcome'],
      });
    const a = mk([{ n: 1, sourceId: 'src-1' }]);
    const b = mk([{ n: 1, sourceId: 'src-2' }]);
    const c = mk([
      { n: 1, sourceId: 'src-1' },
      { n: 2, sourceId: 'src-2' },
    ]);
    expect(answerHash(a)).not.toBe(answerHash(b));
    expect(answerHash(a)).not.toBe(answerHash(c));
    expect(answerHash(a)).toBe(answerHash(mk([{ n: 1, sourceId: 'src-1' }])));
    expect(answerHash(evidence())).toMatch(/^[0-9a-f]{16}$/);
  });

  it('a checkpoint timestamp cannot escape the output directory', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'ragbench-ckpt-'));
    for (const ts of ['../../etc', '..', 'a/b', '2026-12-14T09-00-00-000Z/../x', '', 'short']) {
      expect(() => checkpointDir(dir, ts), ts).toThrow();
      expect(() => loadCheckpoint(dir, ts), ts).toThrow();
    }
    expect(checkpointDir(dir, '2026-12-14T09-00-00-000Z').startsWith(dir)).toBe(true);
  });

  it('loading a missing checkpoint throws with no path-wide listing', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'ragbench-ckpt-'));
    expect(() => loadCheckpoint(dir, '2026-12-14T09-00-00-000Z')).toThrow(/no checkpoint/);
  });

  it('reports every mismatch at once, in a fixed order', () => {
    expect(
      resumeRefusals(
        meta({ lockHash: 'a', manifestHash: 'b', judgeFingerprint: 'c', judgeRuns: 2 }),
        {
          lockHash: 'x',
          manifestHash: 'y',
          judgeFingerprint: 'z',
          judgeRuns: 1,
          corpusSource: 'fictional',
          questionIds: ['q9'],
        }
      )
    ).toEqual([
      'checkpoint_has_no_text',
      'lock_hash_mismatch',
      'manifest_mismatch',
      'judge_fingerprint_mismatch',
      'judge_runs_mismatch',
      'question_set_mismatch',
    ]);
  });

  it('manifestHash changes when a note is reseeded (new id or version) and ignores key order', () => {
    const base = {
      lockHash: 'l',
      notes: {
        a: { id: '1', driveFileId: 'd1', version: 'v1', revision: 1 },
        b: { id: '2', driveFileId: 'd2', version: 'v1', revision: 1 },
      },
      documents: { 'doc:x': { id: '9' } },
    };
    const reordered = { ...base, notes: { b: base.notes.b, a: base.notes.a } };
    expect(manifestHash(reordered)).toBe(manifestHash(base));
    expect(
      manifestHash({ ...base, notes: { ...base.notes, a: { ...base.notes.a, id: '3' } } })
    ).not.toBe(manifestHash(base));
    expect(
      manifestHash({ ...base, notes: { ...base.notes, a: { ...base.notes.a, revision: 2 } } })
    ).not.toBe(manifestHash(base));
  });
});

describe('--rescore guards', () => {
  const launcher = path.resolve(__dirname, '../../../scripts/ai/eval-rag-bench.mjs');
  const run = (...args: Array<string>) => {
    const env = { ...process.env };
    env.CI = undefined;
    return spawnSync(process.execPath, [launcher, ...args], {
      env: { ...env, CI: '' },
      encoding: 'utf8',
      timeout: 30_000,
    });
  };

  it('the launcher refuses --rescore without --resume, before touching anything', () => {
    const out = run('--rescore');
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/--rescore needs --resume/);
    expect(out.stdout).not.toMatch(/pnpm|vitest/i);
  });

  it('the launcher refuses --resume without --debug-text and a malformed timestamp', () => {
    const noText = run('--resume=2026-12-14T09-00-00-000Z');
    expect(noText.status).toBe(1);
    expect(noText.stderr).toMatch(/--debug-text/);
    const badTs = run('--resume=../../etc', '--debug-text');
    expect(badTs.status).toBe(1);
    expect(badTs.stderr).toMatch(/--resume takes the checkpoint timestamp/);
  });

  it('the launcher refuses --debug-text in CI', () => {
    const out = spawnSync(process.execPath, [launcher, '--debug-text', '--retrieval-only'], {
      env: { ...process.env, CI: 'true' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/never allowed in CI/);
  });

  it('rescoring needs stored raw verdicts: a line without debug, or with a run-count mismatch, is not rescored', () => {
    const line = {
      key: 'q1#0',
      answerHash: 'h',
      summary: summarize({ result: { ok: false, error: JUDGE_ABORTED }, runsAgree: null }),
      debug: null,
    };
    const meta = { questionId: 'q1', stepIndex: 0, type: 'lookup' };
    expect(rescoreJudgement(line, meta, 1)).toBeNull();
  });
});

describe('the wall-clock guard never writes a baseline', () => {
  const clean = {
    mode: 'full' as const,
    foreign: 0,
    limit: 0,
    judgeTrusted: true,
    safety: 0,
    errors: 0,
    judgeErrors: 0,
    unjudged: 0,
  };

  it('a partial run is refused by the baseline gate, alone and combined', () => {
    expect(baselineRefusals({ ...clean, partial: true })).toEqual(['partial_run']);
    expect(baselineRefusals({ ...clean, partial: false })).toEqual([]);
    expect(baselineRefusals({ ...clean, partial: true, unjudged: 4 })).toEqual([
      'unjudged_steps',
      'partial_run',
    ]);
  });

  it('bench.eval.ts passes the partial flag to the gate and stops before it on a partial run', () => {
    // A static guard: bench.eval.ts needs a live stack, so it cannot run here. It must throw on a
    // wall-clock stop before the baseline block, and hand `partial` to baselineRefusals.
    const source = readFileSync(path.resolve(__dirname, 'bench.eval.ts'), 'utf8');
    const stop = source.indexOf('wall-clock guard: stopped at');
    const baseline = source.indexOf('if (updateBaseline)');
    expect(stop).toBeGreaterThan(-1);
    expect(baseline).toBeGreaterThan(stop);
    expect(source).toMatch(/baselineRefusals\(\{[\s\S]*?partial: partial !== null[\s\S]*?\}\)/);
    expect(source).toMatch(/run-\$\{outTs\}\$\{partial \? '\.partial' : ''\}\.json/);
  });
});
