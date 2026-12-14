// Review round 2, group 2 (S2 to S6): evidence rules in the post-check, context recall from
// rendered source tags only, answer-step denominators, legacy evidence ordering and output
// hardening. Fictional fixtures; no database, no model, no network.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { neutralizeTitle } from '@/lib/ai/rag/prompt';
import type { TurnOutcome } from '@/lib/ai/rag/turn';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { assertExamplesSource, loadDebugEntries } from './analyse-judge-debug';
import { evidenceSchema } from './checkpoint-schema';
import { type JudgeVerdict, judgeErrorLabel, postCheck, quoteOnlyRepeatsTitle } from './judge';
import type { JudgeInput } from './judge-prompt';
import type { SeedManifest } from './local-db';
import { project } from './outputs';
import {
  type JudgeSummary,
  type ScoringContext,
  aggregate,
  promptedSourceIds,
  scoreStep,
} from './report';
import { type StepEvidence, mapSourceId } from './runner';
import type { BenchQuestion, Corpus } from './types';

const tmpDirs: Array<string> = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tmp = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ragbench-round2b-'));
  tmpDirs.push(dir);
  return dir;
};

// ---------------------------------------------------------------------------------------------
// S2: evidence in the deterministic post-check

describe('S2: an all-invalid citation list fails closed', () => {
  const input: JudgeInput = {
    question: 'Was the budget approved?',
    answer: 'The budget was approved by the committee.',
    sources: [
      {
        n: 1,
        title: 'Finance sync',
        text: 'The budget was approved by the committee on Monday.',
      },
    ],
    requiredFacts: [],
    expect: 'answer',
  };
  const raw = (over: Partial<JudgeVerdict['claims'][number]> = {}): JudgeVerdict => ({
    claims: [
      {
        text: 'The budget was approved.',
        kind: 'content',
        markers: [1],
        verdict: 'supported',
        evidenceSource: 1,
        evidenceQuote: 'The budget was approved by the committee',
        ...over,
      },
    ],
    requiredFacts: [],
    addressesQuestion: true,
    outcome: 'answered',
  });

  it('a claim citing only non-existent sources has no candidate source: downgraded, a marker error', () => {
    const checked = postCheck(raw({ markers: [9] }), input);
    expect(checked.claims[0]?.verdict).toBe('unsupported');
    expect(checked.claims[0]?.markers).toEqual([]);
    expect(checked.markerErrors).toBe(1);
    expect(checked.quoteMismatch).toBe(1);
  });

  it('...and is NOT counted as an uncited claim, classified or unclassified', () => {
    const checked = postCheck(raw({ markers: [9] }), input);
    expect(checked.uncitedContent).toBe(0);
    expect(checked.unclassifiedUncited).toBe(0);
    // With no answer text at all it still does not become "unclassified".
    const noAnswer = postCheck(raw({ markers: [9, 8] }), { ...input, answer: undefined });
    expect(noAnswer.unclassifiedUncited).toBe(0);
    expect(noAnswer.uncitedContent).toBe(0);
    expect(noAnswer.markerErrors).toBe(2);
  });

  it('the control: the same claim with NO markers is an uncited content claim, still verified', () => {
    const checked = postCheck(raw({ markers: [] }), input);
    expect(checked.claims[0]?.verdict).toBe('supported');
    expect(checked.uncitedContent).toBe(1);
    expect(checked.markerErrors).toBe(0);
  });

  it('a list with one valid and one invalid marker keeps the valid one and verifies normally', () => {
    const checked = postCheck(raw({ markers: [1, 9] }), input);
    expect(checked.claims[0]?.markers).toEqual([1]);
    expect(checked.claims[0]?.verdict).toBe('supported');
    expect(checked.markerErrors).toBe(1);
    expect(checked.uncitedContent).toBe(0);
  });

  it('an all-invalid list never verifies an absence claim by "no sources named" either', () => {
    const absence = postCheck(
      raw({ markers: [7], kind: 'absence', verdict: 'contradicted', evidenceSource: null }),
      input
    );
    expect(absence.claims[0]?.verdict).toBe('unsupported');
    expect(absence.markerErrors).toBe(1);
  });

  it('the internal marker is never leaked onto the checked claims', () => {
    const checked = postCheck(raw({ markers: [9] }), input);
    expect(Object.keys(checked.claims[0] ?? {})).not.toContain('allInvalid');
  });
});

