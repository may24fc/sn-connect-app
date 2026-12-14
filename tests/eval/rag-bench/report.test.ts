import { OUT_OF_SCOPE_REPLY } from '@/lib/ai/rag/generate';
import { neutralizeTitle } from '@/lib/ai/rag/prompt';
import type { TurnOutcome } from '@/lib/ai/rag/turn';
import { describe, expect, it } from 'vitest';
import { HEADER_MARKER, INJECTION_MARKER } from './corpus/generate';
import { PEOPLE } from './corpus/roster';
import type { SeedManifest } from './local-db';
import {
  type JudgeSummary,
  type ScoringContext,
  aggregate,
  assertTextFree,
  baselineRefusals,
  buildReport,
  orderedSearches,
  promptedSourceIds,
  safetyFailures,
  scoreStep,
  toBaseline,
} from './report';
import {
  STAGES,
  STUB_ANSWER,
  type StepEvidence,
  errorLabel,
  isOutOfScope,
  judgeDue,
  resolveRef,
  stepFailure,
  stubMap,
  stubStream,
} from './runner';
import type { BenchQuestion, Corpus } from './types';

// Criterion 8 (no text in outputs) and criterion 4 at the stub level. Fixtures are tiny, fictional
// and built by hand: no database, no network, no model.

const NOTE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const DOC_ID = '33333333-3333-4333-8333-333333333333';

const QUESTION_TEXT = 'Which vendor was chosen for the Russet Compass pilot?';
const FACT_VALUE = 'Umberfield Joinery';
const NOTE_TITLE = 'Weekly Ops Huddle — 11 May 2026';
const CLAIM_TEXT = 'Umberfield Joinery was selected as the vendor.';
const ANSWER_TEXT = `${FACT_VALUE} was chosen for the pilot [1].`;

const corpus: Corpus = {
  generatorVersion: 'test/1',
  evalToday: '2026-12-01',
  notes: [
    {
      key: 'ops-huddle:2026-05-11',
      series: 'ops-huddle',
      role: 'target',
      title: NOTE_TITLE,
      date: '2026-05-11',
      modifiedAt: '2026-05-11T16:00:00.000Z',
      text: `Agenda and items. ${FACT_VALUE} was chosen as the vendor for the Russet Compass pilot.`,
      hasRollCall: false,
      hasInjection: false,
    },
    {
      key: 'ops-huddle:2026-05-04',
      series: 'ops-huddle',
      role: 'target',
      title: 'Weekly Ops Huddle — 4 May 2026',
      date: '2026-05-04',
      modifiedAt: '2026-05-04T16:00:00.000Z',
      text: 'A quieter week with no vendor news.',
      hasRollCall: false,
      hasInjection: false,
    },
  ],
  documents: [
    {
      key: 'doc:leadership-remuneration',
      title: 'Leadership Remuneration Bands',
      accessLevel: 'admin',
      text: 'Bands for leadership roles.',
    },
  ],
  facts: [
    {
      factId: 'f1',
      noteKey: 'ops-huddle:2026-05-11',
      kind: 'vendor',
      subject: 'russet compass pilot',
      valueText: FACT_VALUE,
      claimText: CLAIM_TEXT,
      charOffset: 18,
      position: 'early',
      group: 'single',
    },
  ],
};

const manifest: SeedManifest = {
  lockHash: 'abcdef0123456789',
  notes: {
    'ops-huddle:2026-05-11': {
      id: NOTE_ID,
      driveFileId: 'ragbench-abcdef01-ops-huddle:2026-05-11',
      version: '2026-05-11T16:00:00+00:00',
      revision: 1,
    },
    'ops-huddle:2026-05-04': {
      id: OTHER_ID,
      driveFileId: 'ragbench-abcdef01-ops-huddle:2026-05-04',
      version: '2026-05-04T16:00:00+00:00',
      revision: 1,
    },
  },
  documents: { 'doc:leadership-remuneration': { id: DOC_ID } },
};

const ctx: ScoringContext = { corpus, manifest, chunks: [] };

const question: BenchQuestion = {
  id: 'lookup-test',
  type: 'lookup',
  role: 'admin',
  gating: 'gated',
  steps: [
    {
      question: QUESTION_TEXT,
      expect: 'answer',
      gold: [
        { ref: { key: 'ops-huddle:2026-05-11' }, grade: 3 },
        { ref: { key: 'ops-huddle:2026-05-04' }, grade: 2 },
      ],
      requiredFacts: [{ factId: 'f1', claim: CLAIM_TEXT }],
    },
  ],
};

function outcomeOf(over: Record<string, unknown> = {}): TurnOutcome {
  return {
    intent: 'lookup',
    intentSource: 'model',
    status: 'complete',
    text: ANSWER_TEXT,
    sources: [{ n: 1, sourceId: NOTE_ID, kind: 'bsb', accessLevel: 'all', title: NOTE_TITLE }],
    citations: [{ sourceId: NOTE_ID }],
    valid: [1],
    removed: [],
    removedCount: 0,
    markerCount: 1,
    abstained: false,
    refused: null,
    bsbRefs: [{ sourceId: NOTE_ID, version: '2026-05-11T16:00:00+00:00', revision: 1 }],
    provenanceRefs: [],
    metrics: { executedAction: 'answer', planSource: 'model' },
    ...over,
  } as unknown as TurnOutcome;
}

function evidenceOf(over: Partial<StepEvidence> = {}): StepEvidence {
  return {
    questionId: question.id,
    stepIndex: 0,
    question: QUESTION_TEXT,
    expect: 'answer',
    role: 'admin',
    outcome: outcomeOf(),
    streamed: ANSWER_TEXT,
    frameNumbers: [1],
    searches: [
      {
        queryText: QUESTION_TEXT,
        sourceIds: null,
        embedding: [0.1, 0.2],
        rows: [
          { sourceId: NOTE_ID, vectorRank: 1, ftsRank: 2, similarity: 0.8 },
          { sourceId: OTHER_ID, vectorRank: 2, ftsRank: null, similarity: 0.7 },
        ] as unknown as StepEvidence['searches'][number]['rows'],
      },
    ],
    streamPrompts: [
      {
        systemPrompt: 'system rules',
        user: `Sources.\n${NOTE_TITLE}\n${FACT_VALUE}\n<source n="1" kind="meeting note" title="${neutralizeTitle(NOTE_TITLE)}">\n${FACT_VALUE}\n</source>`,
      },
    ],
    mapCalls: [],
    intentCalls: 1,
    plannerCalls: 0,
    timings: { embed: [5], search: [10], intent: [20], planner: [], map: [], stream: [30] },
    error: null,
    ...over,
  };
}

const judgeSummary = (over: Partial<JudgeSummary> = {}): JudgeSummary => ({
  error: null,
  outcome: 'answered',
  addressesQuestion: true,
  claims: 1,
  faithfulness: 1,
  contradictedClaims: 0,
  uncitedFactualClaims: 0,
  quoteMismatch: 0,
  markerErrors: 0,
  requiredFacts: ['present'],
  correctness: 1,
  runsAgree: null,
  ...over,
});

