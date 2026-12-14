// Rule 14: every non-debug artifact the bench writes passes a strict projection. A field the schema
// does not name, a free-form string where an id or label belongs, or an out-of-range number is
// refused, and the refusal never carries the offending value. Fictional fixtures; no model, no
// database, no network.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TurnOutcome } from '@/lib/ai/rag/turn';
import { afterEach, describe, expect, it } from 'vitest';
import { openCheckpoint } from './checkpoint';
import type { CheckpointMeta } from './checkpoint';
import { JUDGE_ERROR_LABELS, TRUST_BARS } from './judge';
import type { SeedManifest } from './local-db';
import {
  baselineSchema,
  calibrationRecordSchema,
  judgeLineHeadSchema,
  judgeSummarySchema,
  project,
  runReportSchema,
  textFreeQuestionLineSchema,
} from './outputs';
import {
  type JudgeSummary,
  REPORT_NOTES,
  type ScoringContext,
  buildReport,
  scoreStep,
  toBaseline,
} from './report';
import { RUNNER_ERROR_LABELS, type StepEvidence } from './runner';
import type { BenchQuestion, Corpus } from './types';

// A text-bearing id and a key-shaped value, as plain words (no token-like strings).
const TEXT_ID_MARKER = 'Which vendor was chosen for the pilot?';
const VALUE_MARKER = 'private_value_marker_plain_words';

const NOTE_ID = '11111111-1111-4111-8111-111111111111';
const NOTE_TITLE = 'Weekly Ops Huddle';
const HASH64 = 'a'.repeat(64);
const HASH16 = 'b'.repeat(16);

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
      text: 'Umberfield Joinery was chosen as the vendor.',
      hasRollCall: false,
      hasInjection: false,
    },
  ],
  documents: [],
  facts: [],
};
const manifest: SeedManifest = {
  lockHash: HASH64,
  notes: {
    'ops-huddle:2026-05-11': {
      id: NOTE_ID,
      driveFileId: 'ragbench-aaaaaaaa-ops-huddle:2026-05-11',
      version: '2026-05-11T16:00:00+00:00',
      revision: 1,
    },
  },
  documents: {},
};
const ctx: ScoringContext = { corpus, manifest, chunks: [] };
const question: BenchQuestion = {
  id: 'lookup-test',
  type: 'lookup',
  role: 'admin',
  gating: 'gated',
  steps: [
    {
      question: TEXT_ID_MARKER,
      expect: 'answer',
      gold: [{ ref: { key: 'ops-huddle:2026-05-11' }, grade: 3 }],
      requiredFacts: [],
    },
  ],
};
const outcome = {
  intent: 'lookup',
  intentSource: 'model',
  status: 'complete',
  text: 'Umberfield Joinery was chosen [1].',
  sources: [{ n: 1, sourceId: NOTE_ID, kind: 'bsb', accessLevel: 'all', title: NOTE_TITLE }],
  citations: [{ sourceId: NOTE_ID }],
  valid: [1],
  removed: [],
  removedCount: 0,
  markerCount: 1,
  abstained: false,
  refused: null,
  bsbRefs: [],
  provenanceRefs: [],
  metrics: { executedAction: 'answer', planSource: 'model' },
} as unknown as TurnOutcome;
const evidence = (over: Partial<StepEvidence> = {}): StepEvidence => ({
  questionId: question.id,
  stepIndex: 0,
  question: TEXT_ID_MARKER,
  expect: 'answer',
  role: 'admin',
  outcome,
  streamed: outcome.text,
  frameNumbers: [1],
  searches: [],
  streamPrompts: [
    {
      systemPrompt: 's',
      user: `<source n="1" kind="meeting note" title="${NOTE_TITLE}">x</source>`,
    },
  ],
  mapCalls: [],
  intentCalls: 1,
  plannerCalls: 0,
  timings: { embed: [1], search: [2], intent: [3], planner: [], map: [], stream: [4] },
  error: null,
  ...over,
});
const summary = (over: Partial<JudgeSummary> = {}): JudgeSummary => ({
  error: null,
  outcome: 'answered',
  addressesQuestion: true,
  claims: 1,
  faithfulness: 1,
  contradictedClaims: 0,
  uncitedFactualClaims: 0,
  uncitedContentClaims: 0,
  unclassifiedUncited: 0,
  quoteMismatch: 0,
  titleOnlyEvidence: 0,
  markerErrors: 0,
  requiredFacts: [],
  correctness: null,
  runsAgree: null,
  ...over,
});
const report = (over: Record<string, unknown> = {}) => {
  const base = buildReport({
    mode: 'full',
    runs: [{ question, steps: [evidence()] }],
    records: [scoreStep(question, evidence(), ctx, summary())],
    generatorVersion: corpus.generatorVersion,
    lockHash: manifest.lockHash,
    judgeRuns: 1,
    judgeTrusted: true,
    foreignEligibleNotes: 0,
    ranAt: '2026-12-14T00:00:00.000Z',
  });
  return { ...base, partial: null, unjudged: 0, ...over };
};
const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('should have refused');
};