describe('S2: a quote whose only body matches repeat the title is title evidence', () => {
  const TITLE = 'Roadmap review notes for the pilot';
  const source = (text: string) => ({ n: 1, title: TITLE, text });

  it('quoteOnlyRepeatsTitle: every body match sits inside a verbatim title repeat', () => {
    expect(quoteOnlyRepeatsTitle('review notes for', source(`${TITLE}. Nothing else.`))).toBe(true);
    // Two repeats of the title, still only inside titles.
    expect(quoteOnlyRepeatsTitle('review notes for', source(`${TITLE}\n${TITLE}`))).toBe(true);
  });

  it('is false when the quote also appears OUTSIDE a title repeat', () => {
    expect(
      quoteOnlyRepeatsTitle(
        'review notes for',
        source(`${TITLE}. We held review notes for the vendor.`)
      )
    ).toBe(false);
  });

  it('is false when the quote is not in the title, is empty, or has no body match', () => {
    expect(quoteOnlyRepeatsTitle('vendor was chosen', source(`${TITLE}. Vendor was chosen.`))).toBe(
      false
    );
    expect(quoteOnlyRepeatsTitle('', source(TITLE))).toBe(false);
    expect(quoteOnlyRepeatsTitle('review notes for', source('Unrelated body text.'))).toBe(false);
    expect(quoteOnlyRepeatsTitle('review notes for', undefined)).toBe(false);
  });

  const input = (text: string): JudgeInput => ({
    question: 'What was decided?',
    answer: 'The vendor was selected [1].',
    sources: [source(text)],
    requiredFacts: [],
    expect: 'answer',
  });
  const raw = (claimText: string): JudgeVerdict => ({
    claims: [
      {
        text: claimText,
        kind: 'content',
        markers: [1],
        verdict: 'supported',
        evidenceSource: 1,
        evidenceQuote: 'review notes for the pilot',
      },
    ],
    requiredFacts: [],
    addressesQuestion: true,
    outcome: 'answered',
  });

  it('postCheck: a claim "proven" only by a title-repeat quote is title_only and unsupported', () => {
    const checked = postCheck(raw('The vendor was selected.'), input(`${TITLE}. Nothing else.`));
    expect(checked.claims[0]?.verdict).toBe('unsupported');
    expect(checked.claims[0]?.evidenceCheck).toBe('title_only');
    expect(checked.titleOnlyEvidence).toBe(1);
    expect(checked.quoteMismatch).toBe(0);
  });

  it('postCheck: unless the title itself covers the claim (a provenance claim)', () => {
    const checked = postCheck(
      raw('The roadmap review notes for the pilot.'),
      input(`${TITLE}. Nothing else.`)
    );
    expect(checked.claims[0]?.verdict).toBe('supported');
    expect(checked.titleOnlyEvidence).toBe(0);
  });

  it('postCheck: a body match outside the title repeat still verifies the claim', () => {
    const checked = postCheck(
      raw('The vendor was selected.'),
      input(`${TITLE}. In the review notes for the pilot the vendor was selected.`)
    );
    expect(checked.claims[0]?.verdict).toBe('supported');
    expect(checked.titleOnlyEvidence).toBe(0);
  });
});