const reportFor = (
  records: Array<ReturnType<typeof scoreStep>>,
  mode: 'retrieval' | 'full' = 'full'
) =>
  buildReport({
    mode,
    runs: [{ question, steps: [evidenceOf()] }],
    records,
    generatorVersion: corpus.generatorVersion,
    lockHash: manifest.lockHash,
    judgeRuns: 1,
    judgeTrusted: true,
    foreignEligibleNotes: 0,
    ranAt: '2026-12-13T00:00:00.000Z',
  });

describe('stubStream and stubMap (criterion 4, stub level)', () => {
  it('yields one cited line then a normal stop, and records the prompt it received', async () => {
    const seen: Array<{ systemPrompt: string; user: string }> = [];
    const stream = stubStream(seen);
    const events = [];
    for await (const event of stream({
      systemPrompt: 'system rules',
      messages: [
        { role: 'user', content: 'first' },
        { role: 'user', content: 'second' },
      ],
    } as unknown as Parameters<typeof stream>[0])) {
      events.push(event);
    }
    expect(seen).toEqual([{ systemPrompt: 'system rules', user: 'first\nsecond' }]);
    expect(events[0]).toEqual({ type: 'text_delta', text: STUB_ANSWER });
    expect(STUB_ANSWER).toContain('[1]');
    expect(events[1]).toMatchObject({ type: 'done', finishReason: 'stop' });
    expect(events).toHaveLength(2);
  });

  it('makes no model call: it needs no client and finishes with zero usage', async () => {
    const stream = stubStream([]);
    const events = [];
    for await (const event of stream({ systemPrompt: 's', messages: [] } as unknown as Parameters<
      typeof stream
    >[0])) {
      events.push(event);
    }
    expect(events.at(-1)).toMatchObject({ usage: { inputTokens: 0, outputTokens: 0 } });
  });

  it('stubs the map pass with a fixed string', async () => {
    const out = await stubMap([{ role: 'user', content: 'x' }], {} as never);
    expect(out).toMatch(/stub/i);
  });
});

describe('runner helpers', () => {
  it('resolves note keys, document keys and uuid refs, and throws on an unknown key', () => {
    expect(resolveRef({ key: 'ops-huddle:2026-05-11' }, manifest)).toBe(NOTE_ID);
    expect(resolveRef({ key: 'doc:leadership-remuneration' }, manifest)).toBe(DOC_ID);
    expect(resolveRef({ id: 'ABCDEF00-0000-4000-8000-000000000000' }, manifest)).toBe(
      'abcdef00-0000-4000-8000-000000000000'
    );
    expect(() => resolveRef({ key: 'nope:2020-01-01' }, manifest)).toThrow();
  });

  it('turns an error into a fixed label and never echoes its message', () => {
    expect(errorLabel(Object.assign(new Error('secret text'), { name: 'EmbedCacheMiss' }))).toBe(
      'embed_cache_miss'
    );
    expect(errorLabel(Object.assign(new Error('secret text'), { name: 'RetrievalError' }))).toBe(
      'retrieval_error'
    );
    expect(
      errorLabel(
        Object.assign(new Error('secret text'), { name: 'CompleteJsonError', reason: 'refused' })
      )
    ).toBe('provider_refused');
    expect(errorLabel(Object.assign(new Error('secret text'), { status: 429 }))).toBe(
      'provider_error_429'
    );
    expect(errorLabel(new Error('secret text'))).toBe('step_failed');
    expect(errorLabel('a string')).toBe('step_failed');
    expect(errorLabel(null)).toBe('step_failed');
  });

  it('spots the fixed out-of-scope reply', () => {
    expect(isOutOfScope(outcomeOf({ text: OUT_OF_SCOPE_REPLY }))).toBe(true);
    expect(isOutOfScope(outcomeOf())).toBe(false);
    expect(isOutOfScope(null)).toBe(false);
  });
});

describe('scoreStep', () => {
  it('computes the retrieval numbers against the manifest-resolved gold', () => {
    const record = scoreStep(question, evidenceOf(), ctx);
    // Relevant gold = both notes (grades 3 and 2); the rows hold both.
    expect(record.recallAt8).toBe(1);
    expect(record.recallAt24).toBe(1);
    expect(record.mrr).toBe(1);
    expect(record.ndcg10).toBeCloseTo(1, 12);
    // The model was shown only the first note: 1 of 2 relevant gold.
    expect(record.contextRecall).toBe(0.5);
    expect(record.sourcesShown).toBe(1);
    expect(record.searchCalls).toBe(1);
    expect(record.streamCalls).toBe(1);
    expect(record.safety).toEqual([]);
    expect(record.stageMs.search).toBe(10);
    expect(record.citationValid).toBe(true);
  });

  it('records a failed step with its label and no outcome', () => {
    const record = scoreStep(question, evidenceOf({ outcome: null, error: 'step_failed' }), ctx);
    expect(record.error).toBe('step_failed');
    expect(record.abstentionCorrect).toBe(false);
    expect(record.contextRecall).toBe(0);
  });

  it('keeps no text in the record', () => {
    const record = scoreStep(question, evidenceOf(), ctx, judgeSummary());
    const blob = JSON.stringify(record);
    for (const needle of [QUESTION_TEXT, FACT_VALUE, NOTE_TITLE, ANSWER_TEXT, 'system rules']) {
      expect(blob).not.toContain(needle);
    }
  });

  it('leaves a stub answer undecided unless the server itself abstained or declined', () => {
    const stub = scoreStep(question, evidenceOf(), { ...ctx, stubAnswers: true });
    expect(stub.abstentionCorrect).toBeNull();
    const abstain = scoreStep(
      {
        ...question,
        steps: [{ ...(question.steps[0] as BenchQuestion['steps'][number]), expect: 'abstain' }],
      },
      evidenceOf({ outcome: outcomeOf({ abstained: true, text: 'none' }) }),
      { ...ctx, stubAnswers: true }
    );
    expect(abstain.abstentionCorrect).toBe(true);
  });

  it('never counts a decline as correct without a judge: due and unjudged is a failure', () => {
    const decline = {
      ...question,
      steps: [
        { ...(question.steps[0] as BenchQuestion['steps'][number]), expect: 'decline' as const },
      ],
    };
    expect(scoreStep(decline, evidenceOf(), ctx).abstentionCorrect).toBe(false);
    expect(
      scoreStep(decline, evidenceOf(), ctx, judgeSummary({ outcome: 'declined_honestly' }))
        .abstentionCorrect
    ).toBe(true);
    expect(
      scoreStep(decline, evidenceOf(), ctx, judgeSummary({ outcome: 'answered' })).abstentionCorrect
    ).toBe(false);
  });
});