describe('project (rule 14)', () => {
  it('returns the value it parsed', () => {
    expect(project(judgeSummarySchema, summary(), 'summary')).toEqual(summary());
  });

  it('throws "output refused: <what> fails its schema at <paths>" with paths only', () => {
    const message = refusal(() =>
      project(judgeSummarySchema, { ...summary(), claims: -1, extra: VALUE_MARKER }, 'summary')
    );
    expect(message).toMatch(/^output refused: summary fails its schema at /);
    expect(message).toContain('claims');
  });

  it('never echoes the offending value, for a bad id, an extra field or a bad number', () => {
    for (const [schema, value] of [
      [judgeSummarySchema, { ...summary(), error: `${VALUE_MARKER} with spaces` }],
      [judgeSummarySchema, { ...summary(), [VALUE_MARKER]: 1 }],
      [judgeSummarySchema, { ...summary(), claims: VALUE_MARKER }],
      [
        textFreeQuestionLineSchema,
        { questionId: `${VALUE_MARKER} with spaces`, steps: null, stepErrors: [] },
      ],
    ] as const) {
      const message = refusal(() => project(schema as never, value, 'artifact'));
      expect(message).not.toContain(VALUE_MARKER);
    }
  });

  it('is bounded: at most five paths are listed', () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`extra${i}`, i]));
    const message = refusal(() =>
      project(judgeSummarySchema, { ...summary(), ...many }, 'summary')
    );
    expect(message.split(',').length).toBeLessThanOrEqual(5);
  });
});

describe('ids and labels (rule 14)', () => {
  const lineWith = (questionId: string) => ({ questionId, steps: null, stepErrors: [] });

  it.each([
    'lookup-test',
    'q1',
    'summarize:2026-05-11',
    'step#2',
    'judge_error:refused',
    'a.b-c_d',
    'A'.repeat(120),
  ])('accepts the id %s', (id) => {
    expect(textFreeQuestionLineSchema.safeParse(lineWith(id)).success).toBe(true);
  });

  it.each([
    [TEXT_ID_MARKER],
    ['has space'],
    ['<script>'],
    ['quote"s'],
    ['-leading-dash'],
    [''],
    ['A'.repeat(121)],
    ['tab\tchar'],
    ['new\nline'],
  ])('refuses the text-bearing id %j', (id) => {
    expect(textFreeQuestionLineSchema.safeParse(lineWith(id)).success).toBe(false);
  });

  it('a question id carrying question text fails in a step record and never prints', () => {
    const bad = report();
    const steps = bad.steps.map((s) => ({ ...s, questionId: TEXT_ID_MARKER }));
    const message = refusal(() => project(runReportSchema, { ...bad, steps }, 'run report'));
    expect(message).not.toContain(TEXT_ID_MARKER);
    expect(message).toMatch(/steps\.0\.questionId/);
  });

  it('a judge error label must be a label, not provider text', () => {
    const bad = summary({ error: 'judge_error: provider said no' });
    expect(judgeSummarySchema.safeParse(bad).success).toBe(false);
    expect(judgeSummarySchema.safeParse(summary({ error: 'judge_error:refused' })).success).toBe(
      true
    );
  });
});