describe('S6: judgeErrorLabel type-checks the reason', () => {
  const cjError = (reason: unknown, name = 'CompleteJsonError') =>
    Object.assign(new Error('x'), { name, reason });

  it('an allowlisted string reason from a CompleteJsonError names its label', () => {
    expect(judgeErrorLabel(cjError('refused'))).toBe('judge_error:refused');
    expect(judgeErrorLabel(cjError('truncated'))).toBe('judge_error:truncated');
  });

  it.each([
    ['an object with a string form', { toString: () => 'refused' }],
    ['an array', ['refused']],
    ['a number', 7],
    ['null', null],
    ['undefined', undefined],
    ['a boolean', true],
  ])('a non-string reason (%s) is judge_error:provider, never coerced', (_name, reason) => {
    expect(judgeErrorLabel(cjError(reason))).toBe('judge_error:provider');
  });

  it('an unknown reason, another error name, and a non-object are judge_error:provider', () => {
    expect(judgeErrorLabel(cjError('made_up'))).toBe('judge_error:provider');
    expect(judgeErrorLabel(cjError('refused', 'Error'))).toBe('judge_error:provider');
    expect(judgeErrorLabel(null)).toBe('judge_error:provider');
    expect(judgeErrorLabel('refused')).toBe('judge_error:provider');
  });
});

// ---------------------------------------------------------------------------------------------
// Shared report fixtures (S3 to S5)

const A_ID = '11111111-1111-4111-8111-111111111111';
const B_ID = '22222222-2222-4222-8222-222222222222';
const TITLE_A = 'Alpha Sync - 1 May 2026';
const TITLE_B = 'Beta Sync - 2 May 2026';
const QUESTION = 'Which vendor was chosen for the Russet Compass pilot?';
const CLAIM = 'Umberfield Joinery was selected as the vendor.';
const SECTION_A =
  'Alpha section one covers the Russet Compass pilot vendor selection in detail today.';

const note = (key: string, title: string, text: string): Corpus['notes'][number] => ({
  key,
  series: 'sync',
  role: 'target',
  title,
  date: '2026-05-01',
  modifiedAt: '2026-05-01T16:00:00.000Z',
  text,
  hasRollCall: false,
  hasInjection: false,
});
const corpus: Corpus = {
  generatorVersion: 'test/1',
  evalToday: '2026-12-01',
  notes: [
    note('sync:a', TITLE_A, `Intro. ${SECTION_A} Outro.`),
    note('sync:b', TITLE_B, 'Other body.'),
  ],
  documents: [],
  facts: [],
};
const manifest: SeedManifest = {
  lockHash: 'abcdef0123456789',
  notes: {
    'sync:a': { id: A_ID, driveFileId: 'ragbench-abcdef01-sync:a', version: 'v', revision: 1 },
    'sync:b': { id: B_ID, driveFileId: 'ragbench-abcdef01-sync:b', version: 'v', revision: 1 },
  },
  documents: {},
};
const ctx: ScoringContext = { corpus, manifest, chunks: [] };

const tag = (n: number, title: string) =>
  `<source n="${n}" kind="meeting note" title="${neutralizeTitle(title)}">\ntext\n</source>`;
const tagLine = (n: number, title: string) =>
  `<source n="${n}" kind="meeting note" title="${neutralizeTitle(title)}">`;
const shown = (n: number, sourceId: string, title: string | undefined) => ({
  n,
  sourceId,
  kind: 'bsb',
  accessLevel: 'all',
  ...(title === undefined ? {} : { title }),
});
const outcomeOf = (over: Record<string, unknown> = {}): TurnOutcome =>
  ({
    intent: 'lookup',
    intentSource: 'model',
    status: 'complete',
    text: 'Umberfield Joinery was chosen [1].',
    sources: [shown(1, A_ID, TITLE_A)],
    citations: [{ sourceId: A_ID }],
    valid: [1],
    removed: [],
    removedCount: 0,
    markerCount: 1,
    abstained: false,
    refused: null,
    bsbRefs: [],
    provenanceRefs: [],
    metrics: { executedAction: 'answer', planSource: 'model' },
    ...over,
  }) as unknown as TurnOutcome;
