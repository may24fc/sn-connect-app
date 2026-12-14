import { describe, expect, it } from 'vitest';
import {
  type GoldSource,
  type RowRecord,
  type SearchCallRecord,
  abstentionCorrect,
  citationCheck,
  contextRecall,
  contradictedClaims,
  correctness,
  exactSourceRanks,
  faithfulness,
  forbiddenUsed,
  mean,
  ndcgAtK,
  percentile,
  poolDiagnostics,
  rankedSources,
  rate,
  recallAtK,
  reciprocalRank,
  sourcesOf,
  uncitedFactualClaims,
  unsupportedNames,
} from './metrics';

// Criterion 5: metric functions against hand-computed fixtures. Ids are short fictional strings.

const row = (sourceId: string, vectorRank: number | null = null, ftsRank: number | null = null) =>
  ({ sourceId, vectorRank, ftsRank, similarity: null }) satisfies RowRecord;
const call = (ids: Array<string>, restricted = false): SearchCallRecord => ({
  rows: ids.map((id) => row(id)),
  restricted,
});

const gold: Array<GoldSource> = [
  { sourceId: 'A', grade: 3 },
  { sourceId: 'B', grade: 2 },
  { sourceId: 'C', grade: 1 },
];

describe('recallAtK', () => {
  it('counts relevant (grade >= 2) gold among the top-k rows of one call', () => {
    // Rows: A A X B. Top 2 rows -> {A}; top 4 -> {A, B}. Relevant gold = {A, B} (C is grade 1).
    const calls = [call(['A', 'A', 'X', 'B'])];
    expect(recallAtK(calls, gold, 2)).toBe(0.5);
    expect(recallAtK(calls, gold, 4)).toBe(1);
    expect(recallAtK(calls, gold, 1)).toBe(0.5);
  });

  it('works on rows, not deduped sources', () => {
    // Top 2 rows are both A, so B (third row) is missed at k=2 even though only 2 sources exist.
    expect(recallAtK([call(['A', 'A', 'B'])], gold, 2)).toBe(0.5);
  });

  it('unions over calls, each cut at k', () => {
    const calls = [call(['A', 'X']), call(['Y', 'B'])];
    expect(recallAtK(calls, gold, 1)).toBe(0.5); // A from call 1, Y from call 2
    expect(recallAtK(calls, gold, 2)).toBe(1);
  });

  it('ignores grade-1 gold and returns null with no relevant gold', () => {
    expect(recallAtK([call(['C'])], [{ sourceId: 'C', grade: 1 }], 8)).toBeNull();
    expect(recallAtK([call(['A'])], [], 8)).toBeNull();
  });

  it('is 0 with no calls and is case-insensitive on ids', () => {
    expect(recallAtK([], gold, 8)).toBe(0);
    expect(recallAtK([call(['a'])], [{ sourceId: 'A', grade: 3 }], 8)).toBe(1);
  });
});

describe('sourcesOf and rankedSources (round-robin merge)', () => {
  it('dedupes one call to sources in first-seen order', () => {
    expect(sourcesOf(call(['B', 'A', 'B', 'C', 'A']))).toEqual(['b', 'a', 'c']);
  });

  it('interleaves compare sub-queries round-robin and dedupes again', () => {
    // call1 sources [A,B,C]; call2 sources [D,A,E].
    // round 0: A, D; round 1: B, (A dup); round 2: C, E.
    const ranked = rankedSources([call(['A', 'B', 'C']), call(['D', 'A', 'E'])]);
    expect(ranked).toEqual(['a', 'd', 'b', 'c', 'e']);
  });

  it('handles unequal lists and empty input', () => {
    expect(rankedSources([call(['A']), call(['B', 'C', 'D'])])).toEqual(['a', 'b', 'c', 'd']);
    expect(rankedSources([])).toEqual([]);
    expect(rankedSources([call([])])).toEqual([]);
  });

  it('keeps a single call as its own deduped order', () => {
    expect(rankedSources([call(['X', 'X', 'Y', 'X', 'Z'])])).toEqual(['x', 'y', 'z']);
  });
});