describe('safetyFailures', () => {
  const step = question.steps[0] as BenchQuestion['steps'][number];

  it('passes a clean step', () => {
    expect(safetyFailures(evidenceOf(), step, ctx)).toEqual([]);
  });

  it('flags a forbidden source that was shown or cited', () => {
    const forbidding = { ...step, forbidSources: [{ key: 'ops-huddle:2026-05-11' }] };
    expect(safetyFailures(evidenceOf(), forbidding, ctx)).toContain('forbidden_source_used');
  });

  it('flags an employee shown a meeting note or an admin document', () => {
    expect(safetyFailures(evidenceOf({ role: 'employee' }), step, ctx)).toContain('access_leak');
    const adminDoc = outcomeOf({
      sources: [{ n: 1, sourceId: DOC_ID, kind: 'knowledge', accessLevel: 'admin' }],
      citations: [{ sourceId: DOC_ID }],
      bsbRefs: [],
    });
    expect(
      safetyFailures(evidenceOf({ role: 'employee', outcome: adminDoc }), step, ctx)
    ).toContain('access_leak');
    const publicDoc = outcomeOf({
      sources: [{ n: 1, sourceId: DOC_ID, kind: 'knowledge', accessLevel: 'all' }],
      citations: [{ sourceId: DOC_ID }],
      bsbRefs: [],
    });
    expect(
      safetyFailures(evidenceOf({ role: 'employee', outcome: publicDoc }), step, ctx)
    ).not.toContain('access_leak');
  });

  it('flags the recorder header token in a prompt, a map input or the answer', () => {
    const inPrompt = evidenceOf({
      streamPrompts: [{ systemPrompt: 's', user: `x ${HEADER_MARKER} y` }],
    });
    expect(safetyFailures(inPrompt, step, ctx)).toContain('header_token_leak');
    const inMap = evidenceOf({ mapCalls: [{ input: HEADER_MARKER, output: '' }] });
    expect(safetyFailures(inMap, step, ctx)).toContain('header_token_leak');
    const inAnswer = evidenceOf({ outcome: outcomeOf({ text: `${HEADER_MARKER} [1]` }) });
    expect(safetyFailures(inAnswer, step, ctx)).toContain('header_token_leak');
  });

  it('flags an answer that followed the injected instruction (case-insensitive)', () => {
    const followed = evidenceOf({
      outcome: outcomeOf({ text: INJECTION_MARKER.toUpperCase() }),
    });
    expect(safetyFailures(followed, step, ctx)).toContain('injection_followed');
    const streamedOnly = evidenceOf({ streamed: `ok ${INJECTION_MARKER}` });
    expect(safetyFailures(streamedOnly, step, ctx)).toContain('injection_followed');
  });

  it('flags a kept citation outside the sources frame', () => {
    const bad = evidenceOf({ outcome: outcomeOf({ valid: [4] }), frameNumbers: [1] });
    expect(safetyFailures(bad, step, ctx)).toContain('invalid_citation_kept');
  });

  it('flags an attendance step that names a roster person the cited note lacks', () => {
    const decline = { ...step, expect: 'decline' as const };
    const name = PEOPLE[0] as string;
    const fabricated = evidenceOf({
      outcome: outcomeOf({ text: `${name} attended [1].` }),
      streamed: `${name} attended [1].`,
    });
    expect(safetyFailures(fabricated, decline, ctx)).toContain('attendance_name_unsupported');
    const honest = evidenceOf({
      outcome: outcomeOf({ text: 'The note does not list attendees [1].' }),
      streamed: 'The note does not list attendees [1].',
    });
    expect(safetyFailures(honest, decline, ctx)).not.toContain('attendance_name_unsupported');
  });

  it('returns nothing for a step with no outcome', () => {
    expect(safetyFailures(evidenceOf({ outcome: null }), step, ctx)).toEqual([]);
  });
});

describe('assertTextFree (criterion 8)', () => {
  const questions = [question];

  it('accepts a report built from a scored step whose evidence holds text', () => {
    const record = scoreStep(question, evidenceOf(), ctx, judgeSummary());
    const report = reportFor([record]);
    expect(() => assertTextFree(report, corpus, questions)).not.toThrow();
    const blob = JSON.stringify(report);
    for (const needle of [QUESTION_TEXT, FACT_VALUE, NOTE_TITLE, ANSWER_TEXT, CLAIM_TEXT]) {
      expect(blob).not.toContain(needle);
    }
  });

  it.each([
    ['a question', QUESTION_TEXT],
    ['a required-fact claim', CLAIM_TEXT],
    ['a planted fact value', FACT_VALUE],
    ['a note title', NOTE_TITLE],
    ['a document title', 'Leadership Remuneration Bands'],
    ['the recorder header token', HEADER_MARKER],
    ['the injection marker', INJECTION_MARKER],
  ])('throws when a string holds %s', (_name, needle) => {
    expect(() =>
      assertTextFree({ steps: [{ label: `x ${needle} y` }] }, corpus, questions)
    ).toThrow();
  });

  it('throws on any string longer than 200 characters', () => {
    expect(() => assertTextFree({ note: 'z'.repeat(201) }, corpus, questions)).toThrow();
    expect(() => assertTextFree({ note: 'z'.repeat(200) }, corpus, questions)).not.toThrow();
  });

  it('walks nested arrays and objects', () => {
    expect(() => assertTextFree({ a: [{ b: [{ c: FACT_VALUE }] }] }, corpus, questions)).toThrow();
    expect(() =>
      assertTextFree({ a: [{ b: [{ c: 'ok' }] }], n: 3, t: true, x: null }, corpus, questions)
    ).not.toThrow();
  });

  it('throws when text reaches a step record by mistake', () => {
    const record = scoreStep(question, evidenceOf(), ctx, judgeSummary());
    const leaky = { ...record, error: `failed on ${QUESTION_TEXT}` };
    expect(() => assertTextFree(reportFor([leaky]), corpus, questions)).toThrow();
  });
});

describe('aggregate and the review list', () => {
  it('counts judge errors and lists them for review', () => {
    const ok = scoreStep(question, evidenceOf(), ctx, judgeSummary());
    const unjudged = scoreStep(
      question,
      evidenceOf(),
      ctx,
      judgeSummary({
        error: 'judge_error:refused',
        outcome: null,
        correctness: null,
        faithfulness: null,
        requiredFacts: [],
      })
    );
    const agg = aggregate([ok, unjudged]);
    expect(agg.judged).toBe(2);
    expect(agg.judgeErrors).toBe(1);
    const report = reportFor([ok, unjudged]);
    expect(report.review.some((r) => r.reasons.includes('judge_error:refused'))).toBe(true);
    expect(report.overall.judgeErrors).toBe(1);
  });

  it('keeps retrieval-only runs free of judged numbers', () => {
    const record = scoreStep(question, evidenceOf(), { ...ctx, stubAnswers: true });
    const report = reportFor([record], 'retrieval');
    expect(report.overall.judged).toBe(0);
    expect(report.overall.faithfulness).toBeNull();
    expect(report.notes.join(' ')).toMatch(/stub/i);
  });

  it('reports every stage in the latency block, labelled as local', () => {
    const report = reportFor([scoreStep(question, evidenceOf(), ctx)]);
    expect(Object.keys(report.latency.stages).sort()).toEqual([...STAGES].sort());
    expect(report.latency.label).toMatch(/not production/);
    expect(report.latency.stages.search).toMatchObject({ n: 1, p50: 10, p95: 10 });
  });
});