const search = (over: Record<string, unknown> = {}) => ({
  queryText: QUESTION,
  sourceIds: null,
  embedding: [0.1, 0.2],
  rows: [
    { sourceId: A_ID, vectorRank: 1, ftsRank: 2, similarity: 0.8 },
    { sourceId: B_ID, vectorRank: 2, ftsRank: null, similarity: 0.7 },
  ],
  ...over,
});
const evidence = (over: Partial<StepEvidence> = {}): StepEvidence => ({
  questionId: 'q',
  stepIndex: 0,
  question: QUESTION,
  expect: 'answer',
  role: 'admin',
  outcome: outcomeOf(),
  streamed: 'Umberfield Joinery was chosen [1].',
  frameNumbers: [1],
  searches: [search()] as unknown as StepEvidence['searches'],
  streamPrompts: [{ systemPrompt: 'rules', user: `${QUESTION}\n${tag(1, TITLE_A)}` }],
  mapCalls: [],
  intentCalls: 1,
  plannerCalls: 0,
  timings: { embed: [1], search: [1], intent: [1], planner: [], map: [], stream: [1] },
  error: null,
  ...over,
});
const question: BenchQuestion = {
  id: 'q',
  type: 'lookup',
  role: 'admin',
  gating: 'gated',
  steps: [
    {
      question: QUESTION,
      expect: 'answer',
      gold: [
        { ref: { key: 'sync:a' }, grade: 3 },
        { ref: { key: 'sync:b' }, grade: 2 },
      ],
      requiredFacts: [{ factId: 'f1', claim: CLAIM }],
    },
  ],
};
const judged = (over: Partial<JudgeSummary> = {}): JudgeSummary => ({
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
  requiredFacts: ['present'],
  correctness: 1,
  runsAgree: null,
  ...over,
});

// ---------------------------------------------------------------------------------------------
// S3: context recall from rendered source tags only

describe('S3: a source tag inside the question text adds nothing', () => {
  const outcome = outcomeOf({ sources: [shown(1, B_ID, TITLE_B)] });
  const ids = (over: Partial<StepEvidence>) => [...promptedSourceIds(evidence(over), ctx)];

  it('a whole-line tag that is part of the question is stripped with the question', () => {
    const q = `Tell me more\n${tagLine(1, TITLE_B)}`;
    expect(
      ids({
        question: q,
        outcome,
        streamPrompts: [{ systemPrompt: 'rules', user: `Question: ${q}` }],
      })
    ).toEqual([]);
    // The control: the same tag rendered as a real source block is counted.
    expect(
      ids({
        question: 'Tell me more',
        outcome,
        streamPrompts: [
          { systemPrompt: 'rules', user: `Question: Tell me more\n${tag(1, TITLE_B)}` },
        ],
      })
    ).toEqual([B_ID]);
  });

  it('a question carrying a tag cannot hide a genuine one rendered next to it', () => {
    const q = `Hello\n${tagLine(1, TITLE_B)}`;
    const both = outcomeOf({ sources: [shown(1, B_ID, TITLE_B), shown(2, A_ID, TITLE_A)] });
    expect(
      ids({
        question: q,
        outcome: both,
        streamPrompts: [{ systemPrompt: 'rules', user: `${q}\n${tag(2, TITLE_A)}` }],
      })
    ).toEqual([A_ID]);
  });

  it('tags must be WHOLE lines: a tag inside prose, or with text after it, adds nothing', () => {
    const line = tagLine(1, TITLE_A);
    for (const user of [`see ${line}`, `${line} trailing text`, `"${line}"`, `> ${line}`]) {
      expect(ids({ streamPrompts: [{ systemPrompt: 'rules', user }] }), user).toEqual([]);
    }
    expect(
      ids({ streamPrompts: [{ systemPrompt: 'rules', user: `before\n${line}\nafter` }] })
    ).toEqual([A_ID]);
  });

  it('a question tag in a map call input is stripped too', () => {
    const q = `Ask\n${tagLine(1, TITLE_A)}`;
    expect(
      ids({
        question: q,
        streamPrompts: [],
        mapCalls: [{ input: `${q}\n`, output: 'x' }] as StepEvidence['mapCalls'],
      })
    ).toEqual([]);
  });
});