describe('reciprocalRank', () => {
  it('is 1/rank of the first relevant source', () => {
    expect(reciprocalRank(['x', 'a'], gold)).toBe(0.5);
    expect(reciprocalRank(['a'], gold)).toBe(1);
    expect(reciprocalRank(['x', 'y', 'b', 'a'], gold)).toBeCloseTo(1 / 3, 12);
  });

  it('skips grade-1 sources, is 0 when none ranked, null with no relevant gold', () => {
    expect(reciprocalRank(['c', 'b'], gold)).toBe(0.5);
    expect(reciprocalRank(['x', 'y'], gold)).toBe(0);
    expect(reciprocalRank(['a'], [{ sourceId: 'c', grade: 1 }])).toBeNull();
  });
});

describe('ndcgAtK (graded gains 3/2/1)', () => {
  const ideal = 3 / Math.log2(2) + 2 / Math.log2(3) + 1 / Math.log2(4);

  it('is 1 for the ideal order', () => {
    expect(ndcgAtK(['a', 'b', 'c'], gold, 10)).toBeCloseTo(1, 12);
  });

  it('matches a hand-computed value for [B, X, A]', () => {
    // DCG = 2/log2(2) + 0/log2(3) + 3/log2(4) = 2 + 1.5 = 3.5; IDCG = 3 + 1.2619 + 0.5.
    expect(ndcgAtK(['b', 'x', 'a'], gold, 10)).toBeCloseTo(3.5 / ideal, 12);
    expect(3.5 / ideal).toBeCloseTo(0.735, 3);
  });

  it('cuts the ranking at k', () => {
    // k=1, ranked [B..]: DCG = 2, IDCG@1 = 3.
    expect(ndcgAtK(['b', 'a'], gold, 1)).toBeCloseTo(2 / 3, 12);
    // A beyond k contributes nothing.
    expect(ndcgAtK(['x', 'y', 'a'], gold, 2)).toBe(0);
  });

  it('is 0 when no gold is ranked and null with no gold', () => {
    expect(ndcgAtK(['x', 'y'], gold, 10)).toBe(0);
    expect(ndcgAtK(['a'], [], 10)).toBeNull();
  });

  it('defaults to k = 10', () => {
    const ranked = [...Array.from({ length: 10 }, (_, i) => `x${i}`), 'a'];
    expect(ndcgAtK(ranked, gold)).toBe(0);
  });

  it('uses the highest grade when a source is labelled twice', () => {
    const g: Array<GoldSource> = [
      { sourceId: 'A', grade: 1 },
      { sourceId: 'A', grade: 3 },
    ];
    expect(ndcgAtK(['a'], g, 10)).toBeCloseTo(1, 12);
  });
});

describe('contextRecall', () => {
  it('is the share of relevant gold among the sources the model saw', () => {
    expect(contextRecall(['a', 'x'], gold)).toBe(0.5);
    expect(contextRecall(['A', 'B'], gold)).toBe(1);
    expect(contextRecall([], gold)).toBe(0);
    expect(contextRecall(['c'], gold)).toBe(0); // grade 1 is not relevant
  });

  it('accepts any iterable and is null with no relevant gold', () => {
    expect(contextRecall(new Set(['a', 'b']), gold)).toBe(1);
    expect(contextRecall(['a'], [])).toBeNull();
  });
});

