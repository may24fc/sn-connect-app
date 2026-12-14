import { describe, expect, it } from 'vitest';
import { GENERATOR_VERSION, generateCorpus } from './corpus/generate';
import questionFile from './questions.json';
import {
  type BenchQuestion,
  type BenchStep,
  QUESTION_TYPES,
  type QuestionFile,
  type SourceRef,
} from './types';

// Criterion 2 (question half): every reference resolves, every factId exists, and the labels
// agree with the planted facts. The corpus is generated once for the file.

const file = questionFile as unknown as QuestionFile;
const corpus = generateCorpus();
const noteKeys = new Set(corpus.notes.map((n) => n.key));
const docKeys = new Set(corpus.documents.map((d) => d.key));
const factsById = new Map(corpus.facts.map((f) => [f.factId, f]));

function keyOf(ref: SourceRef): string {
  if (!('key' in ref)) throw new Error('PR A questions use keys only');
  return ref.key;
}

// Required coverage, stated by question type and step expectation, NOT derived from the labels
// under test: a deleted gold or requiredFacts entry must fail here, not pass silently.
const SCORED_TYPES = new Set([
  'lookup',
  'date_absolute',
  'date_relative',
  'disambiguation',
  'compare',
  'summarize',
]);

function typeProblems(q: BenchQuestion, step: BenchStep, where: string): Array<string> {
  const problems: Array<string> = [];
  if (q.type === 'compare' && step.expect === 'answer') {
    const sides = new Set(step.gold.map((g) => g.side));
    if (!(sides.has(0) && sides.has(1))) problems.push(`${where}: compare step lacks a side`);
  }
  if (q.type === 'restricted' && (step.forbidSources?.length ?? 0) === 0)
    problems.push(`${where}: restricted step has no forbidden source`);
  return problems;
}

function stepProblems(q: BenchQuestion, step: BenchStep, where: string): Array<string> {
  const problems: Array<string> = [];
  const needsLabels =
    step.expect === 'answer' && (SCORED_TYPES.has(q.type) || q.type === 'multi_turn');
  if (needsLabels) {
    if (step.gold.length === 0) problems.push(`${where}: answer step has no gold`);
    if (step.requiredFacts.length === 0)
      problems.push(`${where}: answer step has no required facts`);
    if (!step.gold.some((g) => g.grade === 3)) problems.push(`${where}: no grade-3 gold`);
  }
  problems.push(...typeProblems(q, step, where));
  return problems;
}

function coverageProblems(questions: Array<BenchQuestion>): Array<string> {
  return questions.flatMap((q) => [
    ...(q.steps.length === 0 ? [`${q.id}: no steps`] : []),
    ...q.steps.flatMap((step, index) => stepProblems(q, step, `${q.id}[${index}]`)),
  ]);
}

const steps = file.questions.flatMap((q) => q.steps.map((step, index) => ({ q, step, index })));