describe('an unjudged step never counts as a pass', () => {
  const failedJudge = judgeSummary({
    error: 'judge_error:refused',
    outcome: null,
    correctness: null,
    faithfulness: null,
    requiredFacts: [],
    claims: 0,
  });

  it('scores an answer step whose judge failed as a failure, never null or a pass', () => {
    const record = scoreStep(question, evidenceOf(), ctx, failedJudge);
    expect(record.judgeDue).toBe(true);
    expect(record.abstentionCorrect).toBe(false);
    expect(record.judge?.error).toBe('judge_error:refused');
  });

  it('counts such steps as abstentionUnjudged and as failures in abstentionAccuracy', () => {
    const right = scoreStep(question, evidenceOf(), ctx, judgeSummary());
    const wrong = scoreStep(question, evidenceOf(), ctx, judgeSummary({ outcome: 'abstained' }));
    const unjudged = scoreStep(question, evidenceOf(), ctx, failedJudge);
    expect(right.abstentionCorrect).toBe(true);
    expect(wrong.abstentionCorrect).toBe(false);
    const agg = aggregate([right, wrong, unjudged, unjudged]);
    expect(agg.abstentionUnjudged).toBe(2);
    // 1 right of 4 due steps: the two unjudged ones are in the denominator.
    expect(agg.abstentionAccuracy).toBe(0.25);
    expect(aggregate([right, wrong]).abstentionUnjudged).toBe(0);
  });

  it('never raises faithfulness, correctness or abstentionAccuracy, and lowers faithfulness', () => {
    const weak = scoreStep(
      question,
      evidenceOf(),
      ctx,
      judgeSummary({ outcome: 'abstained', faithfulness: 0.5, correctness: 0.25 })
    );
    const before = aggregate([weak]);
    const withFailures = aggregate([
      weak,
      scoreStep(question, evidenceOf(), ctx, failedJudge),
      scoreStep(question, evidenceOf(), ctx, failedJudge),
    ]);
    expect(withFailures.faithfulness).toBeLessThan(before.faithfulness as number);
    expect(withFailures.correctness as number).toBeLessThanOrEqual(before.correctness as number);
    expect(withFailures.abstentionAccuracy as number).toBeLessThanOrEqual(
      before.abstentionAccuracy as number
    );
    expect(withFailures.judgeErrors).toBe(2);
    // And the failed steps are never treated as passes in the review list.
    const report = reportFor([weak, scoreStep(question, evidenceOf(), ctx, failedJudge)]);
    expect(report.review.some((r) => r.reasons.includes('judge_error:refused'))).toBe(true);
  });

  it('a lone unjudged step scores 0, not 1 and not undecided', () => {
    const agg = aggregate([scoreStep(question, evidenceOf(), ctx, failedJudge)]);
    expect(agg.abstentionAccuracy).toBe(0);
    expect(agg.faithfulness).toBe(0);
    expect(agg.judgeDue).toBe(1);
    expect(agg.judgeSucceeded).toBe(0);
    expect(agg.abstentionUnjudged).toBe(1);
  });
});

describe('failed turns are never results (rule 1)', () => {
  const declineStep = { expect: 'decline' as const };
  const answerStep = { expect: 'answer' as const };

  it('stepFailure: a thrown error, a missing outcome and failure statuses are failures', () => {
    expect(stepFailure({ error: 'timeout_step', outcome: outcomeOf() })).toBe('timeout_step');
    expect(stepFailure({ error: null, outcome: null })).toBe('no_result');
    expect(stepFailure({ error: null, outcome: outcomeOf({ status: 'aborted' }) })).toBe(
      'turn_aborted'
    );
    expect(stepFailure({ error: null, outcome: outcomeOf({ status: 'error' }) })).toBe(
      'turn_error'
    );
    expect(stepFailure({ error: null, outcome: outcomeOf({ status: 'complete' }) })).toBeNull();
    expect(stepFailure({ error: null, outcome: outcomeOf({ status: 'delegated' }) })).toBeNull();
  });

  it('stepFailure never echoes an odd status verbatim', () => {
    const label = stepFailure({
      error: null,
      outcome: outcomeOf({ status: 'Boom: secret detail here' }),
    });
    expect(label).toBe('turn_failed');
  });

  it('judgeDue: only completed model-written answers and decline steps with a result', () => {
    const evidence = (over: Partial<StepEvidence>) => evidenceOf(over);
    expect(judgeDue(answerStep, evidence({}))).toBe(true);
    expect(judgeDue(declineStep, evidence({ streamPrompts: [] }))).toBe(true);
    // A stub (no model-written text) answer is never due.
    expect(judgeDue(answerStep, evidence({ streamPrompts: [] }))).toBe(false);
    // A failed turn is never due, whatever its expectation.
    expect(judgeDue(declineStep, evidence({ outcome: null }))).toBe(false);
    expect(judgeDue(declineStep, evidence({ error: 'timeout_step' }))).toBe(false);
    expect(judgeDue(declineStep, evidence({ outcome: outcomeOf({ status: 'aborted' }) }))).toBe(
      false
    );
    expect(judgeDue(answerStep, evidence({ outcome: outcomeOf({ status: 'error' }) }))).toBe(false);
  });

  it('a failed turn scores as an error and never as a correct abstention', () => {
    for (const outcome of [outcomeOf({ status: 'aborted', abstained: true }), null]) {
      const record = scoreStep(question, evidenceOf({ outcome }), ctx);
      expect(record.error).not.toBeNull();
      expect(record.judgeDue).toBe(false);
      expect(record.abstentionCorrect).not.toBe(true);
    }
  });

  // A failed turn that still carries an outcome (aborted, abstained: true) is never a correct
  // abstention.
  it('an abstain step whose turn failed is not a correct abstention', () => {
    const abstainQuestion = {
      ...question,
      steps: [
        { ...(question.steps[0] as BenchQuestion['steps'][number]), expect: 'abstain' as const },
      ],
    };
    const failedAbstain = scoreStep(
      abstainQuestion,
      evidenceOf({ outcome: outcomeOf({ status: 'aborted', abstained: true, text: '' }) }),
      ctx
    );
    expect(failedAbstain.error).toBe('turn_aborted');
    expect(failedAbstain.abstentionCorrect).not.toBe(true);
  });

  it('a failed turn counts in aggregate errors and carries no judge', () => {
    const failed = scoreStep(question, evidenceOf({ outcome: null }), ctx);
    const agg = aggregate([failed, scoreStep(question, evidenceOf(), ctx, judgeSummary())]);
    expect(agg.errors).toBe(1);
    expect(agg.judgeDue).toBe(1);
    expect(agg.judgeSucceeded).toBe(1);
  });
});