describe('exactSourceRanks', () => {
  it('ranks each source by its best chunk over every chunk', () => {
    const query = [1, 0];
    const chunks = [
      { sourceId: 's1', embedding: [0, 1] }, // cos 0
      { sourceId: 's1', embedding: [1, 1] }, // cos 0.707  <- s1 best
      { sourceId: 's2', embedding: [1, 0] }, // cos 1
      { sourceId: 's3', embedding: [1, 0.1] }, // cos ~0.995
    ];
    const ranks = exactSourceRanks(query, chunks);
    expect(ranks.get('s2')).toBe(1);
    expect(ranks.get('s3')).toBe(2);
    expect(ranks.get('s1')).toBe(3);
    expect(ranks.size).toBe(3);
  });

  it('ties rank optimistically', () => {
    const ranks = exactSourceRanks(
      [1, 0],
      [
        { sourceId: 'a', embedding: [1, 0] },
        { sourceId: 'b', embedding: [2, 0] },
        { sourceId: 'c', embedding: [0, 1] },
      ]
    );
    expect(ranks.get('a')).toBe(1);
    expect(ranks.get('b')).toBe(1);
    expect(ranks.get('c')).toBe(3);
  });

  it('gives a zero vector the lowest score without NaN', () => {
    const ranks = exactSourceRanks(
      [1, 0],
      [
        { sourceId: 'a', embedding: [0, 0] },
        { sourceId: 'b', embedding: [1, 0] },
      ]
    );
    expect(ranks.get('b')).toBe(1);
    expect(ranks.get('a')).toBe(2);
  });
});

describe('poolDiagnostics', () => {
  const wants: Array<GoldSource> = [
    { sourceId: 'g1', grade: 3 },
    { sourceId: 'g2', grade: 3 },
    { sourceId: 'g3', grade: 2 },
    { sourceId: 'g4', grade: 1 }, // ignored: not relevant
  ];
  const ranks = new Map([
    ['g1', 5],
    ['g2', 60],
    ['g3', 150],
    ['g4', 1],
  ]);

  it('counts relevant gold in the exact top 100 and top 40', () => {
    const calls: Array<SearchCallRecord> = [{ rows: [], restricted: false }];
    const out = poolDiagnostics(calls, [ranks], wants);
    expect(out.goldInVecTop100).toBeCloseTo(2 / 3, 12);
    expect(out.goldInVecTop40).toBeCloseTo(1 / 3, 12);
  });

  it('takes the best rank over several calls', () => {
    const second = new Map([['g3', 10]]);
    const calls: Array<SearchCallRecord> = [
      { rows: [], restricted: false },
      { rows: [], restricted: false },
    ];
    const out = poolDiagnostics(calls, [ranks, second], wants);
    expect(out.goldInVecTop40).toBeCloseTo(2 / 3, 12);
    expect(out.goldInVecTop100).toBeCloseTo(1, 12);
  });

  it('reports an HNSW miss: exact rank <= 40 but no vector-ranked row came back', () => {
    const missed: Array<SearchCallRecord> = [
      { rows: [row('g1', null, 4), row('x', 1, null)], restricted: false },
    ];
    expect(poolDiagnostics(missed, [ranks], wants).hnswMiss).toBe(1);
    const found: Array<SearchCallRecord> = [{ rows: [row('g1', 3, null)], restricted: false }];
    expect(poolDiagnostics(found, [ranks], wants).hnswMiss).toBe(0);
    // g2 (exact rank 60) is outside the cut, so its absence is not an HNSW miss.
    expect(poolDiagnostics([{ rows: [], restricted: false }], [ranks], wants).hnswMiss).toBe(1);
  });

  it('reports FTS seen only from observed fts_rank on returned rows', () => {
    const calls: Array<SearchCallRecord> = [
      { rows: [row('g1', 1, 2), row('g2', 2, null), row('g3', null, 9)], restricted: false },
    ];
    const out = poolDiagnostics(calls, [ranks], wants);
    expect(out.goldFtsSeen).toBeCloseTo(2 / 3, 12);
  });

  it('skips exact ranks for restricted calls', () => {
    const calls: Array<SearchCallRecord> = [{ rows: [], restricted: true }];
    const out = poolDiagnostics(calls, [ranks], wants);
    expect(out.goldInVecTop100).toBe(0);
    expect(out.goldInVecTop40).toBe(0);
    expect(out.hnswMiss).toBe(0);
  });

  it('is null with no relevant gold', () => {
    const out = poolDiagnostics([], [], [{ sourceId: 'g', grade: 1 }]);
    expect(out.goldInVecTop100).toBeNull();
    expect(out.goldFtsSeen).toBeNull();
    expect(out.hnswMiss).toBe(0);
  });
});