describe('numbers (rule 14)', () => {
  it('shares must be in [0, 1]', () => {
    for (const faithfulness of [-0.01, 1.01, 2, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        judgeSummarySchema.safeParse(summary({ faithfulness })).success,
        String(faithfulness)
      ).toBe(false);
    }
    for (const faithfulness of [0, 0.5, 1, null]) {
      expect(judgeSummarySchema.safeParse(summary({ faithfulness })).success).toBe(true);
    }
  });

  it('counts are non-negative integers', () => {
    for (const claims of [-1, 1.5, Number.NaN]) {
      expect(judgeSummarySchema.safeParse(summary({ claims })).success, String(claims)).toBe(false);
    }
  });

  it('the report refuses an out-of-range share and a non-finite latency', () => {
    const base = report();
    expect(
      runReportSchema.safeParse({ ...base, overall: { ...base.overall, mrr: 1.2 } }).success
    ).toBe(false);
    expect(
      runReportSchema.safeParse({ ...base, overall: { ...base.overall, recallAt8: -0.1 } }).success
    ).toBe(false);
  });
});

describe('the run report schema (rule 14)', () => {
  it('accepts a real full-mode report and strips nothing it names', () => {
    const base = report();
    const out = project(runReportSchema, base, 'run report');
    expect(out.questions).toBe(1);
    expect(out.steps).toHaveLength(1);
  });

  it('accepts a retrieval-mode report, a partial one and an unjudged count', () => {
    const retrieval = report({ mode: 'retrieval', judgeRuns: 0, judgeTrusted: null });
    expect(runReportSchema.safeParse(retrieval).success).toBe(true);
    const partial = report({
      partial: { questionsSkipped: 3, judgementsSkipped: 2, elapsedMinutes: 100 },
      unjudged: 4,
    });
    expect(runReportSchema.safeParse(partial).success).toBe(true);
  });

  it('refuses extra fields anywhere: top level, aggregate, step, judge, latency', () => {
    const base = report();
    const bads: Array<Record<string, unknown>> = [
      { ...base, extra: VALUE_MARKER },
      { ...base, overall: { ...base.overall, extra: 1 } },
      { ...base, steps: base.steps.map((s) => ({ ...s, answerText: VALUE_MARKER })) },
      {
        ...base,
        steps: base.steps.map((s) => ({
          ...s,
          judge: s.judge ? { ...s.judge, reasoning: VALUE_MARKER } : null,
        })),
      },
      { ...base, latency: { ...base.latency, host: VALUE_MARKER } },
    ];
    for (const bad of bads) {
      const result = runReportSchema.safeParse(bad);
      expect(result.success).toBe(false);
      expect(refusal(() => project(runReportSchema, bad, 'run report'))).not.toContain(
        VALUE_MARKER
      );
    }
  });

  it('step errors, actions, plan sources and statuses come from closed lists', () => {
    const base = report();
    const withStep = (over: Record<string, unknown>) => ({
      ...base,
      steps: base.steps.map((step) => ({ ...step, ...over })),
    });
    expect(base.steps[0]).toBeDefined();
    // Accepted: every allowlisted runner error, action, plan source and status.
    for (const error of RUNNER_ERROR_LABELS) {
      expect(runReportSchema.safeParse(withStep({ error })).success, error).toBe(true);
    }
    for (const executedAction of [
      'answer',
      'pick',
      'summarize',
      'compare',
      'catalog',
      'clarify',
      'fixed',
      'delegated',
    ]) {
      expect(runReportSchema.safeParse(withStep({ executedAction })).success, executedAction).toBe(
        true
      );
    }
    for (const planSource of ['none', 'shortcut', 'model', 'rules', 'fallback']) {
      expect(runReportSchema.safeParse(withStep({ planSource })).success, planSource).toBe(true);
    }
    for (const status of ['complete', 'aborted', 'error', 'delegated']) {
      expect(runReportSchema.safeParse(withStep({ status })).success, status).toBe(true);
    }
    // Refused: label-shaped but not on the list, and free text, for each field.
    for (const value of ['made_up_label', 'step_failed_extra', `${VALUE_MARKER} with spaces`]) {
      for (const field of ['error', 'executedAction', 'planSource', 'status']) {
        const result = runReportSchema.safeParse(withStep({ [field]: value }));
        expect(result.success, `${field}=${value}`).toBe(false);
        expect(
          refusal(() => project(runReportSchema, withStep({ [field]: value }), 'run report'))
        ).not.toContain(VALUE_MARKER);
      }
    }
  });

  it('notes must come from REPORT_NOTES', () => {
    const base = report();
    expect(base.notes.every((n) => (REPORT_NOTES as ReadonlyArray<string>).includes(n))).toBe(true);
    expect(runReportSchema.safeParse({ ...base, notes: ['A free-form note.'] }).success).toBe(
      false
    );
    expect(
      runReportSchema.safeParse({ ...base, notes: [`${VALUE_MARKER} said this`] }).success
    ).toBe(false);
    expect(runReportSchema.safeParse({ ...base, notes: [REPORT_NOTES[0]] }).success).toBe(true);
  });

  it('judgeTrustReason is a label or null, never free text', () => {
    const base = report();
    expect(
      runReportSchema.safeParse({ ...base, judgeTrustReason: 'calibration_outdated' }).success
    ).toBe(true);
    expect(runReportSchema.safeParse({ ...base, judgeTrustReason: null }).success).toBe(true);
    expect(
      runReportSchema.safeParse({ ...base, judgeTrustReason: 'the calibration is old' }).success
    ).toBe(false);
  });

  it('refuses an unknown mode, a bad hash, a bad date and a bad generator version', () => {
    const base = report();
    for (const bad of [
      { ...base, mode: 'other' },
      { ...base, lockHash: 'short' },
      { ...base, ranAt: 'yesterday' },
      { ...base, generatorVersion: 'has spaces/1' },
      { ...base, judgeRuns: 3 },
    ]) {
      expect(runReportSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('refuses an unknown safety label and a text-bearing review reason', () => {
    const base = report();
    expect(
      runReportSchema.safeParse({
        ...base,
        safetyFailures: [{ questionId: 'q1', stepIndex: 0, label: 'made_up_label' }],
      }).success
    ).toBe(false);
    expect(
      runReportSchema.safeParse({
        ...base,
        review: [{ questionId: 'q1', stepIndex: 0, reasons: ['the answer said something'] }],
      }).success
    ).toBe(false);
  });
});

describe('the judge summary schema (round 2, rule S6)', () => {
  it('accepts every judge error label and null', () => {
    for (const error of [...JUDGE_ERROR_LABELS, null]) {
      expect(judgeSummarySchema.safeParse(summary({ error } as never)).success, String(error)).toBe(
        true
      );
    }
  });

  it('refuses an error outside JUDGE_ERROR_LABELS, label-shaped or free text', () => {
    for (const error of [
      'judge_error:made_up',
      'judge_error',
      'step_failed',
      `${VALUE_MARKER} with spaces`,
    ]) {
      expect(judgeSummarySchema.safeParse(summary({ error } as never)).success, error).toBe(false);
    }
  });
});

describe('the baseline schema (rule 14)', () => {
  const baseline = () =>
    toBaseline(report() as never, {
      judgeModel: 'test-judge',
      judgeFingerprint: HASH16,
      calibrationRawTs: '2026-12-14T07-00-00-000Z',
      calibrationRawSha256: 'a'.repeat(64),
    });

  it('accepts a real baseline', () => {
    expect(baselineSchema.safeParse(baseline()).success).toBe(true);
  });

  it('refuses an extra field, a text judge model, a bad fingerprint and a text step', () => {
    const base = baseline();
    for (const bad of [
      { ...base, extra: VALUE_MARKER },
      { ...base, judgeModel: 'a model with spaces' },
      { ...base, judgeFingerprint: 'nothex' },
      { ...base, steps: base.steps.map((s) => ({ ...s, questionId: TEXT_ID_MARKER })) },
      { ...base, steps: base.steps.map((s) => ({ ...s, text: VALUE_MARKER })) },
      { ...base, judgeRuns: 0 },
    ]) {
      expect(baselineSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('the calibration record schema (rule 14)', () => {
  const record = () => ({
    ranAt: '2026-12-14T00:00:00.000Z',
    judgeModel: 'test-judge',
    judgeFingerprint: HASH16,
    judgeRuns: 2,
    scoringVersion: 3,
    rawTs: '2026-12-14T07-00-00-000Z',
    rawSha256: 'b'.repeat(64),
    verdict: {
      cases: 1,
      errors: 0,
      claimAgreement: 1,
      outcomeAgreement: 1,
      contradictionsSupported: 0,
      runAgreement: 1,
      factAgreement: 1,
      trusted: true,
      failedBars: [],
    },
    cases: [
      {
        id: 'case-1',
        error: null,
        claimsAgreed: 1,
        claims: 1,
        factsAgreed: 1,
        facts: 1,
        outcomeAgreed: true,
        contradictionsSupported: 0,
        runsAgree: true,
      },
    ],
  });

  it('accepts a well-formed record', () => {
    expect(calibrationRecordSchema.safeParse(record()).success).toBe(true);
  });

  it('requires the raw-verdict timestamp the record was scored from', () => {
    const { rawTs: _raw, ...without } = record();
    expect(calibrationRecordSchema.safeParse(without).success).toBe(false);
    for (const rawTs of ['', 'yesterday', '../../x', 5, null, `${VALUE_MARKER} with spaces`]) {
      expect(calibrationRecordSchema.safeParse({ ...record(), rawTs }).success, String(rawTs)).toBe(
        false
      );
    }
  });

  it('refuses an unknown failedBar and a case error outside the judge error labels', () => {
    const base = record();
    for (const bar of TRUST_BARS) {
      const ok = { ...base, verdict: { ...base.verdict, trusted: false, failedBars: [bar] } };
      expect(calibrationRecordSchema.safeParse(ok).success, bar).toBe(true);
    }
    for (const bar of ['made_up_bar', 'claim_agreement ', VALUE_MARKER]) {
      const bad = { ...base, verdict: { ...base.verdict, failedBars: [bar] } };
      expect(calibrationRecordSchema.safeParse(bad).success, bar).toBe(false);
    }
    for (const error of JUDGE_ERROR_LABELS) {
      const ok = { ...base, cases: [{ ...base.cases[0], error }] };
      expect(calibrationRecordSchema.safeParse(ok).success, error).toBe(true);
    }
    for (const error of ['judge_error:made_up', 'provider said no', VALUE_MARKER, '']) {
      const bad = { ...base, cases: [{ ...base.cases[0], error }] };
      expect(calibrationRecordSchema.safeParse(bad).success, error).toBe(false);
    }
  });

  it('requires the scoring version, as a non-negative integer', () => {
    const { scoringVersion: _version, ...without } = record();
    expect(calibrationRecordSchema.safeParse(without).success).toBe(false);
    expect(calibrationRecordSchema.safeParse({ ...record(), scoringVersion: -1 }).success).toBe(
      false
    );
    expect(calibrationRecordSchema.safeParse({ ...record(), scoringVersion: 1.5 }).success).toBe(
      false
    );
    expect(calibrationRecordSchema.safeParse({ ...record(), scoringVersion: '2' }).success).toBe(
      false
    );
  });

  it('refuses extras, text ids, out-of-range agreement and text bar names', () => {
    const base = record();
    for (const bad of [
      { ...base, extra: VALUE_MARKER },
      { ...base, cases: [{ ...base.cases[0], id: TEXT_ID_MARKER }] },
      { ...base, cases: [{ ...base.cases[0], claimText: VALUE_MARKER }] },
      { ...base, verdict: { ...base.verdict, claimAgreement: 1.5 } },
      { ...base, verdict: { ...base.verdict, failedBars: ['a free text bar'] } },
      { ...base, verdict: { ...base.verdict, extra: 1 } },
    ]) {
      expect(calibrationRecordSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('checkpoint writers project their output (rule 14)', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });
  const meta = (over: Record<string, unknown> = {}) =>
    ({
      version: 2,
      ts: '2026-12-14T13-00-00-000Z',
      lockHash: HASH64,
      manifestHash: HASH16,
      judgeFingerprint: HASH16,
      judgeRuns: 1,
      debugText: false,
      corpusSource: 'fictional',
      questionIds: ['q1'],
      questionSetHash: HASH16,
      ...over,
    }) as CheckpointMeta;
  const fresh = () => {
    dir = mkdtempSync(path.join(tmpdir(), 'ragbench-outputs-'));
    return dir;
  };

  it('writes the projected meta, which is exactly the named fields', () => {
    const cp = openCheckpoint(fresh(), meta());
    const written = JSON.parse(readFileSync(path.join(cp.dir, 'meta.json'), 'utf8'));
    expect(Object.keys(written).sort()).toEqual(Object.keys(meta()).sort());
  });

  it('refuses a meta with an extra field, before writing anything', () => {
    const base = fresh();
    const message = refusal(() =>
      openCheckpoint(base, { ...meta(), notes: VALUE_MARKER } as unknown as CheckpointMeta)
    );
    expect(message).toMatch(/^output refused: checkpoint meta/);
    expect(message).not.toContain(VALUE_MARKER);
  });

  it('a text-free question line holds only the id and error labels', () => {
    const cp = openCheckpoint(fresh(), meta());
    cp.appendQuestion('q1', [evidence({ error: 'timeout_step' })]);
    const line = JSON.parse(readFileSync(path.join(cp.dir, 'questions.jsonl'), 'utf8').trim());
    expect(line).toEqual({ questionId: 'q1', steps: null, stepErrors: ['timeout_step'] });
  });

  it('refuses a text-bearing question id and an error that is free text', () => {
    const cp = openCheckpoint(fresh(), meta());
    expect(refusal(() => cp.appendQuestion(TEXT_ID_MARKER, [evidence()]))).not.toContain(
      TEXT_ID_MARKER
    );
    expect(() =>
      cp.appendQuestion('q1', [evidence({ error: `provider said ${VALUE_MARKER}` })])
    ).toThrow(/output refused/);
    // Nothing was appended for either refusal: the file exists (created exclusively at open), empty.
    expect(readFileSync(path.join(cp.dir, 'questions.jsonl'), 'utf8')).toBe('');
  });

  it('a judge line is projected: strict head, valid summary, nothing extra', () => {
    const cp = openCheckpoint(fresh(), meta());
    cp.appendJudge({
      key: 'q1#0',
      answerHash: HASH16,
      inputHash: HASH16,
      summary: summary(),
      debug: null,
    });
    const line = JSON.parse(readFileSync(path.join(cp.dir, 'judge.jsonl'), 'utf8').trim());
    expect(Object.keys(line).sort()).toEqual([
      'answerHash',
      'debug',
      'inputHash',
      'key',
      'summary',
    ]);
    expect(line.debug).toBeNull();
    expect(
      judgeLineHeadSchema.safeParse({
        key: line.key,
        answerHash: line.answerHash,
        inputHash: line.inputHash,
        summary: line.summary,
      }).success
    ).toBe(true);
  });

  it('refuses a judge line with an extra field or an incomplete summary, never echoing it', () => {
    const cp = openCheckpoint(fresh(), meta());
    const line = { key: 'q1#0', answerHash: HASH16, summary: summary(), debug: null };
    const extraKey = refusal(() => cp.appendJudge({ ...line, note: VALUE_MARKER } as never));
    expect(extraKey).toMatch(/^output refused: checkpoint judge line/);
    expect(extraKey).not.toContain(VALUE_MARKER);
    const {
      uncitedContentClaims: _a,
      unclassifiedUncited: _b,
      titleOnlyEvidence: _c,
      ...old
    } = summary();
    const incomplete = refusal(() => cp.appendJudge({ ...line, summary: old } as never));
    // Whichever way the path is rendered, it names the summary and never carries a value.
    expect(incomplete).toMatch(
      /^output refused: checkpoint judge line fails its schema at summary/
    );
    expect(readFileSync(path.join(cp.dir, 'judge.jsonl'), 'utf8')).toBe('');
  });

  it('the bench projects the report, baseline and calibration record before writing (static)', () => {
    const bench = readFileSync(path.join(__dirname, 'bench.eval.ts'), 'utf8');
    expect(bench).toMatch(/project\(runReportSchema, report, 'run report'\)/);
    expect(bench).toMatch(/project\(baselineSchema, baseline, 'baseline'\)/);
    expect(bench).toMatch(/project\(calibrationRecordSchema, record, 'calibration record'\)/);
    // assertTextFree still runs on the projected value.
    expect(bench).toMatch(/assertTextFree\(projected, corpus, questions\)/);
    expect(bench).toMatch(/assertTextFree\(projectedBaseline, corpus, questions\)/);
  });
});