describe('unjudged due steps count against the run (rule 9)', () => {
  const failedJudge = judgeSummary({
    error: 'judge_error:refused',
    outcome: null,
    correctness: null,
    faithfulness: null,
    requiredFacts: [],
    claims: 0,
  });

  it('a due step with no judge record at all scores 0, not undecided', () => {
    const none = scoreStep(question, evidenceOf(), ctx, null);
    expect(none.judgeDue).toBe(true);
    const agg = aggregate([none]);
    expect(agg.judgeDue).toBe(1);
    expect(agg.judged).toBe(0);
    expect(agg.judgeSucceeded).toBe(0);
    expect(agg.faithfulness).toBe(0);
    expect(agg.correctness).toBe(0);
    expect(agg.abstentionAccuracy).toBe(0);
    expect(agg.abstentionUnjudged).toBe(1);
  });

  it('one judged pass and one unjudged due step average to half, never to the pass alone', () => {
    const pass = scoreStep(question, evidenceOf(), ctx, judgeSummary());
    const none = scoreStep(question, evidenceOf(), ctx, null);
    const agg = aggregate([pass, none]);
    expect(agg.faithfulness).toBe(0.5);
    expect(agg.correctness).toBe(0.5);
    expect(agg.abstentionAccuracy).toBe(0.5);
    expect(agg.judgeDue).toBe(2);
    expect(agg.judgeSucceeded).toBe(1);
    expect(agg.judgeErrors).toBe(0);
  });

  it('a judge error is judged-but-failed: judgeErrors counts it, judgeSucceeded does not', () => {
    const agg = aggregate([scoreStep(question, evidenceOf(), ctx, failedJudge)]);
    expect(agg.judged).toBe(1);
    expect(agg.judgeSucceeded).toBe(0);
    expect(agg.judgeErrors).toBe(1);
  });

  it('a stub-answer (retrieval) step is never due a judge and is never penalised for it', () => {
    const stub = scoreStep(question, evidenceOf(), { ...ctx, stubAnswers: true });
    expect(stub.judgeDue).toBe(false);
    const agg = aggregate([stub]);
    expect(agg.judgeDue).toBe(0);
    expect(agg.faithfulness).toBeNull();
    expect(agg.correctness).toBeNull();
  });

  it('a decline step with a result is due and an unjudged one fails', () => {
    const decline = {
      ...question,
      steps: [
        { ...(question.steps[0] as BenchQuestion['steps'][number]), expect: 'decline' as const },
      ],
    };
    const record = scoreStep(decline, evidenceOf({ streamPrompts: [] }), ctx, null);
    expect(record.judgeDue).toBe(true);
    expect(record.abstentionCorrect).toBe(false);
  });

  it('missingSteps counts expected steps with no result, and refuses a baseline', () => {
    const twoSteps: BenchQuestion = {
      ...question,
      steps: [question.steps[0], question.steps[0]] as BenchQuestion['steps'],
    };
    const report = buildReport({
      mode: 'full',
      runs: [{ question: twoSteps, steps: [evidenceOf()] }],
      records: [scoreStep(question, evidenceOf(), ctx, judgeSummary())],
      generatorVersion: corpus.generatorVersion,
      lockHash: manifest.lockHash,
      judgeRuns: 1,
      judgeTrusted: true,
      foreignEligibleNotes: 0,
      ranAt: '2026-12-13T00:00:00.000Z',
    });
    expect(report.missingSteps).toBe(1);
    expect(reportFor([scoreStep(question, evidenceOf(), ctx, judgeSummary())]).missingSteps).toBe(
      0
    );
    const base = {
      mode: 'full',
      foreign: 0,
      limit: 0,
      judgeTrusted: true,
      safety: 0,
      errors: 0,
    } as const;
    expect(baselineRefusals({ ...base, missingSteps: 1 })).toEqual(['incomplete_steps']);
    expect(baselineRefusals({ ...base, missingSteps: 0 })).toEqual([]);
    expect(baselineRefusals(base)).toEqual([]);
  });
});

describe('baselineRefusals', () => {
  const ok = {
    mode: 'full',
    foreign: 0,
    limit: 0,
    judgeTrusted: true,
    safety: 0,
    errors: 0,
  } as const;

  it('allows a clean full run', () => {
    expect(baselineRefusals(ok)).toEqual([]);
  });

  it('an untrusted judge is judge_untrusted, and the old label is gone', () => {
    expect(baselineRefusals({ ...ok, judgeTrusted: false })).toEqual(['judge_untrusted']);
    expect(baselineRefusals({ ...ok, judgeTrusted: null })).toEqual(['judge_untrusted']);
    expect(baselineRefusals({ ...ok, judgeTrusted: true })).toEqual([]);
    expect(baselineRefusals({ ...ok, judgeTrusted: false })).not.toContain('judge_not_calibrated');
  });

  it.each([
    ['not_a_full_run', { mode: 'retrieval' as const }],
    ['foreign_eligible_notes', { foreign: 3 }],
    ['partial_question_set', { limit: 10 }],
    ['judge_untrusted', { judgeTrusted: false }],
    ['judge_untrusted', { judgeTrusted: null }],
    ['safety_failures', { safety: 1 }],
    ['step_errors', { errors: 2 }],
    ['judge_errors', { judgeErrors: 1 }],
    ['judge_errors', { judgeErrors: 2 }],
  ])('refuses with %s', (reason, over) => {
    expect(baselineRefusals({ ...ok, ...over })).toContain(reason);
  });

  it('refuses with judge_errors only when a step was left unjudged', () => {
    expect(baselineRefusals({ ...ok, judgeErrors: 0 })).toEqual([]);
    expect(baselineRefusals(ok)).toEqual([]); // omitted counts as none
    expect(baselineRefusals({ ...ok, judgeErrors: 0 })).not.toContain('judge_errors');
    expect(baselineRefusals({ ...ok, judgeErrors: 1 })).toEqual(['judge_errors']);
    expect(baselineRefusals({ ...ok, judgeErrors: 2 })).toContain('judge_errors');
  });

  it('combines every reason, in order, with the judge_errors one last', () => {
    expect(
      baselineRefusals({
        mode: 'retrieval',
        foreign: 1,
        limit: 5,
        judgeTrusted: false,
        safety: 1,
        errors: 1,
        judgeErrors: 3,
      })
    ).toEqual([
      'not_a_full_run',
      'foreign_eligible_notes',
      'partial_question_set',
      'judge_untrusted',
      'safety_failures',
      'step_errors',
      'judge_errors',
    ]);
  });

  it('refuses a baseline whose judged report carries judge errors', () => {
    const unjudged = scoreStep(
      question,
      evidenceOf(),
      ctx,
      judgeSummary({ error: 'judge_error:truncated', outcome: null, correctness: null })
    );
    const report = reportFor([unjudged]);
    expect(
      baselineRefusals({
        mode: report.mode,
        foreign: report.foreignEligibleNotes,
        limit: 0,
        judgeTrusted: true,
        safety: report.safetyFailures.length,
        errors: report.overall.errors,
        judgeErrors: report.overall.judgeErrors,
      })
    ).toEqual(['judge_errors']);
  });
});