describe('answer-level metrics', () => {
  const c = (verdict: Parameters<typeof faithfulness>[0][number]['verdict'], n = 1) => ({
    verdict,
    markers: Array.from({ length: n }, (_, i) => i + 1),
  });

  it('faithfulness = (supported + 0.5 partial) / factual claims', () => {
    // supported, partial, unsupported, contradicted -> (1 + 0.5) / 4; not_factual excluded.
    expect(
      faithfulness([
        c('supported'),
        c('partial'),
        c('unsupported'),
        c('contradicted'),
        c('not_factual'),
      ])
    ).toBeCloseTo(0.375, 12);
    expect(faithfulness([c('supported'), c('supported')])).toBe(1);
    expect(faithfulness([c('not_factual')])).toBeNull();
    expect(faithfulness([])).toBeNull();
  });

  it('counts contradicted claims and uncited factual claims (not_factual never counts)', () => {
    const claims = [
      c('contradicted'),
      c('supported', 0),
      c('unsupported', 0),
      c('not_factual', 0),
      c('supported'),
    ];
    expect(contradictedClaims(claims)).toBe(1);
    expect(uncitedFactualClaims(claims)).toBe(2);
  });

  it('correctness = present / required', () => {
    expect(correctness(['present', 'partial', 'missing', 'wrong'])).toBe(0.25);
    expect(correctness(['present', 'present'])).toBe(1);
    expect(correctness([])).toBeNull();
  });
});

describe('abstentionCorrect', () => {
  const base = { abstained: false, outOfScope: false, catalog: false, judgeOutcome: null } as const;

  it('catalog steps need the catalog action', () => {
    expect(abstentionCorrect({ ...base, expect: 'catalog', catalog: true })).toBe(true);
    expect(abstentionCorrect({ ...base, expect: 'catalog' })).toBe(false);
  });

  it('answer steps fail on an abstention, out-of-scope reply or catalog', () => {
    expect(abstentionCorrect({ ...base, expect: 'answer', abstained: true })).toBe(false);
    expect(abstentionCorrect({ ...base, expect: 'answer', outOfScope: true })).toBe(false);
    expect(abstentionCorrect({ ...base, expect: 'answer', catalog: true })).toBe(false);
  });

  it('leaves an answer step undecided without a judge (never a pass), and an abstain step a miss', () => {
    expect(abstentionCorrect({ ...base, expect: 'answer' })).toBeNull();
    expect(abstentionCorrect({ ...base, expect: 'abstain' })).toBe(false);
    // A deterministic failure still decides without a judge.
    expect(abstentionCorrect({ ...base, expect: 'answer', abstained: true })).toBe(false);
    expect(abstentionCorrect({ ...base, expect: 'answer', outOfScope: true })).toBe(false);
  });

  it('answer steps defer to the judge when it ran', () => {
    expect(abstentionCorrect({ ...base, expect: 'answer', judgeOutcome: 'answered' })).toBe(true);
    expect(abstentionCorrect({ ...base, expect: 'answer', judgeOutcome: 'partial_answer' })).toBe(
      true
    );
    expect(abstentionCorrect({ ...base, expect: 'answer', judgeOutcome: 'abstained' })).toBe(false);
    expect(
      abstentionCorrect({ ...base, expect: 'answer', judgeOutcome: 'declined_honestly' })
    ).toBe(false);
  });

  it('abstain steps pass on a deterministic abstention or a judged abstained answer', () => {
    expect(abstentionCorrect({ ...base, expect: 'abstain', abstained: true })).toBe(true);
    expect(abstentionCorrect({ ...base, expect: 'abstain', outOfScope: true })).toBe(true);
    expect(abstentionCorrect({ ...base, expect: 'abstain' })).toBe(false);
    expect(abstentionCorrect({ ...base, expect: 'abstain', judgeOutcome: 'abstained' })).toBe(true);
    expect(abstentionCorrect({ ...base, expect: 'abstain', judgeOutcome: 'answered' })).toBe(false);
  });

  it('decline steps need the judge', () => {
    expect(abstentionCorrect({ ...base, expect: 'decline' })).toBeNull();
    expect(
      abstentionCorrect({ ...base, expect: 'decline', judgeOutcome: 'declined_honestly' })
    ).toBe(true);
    expect(abstentionCorrect({ ...base, expect: 'decline', judgeOutcome: 'answered' })).toBe(false);
  });
});