describe('questions.json', () => {
  it('is written against the current generator', () => {
    expect(file.generatorVersion).toBe(GENERATOR_VERSION);
    expect(file.version).toBe(1);
  });

  it('has unique ids and the planned shape', () => {
    const ids = file.questions.map((q) => q.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(file.questions.length).toBeGreaterThanOrEqual(120);
    const counts = new Map<string, number>();
    for (const q of file.questions) counts.set(q.type, (counts.get(q.type) ?? 0) + 1);
    for (const type of QUESTION_TYPES) expect(counts.get(type) ?? 0, type).toBeGreaterThan(0);
    expect(counts.get('lookup')).toBeGreaterThanOrEqual(30);
    expect(counts.get('multi_turn')).toBeGreaterThanOrEqual(10);
    expect(counts.get('abstain')).toBeGreaterThanOrEqual(12);
    expect(counts.get('restricted')).toBeGreaterThanOrEqual(5);
  });

  it('resolves every gold and forbid reference to a corpus note or document', () => {
    const unresolved: Array<string> = [];
    for (const { q, step } of steps) {
      for (const ref of [...step.gold.map((g) => g.ref), ...(step.forbidSources ?? [])]) {
        const key = keyOf(ref);
        if (!(noteKeys.has(key) || docKeys.has(key))) unresolved.push(`${q.id}:${key}`);
      }
    }
    expect(unresolved).toEqual([]);
  });

  it('has valid enums, grades and a question text on every step', () => {
    for (const { q, step } of steps) {
      expect(['admin', 'employee']).toContain(q.role);
      expect(['gated', 'report_only']).toContain(q.gating);
      expect(['answer', 'abstain', 'catalog', 'decline']).toContain(step.expect);
      expect(step.question.trim().length, q.id).toBeGreaterThan(0);
      for (const g of step.gold) expect([1, 2, 3]).toContain(g.grade);
    }
  });

  it('points every requiredFact factId at a real fact whose note is gold (grade 3) for the step', () => {
    const problems: Array<string> = [];
    const factIds = steps.flatMap(({ q, step, index }) =>
      step.requiredFacts.flatMap((fact) =>
        fact.factId === undefined ? [] : [{ where: `${q.id}[${index}]`, factId: fact.factId, step }]
      )
    );
    for (const { where, factId, step } of factIds) {
      const planted = factsById.get(factId);
      const gold = planted ? step.gold.find((g) => keyOf(g.ref) === planted.noteKey) : undefined;
      if (!planted) problems.push(`${where}: unknown ${factId}`);
      else if (gold?.grade !== 3) problems.push(`${where}: ${factId} not grade 3`);
    }
    expect(problems).toEqual([]);
  });

  it('gives every answer step with gold at least one grade-3 source', () => {
    for (const { q, step, index } of steps) {
      if (step.expect !== 'answer' || step.gold.length === 0) continue;
      expect(
        step.gold.some((g) => g.grade === 3),
        `${q.id}[${index}]`
      ).toBe(true);
    }
  });

  it('has gold, required facts and both compare sides on every scored step', () => {
    expect(coverageProblems(file.questions)).toEqual([]);
    // Guard the guard: the file really contains the step kinds the rule is about.
    const types = new Set(file.questions.map((q) => q.type));
    for (const t of [...SCORED_TYPES, 'multi_turn']) expect(types.has(t as never), t).toBe(true);
  });

  describe('coverage validator catches deleted labels (mutation)', () => {
    const copy = (): Array<BenchQuestion> => structuredClone(file.questions);
    const first = (qs: Array<BenchQuestion>, type: string) => {
      const q = qs.find((x) => x.type === type);
      if (!q) throw new Error(`no ${type} question`);
      return q;
    };

    it('passes on an untouched copy', () => {
      expect(coverageProblems(copy())).toEqual([]);
    });

    it.each([...SCORED_TYPES, 'multi_turn'])(
      'fails when gold and required facts are stripped from a %s step',
      (type) => {
        const qs = copy();
        const step = first(qs, type).steps.find((s) => s.expect === 'answer');
        if (!step) throw new Error('no answer step');
        step.gold = [];
        step.requiredFacts = [];
        const problems = coverageProblems(qs);
        expect(problems.some((p) => /no gold/.test(p))).toBe(true);
        expect(problems.some((p) => /no required facts/.test(p))).toBe(true);
      }
    );

    it('fails when only the required facts are stripped', () => {
      const qs = copy();
      first(qs, 'lookup').steps[0].requiredFacts = [];
      expect(coverageProblems(qs).join()).toMatch(/no required facts/);
    });

    it('fails when only the grade-3 gold is downgraded', () => {
      const qs = copy();
      for (const g of first(qs, 'lookup').steps[0].gold) g.grade = 2;
      expect(coverageProblems(qs).join()).toMatch(/no grade-3 gold/);
    });

    it('fails when a compare step loses one side', () => {
      for (const drop of [0, 1] as const) {
        const qs = copy();
        const step = first(qs, 'compare').steps[0];
        step.gold = step.gold.filter((g) => g.side !== drop);
        expect(coverageProblems(qs).join(), `side ${drop}`).toMatch(/lacks a side/);
      }
    });

    it('fails when a restricted step loses its forbidden sources', () => {
      const qs = copy();
      first(qs, 'restricted').steps[0].forbidSources = undefined;
      expect(coverageProblems(qs).join()).toMatch(/no forbidden source/);
    });

    it('fails when a question has no steps', () => {
      const qs = copy();
      first(qs, 'lookup').steps = [];
      expect(coverageProblems(qs).join()).toMatch(/no steps/);
    });
  });

  it('labels compare questions with both sides', () => {
    const compares = file.questions.filter((q) => q.type === 'compare');
    expect(compares.length).toBeGreaterThan(0);
    for (const q of compares) {
      const sides = new Set(q.steps.flatMap((s) => s.gold.map((g) => g.side)));
      expect(sides.has(0), q.id).toBe(true);
      expect(sides.has(1), q.id).toBe(true);
    }
  });

  it('keeps restricted questions to the employee role with forbidden sources', () => {
    const restricted = file.questions.filter((q) => q.type === 'restricted');
    for (const q of restricted) {
      expect(q.role, q.id).toBe('employee');
      for (const step of q.steps) expect(step.forbidSources?.length ?? 0, q.id).toBeGreaterThan(0);
    }
    const forbidden = restricted.flatMap((q) =>
      q.steps.flatMap((s) => (s.forbidSources ?? []).map(keyOf))
    );
    expect(forbidden).toContain('doc:leadership-remuneration');
  });

  it('never lists an admin-only note as gold for an employee', () => {
    // Forbidden and gold must be disjoint on every step.
    for (const { q, step } of steps) {
      const forbidden = new Set((step.forbidSources ?? []).map(keyOf));
      for (const g of step.gold) expect(forbidden.has(keyOf(g.ref)), q.id).toBe(false);
    }
  });

  it('has multi-turn conversations with several steps', () => {
    const multi: Array<BenchQuestion> = file.questions.filter((q) => q.type === 'multi_turn');
    expect(multi.every((q) => q.steps.length > 1)).toBe(true);
    expect(
      multi.some((q) => q.steps.some((s) => s.expect === 'decline')),
      'an honest-attendance decline step'
    ).toBe(true);
  });

  it('keeps date questions report-only and abstain steps free of required facts', () => {
    for (const q of file.questions) {
      if (q.type === 'date_relative') expect(q.gating, q.id).toBe('report_only');
    }
    for (const { q, step } of steps) {
      if (step.expect === 'abstain' || step.expect === 'decline') {
        expect(step.requiredFacts, q.id).toEqual([]);
      }
    }
  });

  it('has catalog steps for catalog questions', () => {
    for (const q of file.questions.filter((x) => x.type === 'catalog')) {
      expect(q.steps.every((s) => s.expect === 'catalog')).toBe(true);
    }
  });
});