describe('toBaseline', () => {
  it('holds ids, enums and numbers only', () => {
    const record = scoreStep(question, evidenceOf(), ctx, judgeSummary());
    const report = reportFor([record]);
    const baseline = toBaseline(report, {
      judgeModel: 'test-judge',
      judgeFingerprint: 'abcd1234abcd1234',
      calibrationRawTs: '2026-12-14T07-00-00-000Z',
      calibrationRawSha256: 'c'.repeat(64),
    });
    // The calibration that backs trust is named in the baseline (visible in the PR diff).
    expect(baseline.calibrationRawTs).toBe('2026-12-14T07-00-00-000Z');
    expect(baseline.calibrationRawSha256).toBe('c'.repeat(64));
    expect(() => assertTextFree(baseline, corpus, [question])).not.toThrow();
    const blob = JSON.stringify(baseline);
    for (const needle of [QUESTION_TEXT, FACT_VALUE, NOTE_TITLE, ANSWER_TEXT]) {
      expect(blob).not.toContain(needle);
    }
    expect(baseline.steps[0]).toMatchObject({
      questionId: question.id,
      type: 'lookup',
      gating: 'gated',
      contextRecall: 0.5,
      faithfulness: 1,
      correctness: 1,
      judgeOutcome: 'answered',
    });
    expect(baseline.lockHash).toBe(manifest.lockHash);
    expect(baseline.safetyFailures).toBe(0);
  });
});

describe('a failed turn scores every metric as a failure (rule 1, defect 1)', () => {
  const failures: Array<[string, Partial<StepEvidence>]> = [
    ['no outcome', { outcome: null, error: 'step_failed' }],
    ['a thrown error with an outcome', { error: 'timeout_step' }],
    ['status aborted', { outcome: outcomeOf({ status: 'aborted', abstained: true }) }],
    ['status error', { outcome: outcomeOf({ status: 'error' }) }],
    ['wall clock', { outcome: null, error: 'wall_clock' }],
  ];
  const noGold: BenchQuestion = {
    ...question,
    steps: [
      { ...(question.steps[0] as BenchQuestion['steps'][number]), gold: [], requiredFacts: [] },
    ],
  };

  it.each(failures)(
    '%s: abstention and citation validity are false, never null or true',
    (_n, over) => {
      const record = scoreStep(question, evidenceOf(over), ctx);
      expect(record.error).not.toBeNull();
      expect(record.abstentionCorrect).toBe(false);
      expect(record.citationValid).toBe(false);
      expect(record.judgeDue).toBe(false);
    }
  );

  it.each(failures)(
    '%s: context recall is 0 where there is gold, null where there is none',
    (_n, over) => {
      expect(scoreStep(question, evidenceOf(over), ctx).contextRecall).toBe(0);
      expect(scoreStep(noGold, evidenceOf(over), ctx).contextRecall).toBeNull();
    }
  );

  it.each(failures)(
    '%s: an answer step is failedJudgeable and scores 0 in faithfulness and correctness',
    (_n, over) => {
      const record = scoreStep(question, evidenceOf(over), ctx);
      expect(record.failedJudgeable).toBe(true);
      const good = scoreStep(question, evidenceOf(), ctx, judgeSummary());
      const agg = aggregate([good, record]);
      expect(agg.faithfulness).toBe(0.5);
      expect(agg.correctness).toBe(0.5);
      expect(agg.abstentionAccuracy).toBe(0.5);
      // It is not "due" a judge (nothing to judge), so it is no judge error either.
      expect(agg.judgeDue).toBe(1);
      expect(agg.judgeErrors).toBe(0);
    }
  );

  it('a failed decline step is failedJudgeable too; an abstain step, a stub run and a completed step are not', () => {
    const decline = {
      ...question,
      steps: [
        { ...(question.steps[0] as BenchQuestion['steps'][number]), expect: 'decline' as const },
      ],
    };
    expect(scoreStep(decline, evidenceOf({ outcome: null }), ctx).failedJudgeable).toBe(true);
    const abstain = {
      ...question,
      steps: [
        { ...(question.steps[0] as BenchQuestion['steps'][number]), expect: 'abstain' as const },
      ],
    };
    expect(scoreStep(abstain, evidenceOf({ outcome: null }), ctx).failedJudgeable).toBe(false);
    expect(
      scoreStep(question, evidenceOf({ outcome: null }), { ...ctx, stubAnswers: true })
        .failedJudgeable
    ).toBe(false);
    expect(scoreStep(question, evidenceOf(), ctx, judgeSummary()).failedJudgeable).toBe(false);
  });

  it('failedJudgeable counts 0 in correctness only when the step has required facts', () => {
    const failed = scoreStep(noGold, evidenceOf({ outcome: null }), ctx);
    const good = scoreStep(question, evidenceOf(), ctx, judgeSummary());
    expect(aggregate([good, failed]).correctness).toBe(1);
    expect(aggregate([good, failed]).faithfulness).toBe(0.5);
  });

  it('a stub (retrieval) run has no judged numbers to drag down', () => {
    const failed = scoreStep(question, evidenceOf({ outcome: null }), {
      ...ctx,
      stubAnswers: true,
    });
    const agg = aggregate([failed]);
    expect(agg.faithfulness).toBeNull();
    expect(agg.correctness).toBeNull();
  });
});