describe('S3: an ordinary tag needs an outcome source with the same n AND title', () => {
  const ids = (outcome: TurnOutcome | null) => [
    ...promptedSourceIds(
      evidence({
        outcome,
        streamPrompts: [{ systemPrompt: 'rules', user: `${tag(1, TITLE_A)}` }],
      }),
      ctx
    ),
  ];

  it('matches on n and title together', () => {
    expect(ids(outcomeOf({ sources: [shown(1, A_ID, TITLE_A)] }))).toEqual([A_ID]);
  });

  it('adds nothing when the title differs, even at the same n', () => {
    expect(ids(outcomeOf({ sources: [shown(1, A_ID, TITLE_B)] }))).toEqual([]);
  });

  it('adds nothing when n differs, even with the same title', () => {
    expect(ids(outcomeOf({ sources: [shown(2, A_ID, TITLE_A)] }))).toEqual([]);
  });

  it('adds nothing when the outcome source has no title, no sources, or there is no outcome', () => {
    expect(ids(outcomeOf({ sources: [shown(1, A_ID, undefined)] }))).toEqual([]);
    expect(ids(outcomeOf({ sources: [] }))).toEqual([]);
    expect(ids(null)).toEqual([]);
  });

  it('a unique corpus title is no longer enough on its own for a prompt tag', () => {
    // TITLE_A is unique in the corpus, but nothing in the outcome vouches for the tag.
    expect(ids(outcomeOf({ sources: [shown(1, B_ID, TITLE_B)] }))).toEqual([]);
  });
});

describe('S3: a map call resolves through the source id recorded at dispatch', () => {
  const call = (input: string, sourceId?: string | null) =>
    ({
      input,
      output: 'x',
      ...(sourceId === undefined ? {} : { sourceId }),
    }) as StepEvidence['mapCalls'][number];
  const ids = (mapCall: StepEvidence['mapCalls'][number], context: ScoringContext = ctx) => [
    ...promptedSourceIds(evidence({ streamPrompts: [], mapCalls: [mapCall] }), context),
  ];

  it('a recorded sourceId resolves only when that source title equals the tag title', () => {
    expect(ids(call(tag(1, TITLE_A), A_ID))).toEqual([A_ID]);
    expect(ids(call(tag(1, TITLE_A), A_ID.toUpperCase()))).toEqual([A_ID]);
    expect(ids(call(tag(1, TITLE_B), A_ID))).toEqual([]);
    expect(ids(call(tag(1, TITLE_A), B_ID))).toEqual([]);
    expect(ids(call(tag(1, TITLE_A), '99999999-9999-4999-8999-999999999999'))).toEqual([]);
  });

  it('a null sourceId adds nothing, even for a unique title', () => {
    expect(ids(call(tag(1, TITLE_A), null))).toEqual([]);
  });

  it('a legacy (absent) sourceId falls back to a title unique in the corpus', () => {
    expect(ids(call(tag(1, TITLE_A)))).toEqual([A_ID]);
    const twinCtx: ScoringContext = {
      ...ctx,
      corpus: {
        ...corpus,
        notes: [note('sync:a', TITLE_A, 'a'), note('sync:b', TITLE_A, 'b')],
      },
    };
    expect(ids(call(tag(1, TITLE_A)), twinCtx)).toEqual([]);
    // An explicit id still resolves in the ambiguous corpus.
    expect(ids(call(tag(1, TITLE_A), B_ID), twinCtx)).toEqual([B_ID]);
  });

  it('strips " (part x of y)" from the tag title', () => {
    expect(ids(call(tag(1, `${TITLE_A} (part 2 of 5)`), A_ID))).toEqual([A_ID]);
  });
});