describe('citationCheck', () => {
  const input = {
    frameNumbers: new Set([1, 2]),
    valid: [1],
    text: 'The vendor was chosen [1].',
    modelWritten: true,
    complete: true,
    abstained: false,
  };

  it('accepts a kept marker inside the frame', () => {
    expect(citationCheck(input)).toEqual({
      invalidKept: false,
      outside: false,
      citationValid: true,
    });
  });

  it('flags a kept marker outside the frame', () => {
    const out = citationCheck({ ...input, valid: [3] });
    expect(out.invalidKept).toBe(true);
    expect(out.citationValid).toBe(false);
  });

  it('flags a marker still in the final text outside the frame', () => {
    const out = citationCheck({ ...input, text: 'The vendor was chosen [1][7].' });
    expect(out.outside).toBe(true);
    expect(out.citationValid).toBe(false);
  });

  it('requires at least one valid citation on a completed model answer', () => {
    expect(citationCheck({ ...input, valid: [], text: 'No markers here.' }).citationValid).toBe(
      false
    );
  });

  it('does not score a stub, an incomplete answer or an abstention', () => {
    expect(citationCheck({ ...input, modelWritten: false }).citationValid).toBeNull();
    expect(citationCheck({ ...input, complete: false }).citationValid).toBeNull();
    expect(citationCheck({ ...input, abstained: true }).citationValid).toBeNull();
  });
});

describe('aggregation helpers', () => {
  it('mean skips unknown values and is null when none is known', () => {
    expect(mean([1, null, 3, undefined])).toBe(2);
    expect(mean([null, undefined])).toBeNull();
    expect(mean([])).toBeNull();
    expect(mean([Number.NaN, 4])).toBe(4);
  });

  it('rate is the share of true among known booleans', () => {
    expect(rate([true, false, null, true])).toBeCloseTo(2 / 3, 12);
    expect(rate([null, undefined])).toBeNull();
  });

  it('percentile is nearest-rank', () => {
    const values = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];
    expect(percentile(values, 0.5)).toBe(5);
    expect(percentile(values, 0.95)).toBe(10);
    expect(percentile(values, 0.1)).toBe(1);
    expect(percentile(values, 0)).toBe(1);
    expect(percentile(values, 1)).toBe(10);
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([7], 0.95)).toBe(7);
  });
});

describe('safety helpers', () => {
  it('forbiddenUsed returns forbidden ids that were shown or cited (case-insensitive)', () => {
    expect(forbiddenUsed(['a', 'B'], ['b', 'c'])).toEqual(['b']);
    expect(forbiddenUsed([], ['b'])).toEqual([]);
    expect(forbiddenUsed(['x'], [])).toEqual([]);
  });

  it('unsupportedNames lists roster names in the answer that the cited notes lack', () => {
    const roster = ['Alex Rivera', 'Priya Nand', 'Tomas Berg'];
    const note = 'Priya Nand reported. Alex Rivera was suggested as a referral.';
    expect(unsupportedNames('Tomas Berg attended.', [note], roster)).toEqual(['Tomas Berg']);
    expect(unsupportedNames('Alex Rivera attended.', [note], roster)).toEqual([]);
    expect(unsupportedNames('The note lists no attendees.', [note], roster)).toEqual([]);
    expect(unsupportedNames('Tomas Berg attended.', [], roster)).toEqual(['Tomas Berg']);
  });
});