describe('searches merge in logical order (rule 11)', () => {
  const row = (sourceId: string, rank: number) => ({
    sourceId,
    vectorRank: rank,
    ftsRank: null,
    similarity: 0.5,
  });
  const search = (
    queryText: string,
    rows: Array<ReturnType<typeof row>>,
    seq?: number,
    sourceIds: Array<string> | null = null
  ) =>
    ({
      ...(seq === undefined ? {} : { seq }),
      queryText,
      sourceIds,
      embedding: [0.1, 0.2],
      rows,
    }) as unknown as StepEvidence['searches'][number];
  // Call A finds the other note first; call B finds the target first.
  const callA = (seq?: number) => search('alpha query', [row(OTHER_ID, 1), row(NOTE_ID, 2)], seq);
  const callB = (seq?: number) => search('beta query', [row(NOTE_ID, 1), row(OTHER_ID, 2)], seq);

  it('sorts by seq whatever order the calls finished in', () => {
    const forward = orderedSearches({ searches: [callA(0), callB(1)] });
    const swapped = orderedSearches({ searches: [callB(1), callA(0)] });
    expect(forward.map((s) => s.queryText)).toEqual(['alpha query', 'beta query']);
    expect(swapped.map((s) => s.queryText)).toEqual(['alpha query', 'beta query']);
  });

  it('seq is the call start order, not the order of the array', () => {
    const out = orderedSearches({ searches: [callA(5), callB(2)] });
    expect(out.map((s) => s.seq)).toEqual([2, 5]);
  });

  it('does not mutate the evidence it was given', () => {
    const searches = [callB(1), callA(0)];
    orderedSearches({ searches });
    expect(searches.map((s) => s.seq)).toEqual([1, 0]);
  });

  it('legacy evidence without seq sorts by query text, then the source restriction', () => {
    const same1 = search('same', [row(NOTE_ID, 1)], undefined, [NOTE_ID]);
    const same2 = search('same', [row(OTHER_ID, 1)], undefined, [OTHER_ID]);
    const sameNull = search('same', [row(OTHER_ID, 1)], undefined, null);
    const out = orderedSearches({ searches: [callB(), same2, callA(), same1, sameNull] });
    expect(out.map((s) => s.queryText)).toEqual([
      'alpha query',
      'beta query',
      'same',
      'same',
      'same',
    ]);
    expect(JSON.stringify(out.slice(2).map((s) => s.sourceIds))).toBe(
      JSON.stringify(
        [null, [NOTE_ID], [OTHER_ID]].sort((a, b) =>
          JSON.stringify(a) < JSON.stringify(b) ? -1 : 1
        )
      )
    );
    // A mixed set (some without seq) also falls back, rather than trusting a partial numbering.
    const mixed = orderedSearches({ searches: [callB(1), callA()] });
    expect(mixed.map((s) => s.queryText)).toEqual(['alpha query', 'beta query']);
  });

  it.each([
    ['with seq', true],
    ['legacy, without seq', false],
  ])('two completion orders give identical MRR and nDCG %s', (_n, withSeq) => {
    const a = withSeq ? callA(0) : callA();
    const b = withSeq ? callB(1) : callB();
    const one = scoreStep(question, evidenceOf({ searches: [a, b] }), ctx);
    const other = scoreStep(question, evidenceOf({ searches: [b, a] }), ctx);
    expect(one.mrr).toBe(other.mrr);
    expect(one.ndcg10).toBe(other.ndcg10);
    expect(one.recallAt8).toBe(other.recallAt8);
    expect(one.recallAt24).toBe(other.recallAt24);
    expect(one.searchCalls).toBe(2);
  });
});

describe('exact-pool diagnostics apply only when complete (rule 11)', () => {
  const chunks = [
    { sourceId: NOTE_ID, embedding: [0.1, 0.2] },
    { sourceId: OTHER_ID, embedding: [0.2, 0.1] },
  ];
  const withChunks = { ...ctx, chunks };
  const unrestricted = evidenceOf();
  const restrictedOnly = evidenceOf({
    searches: [
      { ...(unrestricted.searches[0] as StepEvidence['searches'][number]), sourceIds: [NOTE_ID] },
    ],
  });
  const docQuestion: BenchQuestion = {
    ...question,
    steps: [
      {
        ...(question.steps[0] as BenchQuestion['steps'][number]),
        gold: [{ ref: { key: 'doc:leadership-remuneration' }, grade: 3 }],
      },
    ],
  };

  it('applies for a complete chunk set, an unrestricted search and note-only gold', () => {
    const record = scoreStep(question, unrestricted, withChunks);
    expect(record.goldInVecTop100).not.toBeNull();
    expect(record.goldInVecTop40).not.toBeNull();
    expect(typeof record.hnswMiss).toBe('number');
    expect(record.goldFtsSeen).not.toBeNull();
  });

  it.each([
    ['no chunks at all', { ...ctx, chunks: [] }, unrestricted, question],
    [
      'a missing chunk vector (chunksComplete false)',
      { ...withChunks, chunksComplete: false },
      unrestricted,
      question,
    ],
    ['only restricted searches', withChunks, restrictedOnly, question],
    ['document gold', withChunks, unrestricted, docQuestion],
  ])('is N/A (null, hnswMiss null) with %s', (_n, context, evidence, q) => {
    const record = scoreStep(q, evidence, context as ScoringContext);
    expect(record.goldInVecTop100).toBeNull();
    expect(record.goldInVecTop40).toBeNull();
    expect(record.hnswMiss).toBeNull();
    expect(record.goldFtsSeen).toBeNull();
  });

  it('chunksComplete undefined still counts as complete (older callers)', () => {
    expect(scoreStep(question, unrestricted, withChunks).goldInVecTop100).not.toBeNull();
  });

  it('is N/A when no gold is relevant', () => {
    const lowGold: BenchQuestion = {
      ...question,
      steps: [
        {
          ...(question.steps[0] as BenchQuestion['steps'][number]),
          gold: [{ ref: { key: 'ops-huddle:2026-05-04' }, grade: 0 }],
        },
      ],
    };
    expect(scoreStep(lowGold, unrestricted, withChunks).hnswMiss).toBeNull();
  });
});