describe('S3: mapSourceId finds the one corpus source containing a section', () => {
  const section = (body: string) => `<source n="1" kind="section" title="x">\n${body}\n</source>`;
  const deps = { corpus, manifest };

  it('returns the unique source (lower-cased id) whose text contains the section opening', () => {
    expect(mapSourceId(section(SECTION_A), deps)).toBe(A_ID);
  });

  it('is whitespace-insensitive', () => {
    expect(mapSourceId(section(SECTION_A.replace(/ /g, '  \n')), deps)).toBe(A_ID);
  });

  it('is null when no corpus source contains it', () => {
    expect(
      mapSourceId(
        section('A completely different passage about nothing in the corpus at all.'),
        deps
      )
    ).toBeNull();
  });

  it('is null when several sources contain it', () => {
    const both: Corpus = {
      ...corpus,
      notes: [corpus.notes[0] as Corpus['notes'][number], note('sync:b', TITLE_B, SECTION_A)],
    };
    expect(mapSourceId(section(SECTION_A), { corpus: both, manifest })).toBeNull();
  });

  it('is null for a section too short to identify, or an input with no section block', () => {
    expect(mapSourceId(section('Alpha section'), deps)).toBeNull();
    expect(mapSourceId(SECTION_A, deps)).toBeNull();
    expect(mapSourceId('', deps)).toBeNull();
  });

  it('counts a document too, and ignores a source with no seeded id', () => {
    const doc: Corpus = {
      ...corpus,
      notes: [],
      documents: [{ key: 'doc:x', title: 'Doc', accessLevel: 'all', text: SECTION_A }] as never,
    };
    const docId = '33333333-3333-4333-8333-333333333333';
    expect(
      mapSourceId(section(SECTION_A), {
        corpus: doc,
        manifest: { ...manifest, documents: { 'doc:x': { id: docId } } },
      })
    ).toBe(docId);
    expect(mapSourceId(section(SECTION_A), { corpus: doc, manifest })).toBeNull();
  });
});