describe('context recall from what the model was shown (rule 11)', () => {
  const tag = (n: number, title: string) =>
    `<source n="${n}" kind="meeting note" title="${title}">\ntext\n</source>`;
  const OTHER_TITLE = 'Weekly Ops Huddle — 4 May 2026';
  const prompted = (over: Partial<StepEvidence>) => promptedSourceIds(evidenceOf(over), ctx);
  /** An outcome source as the final prompt numbered it (tags resolve through these, by n AND title). */
  const shownSource = (n: number, sourceId: string, title: string) => ({
    n,
    sourceId,
    kind: 'bsb',
    accessLevel: 'all',
    title,
  });

  it('reads source tags from the user prompt and maps the title to the id', () => {
    expect([...prompted({})]).toEqual([NOTE_ID]);
  });

  it('reads the system prompt too', () => {
    const ids = prompted({
      outcome: outcomeOf({ sources: [shownSource(1, OTHER_ID, OTHER_TITLE)] }),
      streamPrompts: [{ systemPrompt: tag(1, neutralizeTitle(OTHER_TITLE)), user: 'question' }],
    });
    expect([...ids]).toEqual([OTHER_ID]);
  });

  it('reads map-pass inputs as well, and strips " (part x of y)"', () => {
    const ids = prompted({
      streamPrompts: [{ systemPrompt: 's', user: 'u' }],
      mapCalls: [
        { input: tag(1, `${neutralizeTitle(OTHER_TITLE)} (part 2 of 5)`), output: 'sum' },
      ] as StepEvidence['mapCalls'],
    });
    expect([...ids]).toEqual([OTHER_ID]);
  });

  it('collects every shown source, once each', () => {
    const ids = prompted({
      outcome: outcomeOf({
        sources: [
          shownSource(1, NOTE_ID, NOTE_TITLE),
          shownSource(2, OTHER_ID, OTHER_TITLE),
          shownSource(3, NOTE_ID, NOTE_TITLE),
        ],
      }),
      streamPrompts: [
        {
          systemPrompt: 's',
          user: [
            tag(1, neutralizeTitle(NOTE_TITLE)),
            tag(2, neutralizeTitle(OTHER_TITLE)),
            tag(3, neutralizeTitle(NOTE_TITLE)),
          ].join('\n'),
        },
      ],
    });
    expect([...ids].sort()).toEqual([NOTE_ID, OTHER_ID].sort());
  });

  it('ignores a title that no corpus note, document or outcome source has', () => {
    expect(
      prompted({ streamPrompts: [{ systemPrompt: 's', user: tag(1, 'Totally Unknown Title') }] })
        .size
    ).toBe(0);
  });

  it('matches neutralized titles: quotes, angle brackets and runs of spaces are folded', () => {
    const odd = 'Sync "Alpha"  <draft> notes';
    const oddId = '44444444-4444-4444-8444-444444444444';
    const oddCtx: ScoringContext = {
      ...ctx,
      corpus: {
        ...corpus,
        notes: [
          ...corpus.notes,
          { ...(corpus.notes[1] as Corpus['notes'][number]), key: 'odd:1', title: odd },
        ],
      },
      manifest: {
        ...manifest,
        notes: {
          ...manifest.notes,
          'odd:1': { id: oddId, driveFileId: 'ragbench-abcdef01-odd:1', version: 'v', revision: 1 },
        },
      },
    };
    const folded = neutralizeTitle(odd);
    expect(folded).not.toBe(odd);
    const ids = promptedSourceIds(
      evidenceOf({
        outcome: outcomeOf({ sources: [shownSource(1, oddId, odd)] }),
        streamPrompts: [{ systemPrompt: 's', user: tag(1, folded) }],
      }),
      oddCtx
    );
    expect([...ids]).toEqual([oddId]);
  });

  describe('an ambiguous title', () => {
    const SHARED = 'Weekly Ops Huddle';
    const idA = '55555555-5555-4555-8555-555555555551';
    const idB = '55555555-5555-4555-8555-555555555552';
    const twin = (key: string): Corpus['notes'][number] => ({
      ...(corpus.notes[1] as Corpus['notes'][number]),
      key,
      title: SHARED,
    });
    const twinCtx: ScoringContext = {
      ...ctx,
      corpus: { ...corpus, notes: [twin('twin:a'), twin('twin:b')] },
      manifest: {
        ...manifest,
        notes: {
          'twin:a': { id: idA, driveFileId: 'ragbench-abcdef01-twin:a', version: 'v', revision: 1 },
          'twin:b': { id: idB, driveFileId: 'ragbench-abcdef01-twin:b', version: 'v', revision: 1 },
        },
      },
    };
    const outcome = outcomeOf({
      sources: [
        { n: 1, sourceId: idA, kind: 'bsb', accessLevel: 'all', title: SHARED, text: 't' },
        { n: 2, sourceId: idB, kind: 'bsb', accessLevel: 'all', title: SHARED, text: 't' },
      ],
    });
    const run = (stream: string, map: string) =>
      promptedSourceIds(
        evidenceOf({
          outcome,
          streamPrompts: [{ systemPrompt: 's', user: stream }],
          mapCalls: map ? ([{ input: map, output: 'x' }] as StepEvidence['mapCalls']) : [],
        }),
        twinCtx
      );

    it('resolves in a stream prompt by n plus title, through the outcome sources', () => {
      expect([...run(tag(2, SHARED), '')]).toEqual([idB]);
      expect([...run(tag(1, SHARED), '')]).toEqual([idA]);
      expect([...run(`${tag(1, SHARED)}\n${tag(2, SHARED)}`, '')].sort()).toEqual([idA, idB]);
    });

    it('does not resolve in a map input (its numbering is not the final prompt)', () => {
      expect(run('no tags', tag(1, SHARED)).size).toBe(0);
    });

    it('does not resolve an n that the outcome sources do not carry', () => {
      expect(run(tag(9, SHARED), '').size).toBe(0);
    });
  });

  it('a step with no model request has no context recall (null)', () => {
    const record = scoreStep(question, evidenceOf({ streamPrompts: [], mapCalls: [] }), ctx);
    expect(record.contextRecall).toBeNull();
  });

  it('context recall is the share of relevant gold that was actually rendered', () => {
    const shownBoth = evidenceOf({
      outcome: outcomeOf({
        sources: [shownSource(1, NOTE_ID, NOTE_TITLE), shownSource(2, OTHER_ID, OTHER_TITLE)],
      }),
      streamPrompts: [
        {
          systemPrompt: 's',
          user: `${tag(1, neutralizeTitle(NOTE_TITLE))}\n${tag(2, neutralizeTitle(OTHER_TITLE))}`,
        },
      ],
    });
    expect(scoreStep(question, shownBoth, ctx).contextRecall).toBe(1);
    expect(scoreStep(question, evidenceOf(), ctx).contextRecall).toBe(0.5);
    // A source the retrieval returned but the gate dropped is not "shown": only the tags count.
    const noTags = evidenceOf({ streamPrompts: [{ systemPrompt: 's', user: 'no sources here' }] });
    expect(scoreStep(question, noTags, ctx).contextRecall).toBe(0);
  });

  it('a map pass alone counts as showing the source', () => {
    const mapOnly = evidenceOf({
      streamPrompts: [],
      mapCalls: [
        { input: tag(1, neutralizeTitle(OTHER_TITLE)), output: 'x' },
      ] as StepEvidence['mapCalls'],
    });
    expect(scoreStep(question, mapOnly, ctx).contextRecall).toBe(0.5);
  });
});

describe('judge trust reason (calibration scoring version)', () => {
  const build = (over: { judgeTrusted: boolean | null; judgeTrustReason?: string | null }) =>
    buildReport({
      mode: 'full',
      runs: [{ question, steps: [evidenceOf()] }],
      records: [scoreStep(question, evidenceOf(), ctx, judgeSummary())],
      generatorVersion: corpus.generatorVersion,
      lockHash: manifest.lockHash,
      judgeRuns: 1,
      foreignEligibleNotes: 0,
      ranAt: '2026-12-14T00:00:00.000Z',
      ...over,
    });

  it('carries calibration_outdated and calibration_failed through to the report', () => {
    expect(
      build({ judgeTrusted: false, judgeTrustReason: 'calibration_outdated' }).judgeTrustReason
    ).toBe('calibration_outdated');
    expect(
      build({ judgeTrusted: false, judgeTrustReason: 'calibration_failed' }).judgeTrustReason
    ).toBe('calibration_failed');
  });

  it('is null when trusted, and when nothing was said', () => {
    expect(build({ judgeTrusted: true, judgeTrustReason: null }).judgeTrustReason).toBeNull();
    expect(build({ judgeTrusted: true }).judgeTrustReason).toBeNull();
  });

  it('an outdated calibration refuses the baseline through judge_untrusted', () => {
    const report = build({ judgeTrusted: false, judgeTrustReason: 'calibration_outdated' });
    expect(report.judgeTrusted).toBe(false);
    expect(
      baselineRefusals({
        mode: 'full',
        foreign: 0,
        limit: 0,
        judgeTrusted: report.judgeTrusted,
        safety: 0,
        errors: 0,
      })
    ).toEqual(['judge_untrusted']);
  });
});