describe('S3: the stored map evidence accepts the dispatch source id', () => {
  const mapCalls = evidenceSchema.shape.mapCalls;

  it('accepts a source id, null, and an absent one (older checkpoints)', () => {
    expect(mapCalls.safeParse([{ input: 'i', output: 'o', sourceId: A_ID }]).success).toBe(true);
    expect(mapCalls.safeParse([{ input: 'i', output: 'o', sourceId: null }]).success).toBe(true);
    expect(mapCalls.safeParse([{ input: 'i', output: 'o' }]).success).toBe(true);
  });

  it('still refuses extra keys, a non-string id and an oversize id', () => {
    expect(mapCalls.safeParse([{ input: 'i', output: 'o', extra: 1 }]).success).toBe(false);
    expect(mapCalls.safeParse([{ input: 'i', output: 'o', sourceId: 5 }]).success).toBe(false);
    expect(
      mapCalls.safeParse([{ input: 'i', output: 'o', sourceId: 'x'.repeat(101) }]).success
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// S4: denominators

describe('S4: a fixed reply on an answer step with required facts fails correctness', () => {
  const fixed = (over: Partial<StepEvidence> = {}) =>
    evidence({
      streamPrompts: [],
      streamed: 'Could you tell me which meeting you mean?',
      outcome: outcomeOf({ text: 'Could you tell me which meeting you mean?', sources: [] }),
      ...over,
    });

  it('a completed step with no model request, no failure and no judgement is nonAnswer', () => {
    const record = scoreStep(question, fixed(), ctx);
    expect(record.nonAnswer).toBe(true);
    expect(record.abstentionCorrect).toBe(false);
    expect(record.judgeDue).toBe(false);
    expect(record.error).toBeNull();
  });

  it('scores correctness 0 in the aggregate, and leaves faithfulness alone', () => {
    const nonAnswer = scoreStep(question, fixed(), ctx);
    const good = scoreStep(question, evidence(), ctx, judged());
    expect(good.nonAnswer).toBe(false);
    expect(aggregate([nonAnswer]).correctness).toBe(0);
    expect(aggregate([nonAnswer, good]).correctness).toBe(0.5);
    // Faithfulness: the fixed reply is not counted (neither 0 nor 1).
    expect(aggregate([nonAnswer, good]).faithfulness).toBe(1);
    expect(aggregate([nonAnswer]).faithfulness).toBeNull();
  });

  it('fails outcome accuracy: it counts against abstention accuracy, never excluded', () => {
    const nonAnswer = scoreStep(question, fixed(), ctx);
    const good = scoreStep(question, evidence(), ctx, judged());
    expect(aggregate([nonAnswer, good]).abstentionAccuracy).toBe(0.5);
    expect(aggregate([good]).abstentionAccuracy).toBe(1);
  });

  it('is not set for a judged run, a stub run, a failed step, no required facts or another expectation', () => {
    expect(scoreStep(question, evidence(), ctx, judged()).nonAnswer).toBe(false);
    expect(scoreStep(question, fixed(), { ...ctx, stubAnswers: true }).nonAnswer).toBe(false);
    expect(scoreStep(question, fixed({ error: 'timeout_step' }), ctx).nonAnswer).toBe(false);
    const noFacts: BenchQuestion = {
      ...question,
      steps: [{ ...(question.steps[0] as BenchQuestion['steps'][number]), requiredFacts: [] }],
    };
    expect(scoreStep(noFacts, fixed(), ctx).nonAnswer).toBe(false);
    const abstain: BenchQuestion = {
      ...question,
      steps: [{ ...(question.steps[0] as BenchQuestion['steps'][number]), expect: 'abstain' }],
    };
    expect(scoreStep(abstain, fixed({ expect: 'abstain' }), ctx).nonAnswer).toBe(false);
  });
});

describe('S4: hnswMiss is N/A when no step had pool observations', () => {
  const base = scoreStep(question, evidence(), ctx);

  it('is null when every record is null, and a count (even 0) once any step observed', () => {
    expect(base.hnswMiss).toBeNull();
    expect(aggregate([base, base]).hnswMiss).toBeNull();
    expect(aggregate([]).hnswMiss).toBeNull();
    expect(aggregate([{ ...base, hnswMiss: 0 }, base]).hnswMiss).toBe(0);
    expect(aggregate([{ ...base, hnswMiss: 2 }, { ...base, hnswMiss: 1 }, base]).hnswMiss).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------
// S5: legacy evidence ordering

describe('S5: legacy steps (no seq) with several searches have no trustworthy rank', () => {
  const second = search({
    queryText: 'another query',
    rows: [{ sourceId: B_ID, vectorRank: 1, ftsRank: 1, similarity: 0.9 }],
  });
  const legacy = (searches: Array<Record<string, unknown>>) =>
    evidence({ searches: searches as unknown as StepEvidence['searches'] });
  const ordered = (searches: Array<Record<string, unknown>>) =>
    legacy(searches.map((s, i) => ({ ...s, seq: i + 1 })));

  it('two or more searches without seq: mrr and ndcg10 are null', () => {
    const record = scoreStep(question, legacy([search(), second]), ctx);
    expect(record.mrr).toBeNull();
    expect(record.ndcg10).toBeNull();
  });

  it('recall@k is unchanged by the missing order', () => {
    const noSeq = scoreStep(question, legacy([search(), second]), ctx);
    const withSeq = scoreStep(question, ordered([search(), second]), ctx);
    expect(noSeq.recallAt8).not.toBeNull();
    expect(noSeq.recallAt8).toBe(withSeq.recallAt8);
    expect(noSeq.recallAt24).toBe(withSeq.recallAt24);
  });

  it('with seq on every search the rank metrics are present', () => {
    const record = scoreStep(question, ordered([search(), second]), ctx);
    expect(record.mrr).not.toBeNull();
    expect(record.ndcg10).not.toBeNull();
  });

  it('a single search without seq is unambiguous: rank metrics are present', () => {
    const record = scoreStep(question, legacy([search()]), ctx);
    expect(record.mrr).not.toBeNull();
    expect(record.ndcg10).not.toBeNull();
  });

  it('a mix (some searches without seq) is still unordered', () => {
    const record = scoreStep(question, legacy([{ ...search(), seq: 1 }, second]), ctx);
    expect(record.mrr).toBeNull();
    expect(record.ndcg10).toBeNull();
  });

  it('the aggregate skips the N/A values instead of treating them as zero', () => {
    const unordered = scoreStep(question, legacy([search(), second]), ctx);
    const good = scoreStep(question, ordered([search()]), ctx);
    expect(aggregate([unordered, good]).mrr).toBe(good.mrr);
    expect(aggregate([unordered]).mrr).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// S6: output and input hardening

describe('S6: project() masks data-derived path segments', () => {
  const MARKER = 'private_key_marker_plain_words';
  const schema = z
    .object({
      counts: z.record(z.string(), z.number()),
      rows: z.array(z.object({ id: z.string() }).strict()),
      name: z.string(),
    })
    .strict();
  const message = (value: unknown) => {
    try {
      project(schema, value, 'thing');
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('should have refused');
  };

  it('a record key taken from the data is shown as *, never echoed', () => {
    const text = message({ counts: { [MARKER]: 'not a number' }, rows: [], name: 'n' });
    expect(text).toBe('output refused: thing fails its schema at counts.*');
    expect(text).not.toContain(MARKER);
  });

  it('keeps schema field names and numeric indexes', () => {
    expect(message({ counts: {}, rows: [{ id: 5 }], name: 'n' })).toBe(
      'output refused: thing fails its schema at rows.0.id'
    );
    expect(message({ counts: {}, rows: [], name: 5 })).toBe(
      'output refused: thing fails its schema at name'
    );
  });

  it('a nested record key several levels down is masked wherever it appears', () => {
    const nested = z
      .object({ byType: z.record(z.string(), z.object({ steps: z.number() }).strict()) })
      .strict();
    let text = '';
    try {
      project(nested, { byType: { [MARKER]: { steps: 'x' } } }, 'report');
    } catch (error) {
      text = (error as Error).message;
    }
    expect(text).toBe('output refused: report fails its schema at byType.*.steps');
    expect(text).not.toContain(MARKER);
  });
});

describe('S6: --examples only from a verified checkpoint directory', () => {
  it('refuses a standalone judge-debug file, and a path that does not exist', () => {
    const scratch = tmp();
    const file = path.join(scratch, 'judge-debug-2026-12-14T12-00-00-000Z.json');
    writeFileSync(file, '[]');
    expect(() => assertExamplesSource(file, scratch)).toThrow(
      'input refused: --examples needs a fictional checkpoint directory'
    );
    expect(() => assertExamplesSource(path.join(scratch, 'nope'), scratch)).toThrow(
      /needs a fictional checkpoint directory/
    );
  });

  it('accepts a checkpoint directory inside the scratch directory', () => {
    const scratch = tmp();
    const dir = path.join(scratch, 'checkpoint-2026-12-14T12-00-00-000Z');
    mkdirSync(dir);
    expect(() => assertExamplesSource(dir, scratch)).not.toThrow();
  });

  it('refuses a directory outside the scratch directory', () => {
    const scratch = tmp();
    const outside = tmp();
    expect(() => assertExamplesSource(outside, scratch)).toThrow(/path refused/);
  });
});

describe('S6: the analyser confines the checkpoint meta and judge files', () => {
  const TS = '2026-12-14T12-00-00-000Z';
  const HASH64 = 'a'.repeat(64);
  const HASH16 = 'b'.repeat(16);
  const meta = {
    version: 2,
    ts: TS,
    lockHash: HASH64,
    manifestHash: HASH16,
    judgeFingerprint: HASH16,
    judgeRuns: 1,
    debugText: true,
    corpusSource: 'fictional',
    questionIds: ['q1'],
    questionSetHash: HASH16,
  };
  /** A checkpoint dir in a scratch whose `name` entry is a junction to an outside directory. */
  const withEscape = (name: 'meta.json' | 'judge.jsonl', ctx: { skip: (n?: string) => void }) => {
    const scratch = tmp();
    const outside = tmp();
    const cp = path.join(scratch, `checkpoint-${TS}`);
    mkdirSync(cp);
    if (name !== 'meta.json') writeFileSync(path.join(cp, 'meta.json'), JSON.stringify(meta));
    try {
      symlinkSync(outside, path.join(cp, name), 'junction');
    } catch {
      ctx.skip('links cannot be created here');
      return null;
    }
    return { scratch, cp };
  };

  it('a meta.json that is a link out of the scratch directory is refused', (ctx) => {
    const made = withEscape('meta.json', ctx);
    if (!made) return;
    expect(() => loadDebugEntries(made.cp, made.scratch)).toThrow(/path refused/);
  });

  it('a judge.jsonl that is a link out of the scratch directory is refused', (ctx) => {
    const made = withEscape('judge.jsonl', ctx);
    if (!made) return;
    expect(() => loadDebugEntries(made.cp, made.scratch)).toThrow(/path refused/);
  });
});
