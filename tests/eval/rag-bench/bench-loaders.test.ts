// The bench entry's pure loaders and decisions (bench-loaders.ts), imported directly: calibration
// trust, calibration raw files, questions, corpus lock, calibration cases, artifact writers and the
// shared fixed-message readers. Paths and the judge identity are parameters, so everything runs
// against a temp directory with no database and no model.
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type CalibrationTrust,
  type JudgeIdentity,
  benchPaths,
  calibrationCount,
  calibrationInputHash,
  calibrationTextPolicy,
  chunkVectorsYielding,
  latestCalibration,
  loadCalibration,
  loadCalibrationRaw,
  loadCalibrationRawCases,
  loadQuestions,
  lockHash,
  pool,
  replayCalibration,
  stamp,
  writeJson,
  writeText,
} from './bench-loaders';
import { TEXT_FREE, readJsonChecked, readJsonInput } from './checkpoint';
import { CALIBRATION_SCORING_VERSION, type CalibrationCase, type JudgeVerdict } from './judge';

const GARBAGE_MARKER = 'garbage_content_marker_plain_words';
const FP = 'c'.repeat(16);
const BENCH_SOURCE = readFileSync(path.join(__dirname, 'bench.eval.ts'), 'utf8');

interface Loaders {
  latestCalibration: () => CalibrationTrust;
  loadCalibrationRaw: (ts: string) => Map<string, unknown>;
  loadQuestions: () => unknown;
  lockHash: () => string;
  loadCalibration: () => Array<unknown>;
}

/** The module's functions bound to a temp root and a judge identity (direct imports). */
function compile(root: string, over: { runs?: number; fingerprint?: string } = {}): Loaders {
  const paths = benchPaths(root);
  const judge: JudgeIdentity = { fingerprint: over.fingerprint ?? FP, runs: over.runs ?? 1 };
  return {
    latestCalibration: () => latestCalibration(paths, judge),
    loadCalibrationRaw: (ts) => loadCalibrationRaw(paths, ts, judge),
    loadQuestions: () => loadQuestions(root),
    lockHash: () => lockHash(root),
    loadCalibration: () => loadCalibration(root),
  };
}

let root = '';
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});
const fresh = () => {
  root = mkdtempSync(path.join(tmpdir(), 'ragbench-loaders-'));
  return root;
};
const outDirOf = (r: string) => path.join(r, 'scratch/eval/rag-bench');
/** `rawSha256: AUTO` in a record is replaced by the digest of its raw file (when it exists). */
const AUTO = 'auto';
const digestOf = (r: string, rawTs: unknown): string => {
  const file = path.join(outDirOf(r), `calibration-raw-${String(rawTs)}.json`);
  return existsSync(file)
    ? createHash('sha256').update(readFileSync(file)).digest('hex')
    : 'f'.repeat(64);
};
const putRecord = (r: string, ts: string, record: unknown, prefix = 'calibration') => {
  const dir = outDirOf(r);
  mkdirSync(dir, { recursive: true });
  const value =
    typeof record === 'object' &&
    record !== null &&
    (record as { rawSha256?: unknown }).rawSha256 === AUTO
      ? { ...record, rawSha256: digestOf(r, (record as { rawTs?: unknown }).rawTs) }
      : record;
  writeFileSync(path.join(dir, `${prefix}-${ts}.json`), JSON.stringify(value));
};
const RAW_TS = '2026-12-14T07-00-00-000Z';
const record = (over: Record<string, unknown> = {}) => ({
  judgeFingerprint: FP,
  judgeRuns: 1,
  scoringVersion: CALIBRATION_SCORING_VERSION,
  rawTs: RAW_TS,
  rawSha256: AUTO,
  // Never believed: trust is recomputed from the raw verdicts.
  verdict: { trusted: true },
  ...over,
});

/** A raw verdict that returns the labels (a perfect judge), quoting the cited source. */
function perfectRaw(testCase: CalibrationCase): JudgeVerdict {
  return {
    claims: testCase.expected.claims.map((claim) => {
      const needsQuote = ['supported', 'partial', 'contradicted'].includes(claim.verdict);
      const source =
        testCase.sources.find((s) => claim.markers.includes(s.n)) ?? testCase.sources[0];
      return {
        text: claim.text,
        kind: (claim as { kind?: 'content' | 'absence' }).kind ?? 'content',
        markers: claim.markers,
        verdict: claim.verdict,
        evidenceSource: needsQuote && source ? source.n : null,
        evidenceQuote: needsQuote && source ? source.text.slice(0, 40) : '',
      };
    }),
    requiredFacts: testCase.expected.requiredFacts,
    addressesQuestion: true,
    outcome: testCase.expected.outcome,
  };
}

/** A judge that is wrong everywhere: no claims, no facts, the wrong outcome. */
function brokenRaw(testCase: CalibrationCase): JudgeVerdict {
  return {
    claims: [],
    requiredFacts: [],
    addressesQuestion: false,
    outcome: testCase.expected.outcome === 'answered' ? 'abstained' : 'answered',
  };
}

const COMMITTED_CASES = (
  JSON.parse(readFileSync(path.resolve(__dirname, 'calibration.json'), 'utf8')) as {
    cases: Array<CalibrationCase>;
  }
).cases;

/** Puts calibration.json under the temp root and a raw file for it (judge identity `fp`/`runs`). */
function seedCalibration(
  r: string,
  opts: {
    fp?: string;
    runs?: 1 | 2;
    rawTs?: string;
    raw?: (testCase: CalibrationCase) => JudgeVerdict;
    inputHash?: (testCase: CalibrationCase) => string | undefined;
  } = {}
) {
  const dir = path.join(r, 'tests/eval/rag-bench');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'calibration.json'), JSON.stringify({ cases: COMMITTED_CASES }));
  const runs = opts.runs ?? 1;
  const make = opts.raw ?? perfectRaw;
  putRecord(
    r,
    opts.rawTs ?? RAW_TS,
    {
      judgeFingerprint: opts.fp ?? FP,
      judgeRuns: runs,
      cases: COMMITTED_CASES.map((testCase) => {
        const hash = opts.inputHash ? opts.inputHash(testCase) : calibrationInputHash(testCase);
        return {
          id: testCase.id,
          ...(hash === undefined ? {} : { inputHash: hash }),
          runs: Array.from({ length: runs }, () => ({ raw: make(testCase) })),
        };
      }),
    },
    'calibration-raw'
  );
}
const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('should have refused');
};

describe('CALIBRATION_SCORING_VERSION', () => {
  it('is 3 (the scoring rules of review round 2)', () => {
    expect(CALIBRATION_SCORING_VERSION).toBe(3);
  });

  it('every calibration record the bench writes carries it and its raw file (static)', () => {
    expect(BENCH_SOURCE).toMatch(/scoringVersion: CALIBRATION_SCORING_VERSION/);
    expect(BENCH_SOURCE).toMatch(/rawTs: resumeTs \|\| ts/);
  });
});

describe('latestCalibration: trust is recomputed from the raw verdicts', () => {
  const OUTDATED = { trusted: false, reason: 'calibration_outdated' };
  const NO_RAW = { trusted: false, reason: 'calibration_no_raw' };
  const FAILED = { trusted: false, reason: 'calibration_failed' };

  it('no output directory, or no record at all, is untrusted: calibration_outdated', () => {
    expect(compile(fresh()).latestCalibration()).toMatchObject(OUTDATED);
    mkdirSync(outDirOf(root), { recursive: true });
    expect(compile(root).latestCalibration()).toMatchObject(OUTDATED);
  });

  it('a record from older rules (version 1, 2, or none) is untrusted: calibration_outdated', () => {
    for (const scoringVersion of [1, 2, 0, undefined, '3', null]) {
      root = '';
      const r = fresh();
      seedCalibration(r);
      putRecord(r, '2026-12-14T08-00-00-000Z', record({ scoringVersion }));
      expect(compile(r).latestCalibration(), String(scoringVersion)).toMatchObject(OUTDATED);
      rmSync(r, { recursive: true, force: true });
    }
  });

  it('an old record that was trusted does not carry trust', () => {
    const r = fresh();
    seedCalibration(r);
    putRecord(
      r,
      '2026-12-13T08-00-00-000Z',
      record({ scoringVersion: 2, verdict: { trusted: true } })
    );
    expect(compile(r).latestCalibration().trusted).toBe(false);
  });

  it('a current record whose raw verdicts score above every bar is trusted, with no reason', () => {
    const r = fresh();
    seedCalibration(r);
    putRecord(r, '2026-12-14T08-00-00-000Z', record());
    expect(compile(r).latestCalibration()).toMatchObject({ trusted: true, reason: null });
  });

  it('a stored trusted:true is ignored: raw verdicts that fail a bar are calibration_failed', () => {
    const r = fresh();
    seedCalibration(r, { raw: brokenRaw });
    putRecord(r, '2026-12-14T08-00-00-000Z', record({ verdict: { trusted: true } }));
    expect(compile(r).latestCalibration()).toMatchObject(FAILED);
  });

  it('a stored trusted:false is ignored too: passing raw verdicts are trusted', () => {
    const r = fresh();
    seedCalibration(r);
    putRecord(r, '2026-12-14T08-00-00-000Z', record({ verdict: { trusted: false } }));
    expect(compile(r).latestCalibration()).toMatchObject({ trusted: true, reason: null });
    putRecord(r, '2026-12-14T09-00-00-000Z', record({ verdict: {} }));
    expect(compile(r).latestCalibration().trusted).toBe(true);
  });

  it('a missing raw file is calibration_no_raw', () => {
    const r = fresh();
    seedCalibration(r);
    putRecord(r, '2026-12-14T08-00-00-000Z', record({ rawTs: '2026-12-14T06-00-00-000Z' }));
    expect(compile(r).latestCalibration()).toMatchObject(NO_RAW);
  });

  it('a record without a rawTs (or with a malformed one) is calibration_no_raw', () => {
    const r = fresh();
    seedCalibration(r);
    for (const rawTs of [undefined, 5, '../../x', '']) {
      putRecord(r, '2026-12-14T08-00-00-000Z', record({ rawTs }));
      expect(compile(r).latestCalibration(), String(rawTs)).toMatchObject(NO_RAW);
    }
  });

  it('a raw file for another input, or with the wrong coverage, is calibration_no_raw', () => {
    const r = fresh();
    seedCalibration(r, { inputHash: () => 'a'.repeat(16) });
    putRecord(r, '2026-12-14T08-00-00-000Z', record());
    expect(compile(r).latestCalibration()).toMatchObject(NO_RAW);
    // Missing calibration.json: nothing to score against.
    rmSync(path.join(r, 'tests/eval/rag-bench/calibration.json'));
    seedCalibration(r);
    rmSync(path.join(r, 'tests/eval/rag-bench/calibration.json'));
    expect(compile(r).latestCalibration()).toMatchObject(NO_RAW);
  });

  it('a different judge fingerprint or run count is outdated, even when passing and current', () => {
    const r = fresh();
    seedCalibration(r, { fp: 'd'.repeat(16) });
    putRecord(r, '2026-12-14T08-00-00-000Z', record({ judgeFingerprint: 'd'.repeat(16) }));
    expect(compile(r).latestCalibration()).toMatchObject(OUTDATED);
    expect(compile(r, { fingerprint: 'd'.repeat(16) }).latestCalibration().trusted).toBe(true);
    // Same record, judged with two runs: a different judge.
    expect(compile(r, { fingerprint: 'd'.repeat(16), runs: 2 }).latestCalibration()).toMatchObject(
      OUTDATED
    );
  });

  it('a two-run record is trusted from two raw runs per case', () => {
    const r = fresh();
    seedCalibration(r, { runs: 2 });
    putRecord(r, '2026-12-14T09-00-00-000Z', record({ judgeRuns: 2 }));
    expect(compile(r, { runs: 1 }).latestCalibration()).toMatchObject(OUTDATED);
    expect(compile(r, { runs: 2 }).latestCalibration()).toMatchObject({
      trusted: true,
      reason: null,
    });
  });

  it('skips a newer non-matching record and uses the newest MATCHING one', () => {
    const r = fresh();
    seedCalibration(r);
    putRecord(r, '2026-12-14T08-00-00-000Z', record());
    putRecord(r, '2026-12-14T09-00-00-000Z', record({ scoringVersion: 1 }));
    expect(compile(r).latestCalibration()).toMatchObject({ trusted: true, reason: null });
    // And when the newest matching one fails (its own raw file is broken), that is the answer.
    seedCalibration(r, { rawTs: '2026-12-14T09-30-00-000Z', raw: brokenRaw });
    putRecord(r, '2026-12-14T10-00-00-000Z', record({ rawTs: '2026-12-14T09-30-00-000Z' }));
    expect(compile(r).latestCalibration().reason).toBe('calibration_failed');
  });

  it('never reads a calibration-raw file as a record', () => {
    const r = fresh();
    seedCalibration(r, { raw: brokenRaw });
    putRecord(r, '2026-12-14T08-00-00-000Z', record());
    // A newer raw file that would "pass" if it were read as a record.
    putRecord(r, '2026-12-14T09-00-00-000Z', record(), 'calibration-raw');
    expect(compile(r).latestCalibration()).toMatchObject(FAILED);
  });

  it('a garbage record is a fixed refusal with no file content and no path', () => {
    const r = fresh();
    const dir = outDirOf(r);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'calibration-2026-12-14T08-00-00-000Z.json'),
      `{${GARBAGE_MARKER}`
    );
    const message = refusal(() => compile(r).latestCalibration());
    expect(message).toBe('input refused: calibration record is not valid JSON');
    expect(message).not.toContain(GARBAGE_MARKER);
    expect(message).not.toContain(r);
  });
});

describe('the other bench loaders refuse with fixed text', () => {
  const put = (file: string, text: string) => {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  };

  it('loadQuestions, lockHash and loadCalibration read their files', () => {
    fresh();
    put('tests/eval/rag-bench/questions.json', JSON.stringify({ questions: [] }));
    put(
      'tests/eval/rag-bench/corpus.lock.json',
      JSON.stringify({ sha256: 'a'.repeat(64), extra: 1 })
    );
    put('tests/eval/rag-bench/calibration.json', JSON.stringify({ cases: [{ id: 'c1' }] }));
    const loaders = compile(root);
    expect(loaders.loadQuestions()).toEqual({ questions: [] });
    expect(loaders.lockHash()).toBe('a'.repeat(64));
    expect(loaders.loadCalibration()).toEqual([{ id: 'c1' }]);
  });

  it('a missing file is "is missing, unreadable or too large", without the path', () => {
    fresh();
    const loaders = compile(root);
    for (const [fn, what] of [
      [() => loaders.loadQuestions(), 'questions.json'],
      [() => loaders.lockHash(), 'corpus.lock.json'],
      [() => loaders.loadCalibration(), 'calibration.json'],
    ] as const) {
      const message = refusal(fn);
      expect(message).toBe(`input refused: ${what} is missing, unreadable or too large`);
      expect(message).not.toContain(root);
    }
  });

  it('a garbage file is "is not valid JSON" and never echoes its content', () => {
    fresh();
    for (const file of ['questions.json', 'corpus.lock.json', 'calibration.json']) {
      writeFileSync(path.join(root, 'x'), '');
      mkdirSync(path.join(root, 'tests/eval/rag-bench'), { recursive: true });
      writeFileSync(path.join(root, 'tests/eval/rag-bench', file), `{${GARBAGE_MARKER}`);
    }
    const loaders = compile(root);
    for (const [fn, what] of [
      [() => loaders.loadQuestions(), 'questions.json'],
      [() => loaders.lockHash(), 'corpus.lock.json'],
      [() => loaders.loadCalibration(), 'calibration.json'],
    ] as const) {
      const message = refusal(fn);
      expect(message).toBe(`input refused: ${what} is not valid JSON`);
      expect(message).not.toContain(GARBAGE_MARKER);
      expect(message).not.toContain(root);
    }
  });

  it('lockHash requires a 64-hex sha256 (schema), with a fixed message', () => {
    fresh();
    for (const sha256 of ['short', 'A'.repeat(64), 5, undefined]) {
      put('tests/eval/rag-bench/corpus.lock.json', JSON.stringify({ sha256 }));
      const message = refusal(() => compile(root).lockHash());
      expect(message).toBe('input refused: corpus.lock.json fails its schema');
    }
    put('tests/eval/rag-bench/corpus.lock.json', JSON.stringify({ notes: [GARBAGE_MARKER] }));
    expect(refusal(() => compile(root).lockHash())).not.toContain(GARBAGE_MARKER);
  });

  it('the committed questions.json, corpus.lock.json and calibration.json load through the same readers', () => {
    const repo = path.resolve(__dirname, '../../..');
    expect(
      readJsonInput(path.join(repo, 'tests/eval/rag-bench/questions.json'), 'questions.json')
    ).toBeTruthy();
    expect(
      readJsonInput(path.join(repo, 'tests/eval/rag-bench/calibration.json'), 'calibration.json')
    ).toBeTruthy();
    const lock = readJsonChecked(
      path.join(repo, 'tests/eval/rag-bench/corpus.lock.json'),
      'corpus.lock.json',
      z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }).passthrough()
    );
    expect(lock.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('loadCalibrationRaw', () => {
  const rawFile = (ts: string, value: unknown) => putRecord(root, ts, value, 'calibration-raw');
  const TS = '2026-12-14T11-00-00-000Z';
  const rawVerdict = {
    claims: [],
    requiredFacts: [],
    addressesQuestion: true,
    outcome: 'answered',
  };
  const good = (over: Record<string, unknown> = {}) => ({
    judgeFingerprint: FP,
    judgeRuns: 1,
    cases: [{ id: 'case-1', runs: [{ raw: rawVerdict }] }],
    ...over,
  });

  it('loads a raw file made by this judge and run count', () => {
    fresh();
    rawFile(TS, good());
    const map = compile(root).loadCalibrationRaw(TS);
    expect([...map.keys()]).toEqual(['case-1']);
  });

  it('refuses a malformed timestamp before touching the disk', () => {
    fresh();
    for (const ts of ['../../x', 'short', '', 'a/b', `${TS}/..`]) {
      expect(() => compile(root).loadCalibrationRaw(ts), ts).toThrow(
        /invalid calibration timestamp/
      );
    }
  });

  it('refuses a raw file made by another judge or run count, with the fixed message', () => {
    fresh();
    rawFile(TS, good({ judgeFingerprint: 'd'.repeat(16) }));
    expect(refusal(() => compile(root).loadCalibrationRaw(TS))).toBe(
      'calibration raw file was made by another judge or run count'
    );
    rawFile(TS, good({ judgeRuns: 2 }));
    expect(refusal(() => compile(root).loadCalibrationRaw(TS))).toMatch(
      /another judge or run count/
    );
  });

  it('refuses a missing file, garbage, and a schema failure with fixed text', () => {
    fresh();
    expect(refusal(() => compile(root).loadCalibrationRaw(TS))).toBe(
      'input refused: calibration raw file is missing, unreadable or too large'
    );
    const dir = outDirOf(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `calibration-raw-${TS}.json`), `{${GARBAGE_MARKER}`);
    const garbage = refusal(() => compile(root).loadCalibrationRaw(TS));
    expect(garbage).toBe('input refused: calibration raw file is not valid JSON');
    expect(garbage).not.toContain(GARBAGE_MARKER);
    for (const bad of [
      good({ extra: GARBAGE_MARKER }),
      good({ cases: [{ id: '', runs: [{ raw: rawVerdict }] }] }),
      good({ cases: [{ id: 'c', runs: [] }] }),
      good({
        cases: [{ id: 'c', runs: [{ raw: rawVerdict }, { raw: rawVerdict }, { raw: rawVerdict }] }],
      }),
      good({ cases: [{ id: 'c', runs: [{ error: 'x'.repeat(101) }] }] }),
      good({ judgeFingerprint: 'nothex' }),
    ]) {
      rawFile(TS, bad);
      const message = refusal(() => compile(root).loadCalibrationRaw(TS));
      expect(message).toBe('input refused: calibration raw file fails its schema');
      expect(message).not.toContain(GARBAGE_MARKER);
    }
  });

  it('is confined to scratch: a raw file reached through a link out of it is refused', (ctx) => {
    fresh();
    const outside = mkdtempSync(path.join(tmpdir(), 'ragbench-loaders-out-'));
    try {
      writeFileSync(path.join(outside, `calibration-raw-${TS}.json`), JSON.stringify(good()));
      mkdirSync(path.join(root, 'scratch/eval'), { recursive: true });
      try {
        symlinkSync(outside, path.join(root, 'scratch/eval/rag-bench'), 'junction');
      } catch {
        ctx.skip();
        return;
      }
      expect(refusal(() => compile(root).loadCalibrationRaw(TS))).toMatch(/path refused/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('an errored run is allowed in a raw file', () => {
    fresh();
    rawFile(TS, good({ cases: [{ id: 'c', runs: [{ error: 'judge_error:aborted' }] }] }));
    expect(compile(root).loadCalibrationRaw(TS).size).toBe(1);
  });
});

describe('readJsonInput and readJsonChecked (fixed messages)', () => {
  const schema = z.object({ a: z.number() }).strict();

  it('returns parsed JSON, or a checked value', () => {
    fresh();
    const file = path.join(root, 'x.json');
    writeFileSync(file, JSON.stringify({ a: 1 }));
    expect(readJsonInput(file, 'thing')).toEqual({ a: 1 });
    expect(readJsonChecked(file, 'thing', schema)).toEqual({ a: 1 });
  });

  it('a missing file, too large a file and a directory are "missing, unreadable or too large"', () => {
    fresh();
    const file = path.join(root, 'big.json');
    writeFileSync(file, JSON.stringify({ a: 'x'.repeat(100) }));
    expect(refusal(() => readJsonInput(path.join(root, 'nope.json'), 'thing'))).toBe(
      'input refused: thing is missing, unreadable or too large'
    );
    expect(refusal(() => readJsonInput(file, 'thing', 10))).toBe(
      'input refused: thing is missing, unreadable or too large'
    );
    expect(refusal(() => readJsonInput(root, 'thing'))).toMatch(/missing, unreadable or too large/);
  });

  it('garbage is "is not valid JSON" and the schema failure is "fails its schema", neither with content', () => {
    fresh();
    const file = path.join(root, 'x.json');
    writeFileSync(file, `{${GARBAGE_MARKER}`);
    const garbage = refusal(() => readJsonInput(file, 'thing'));
    expect(garbage).toBe('input refused: thing is not valid JSON');
    expect(garbage).not.toContain(GARBAGE_MARKER);
    expect(garbage).not.toContain(root);
    writeFileSync(file, JSON.stringify({ a: GARBAGE_MARKER }));
    const schemaFail = refusal(() => readJsonChecked(file, 'thing', schema));
    expect(schemaFail).toBe('input refused: thing fails its schema');
    expect(schemaFail).not.toContain(GARBAGE_MARKER);
    expect(existsSync(file)).toBe(true);
  });
});

describe('benchPaths', () => {
  it('derives scratch and the output directory from the root', () => {
    const paths = benchPaths(path.resolve('some-root'));
    expect(paths.root).toBe(path.resolve('some-root'));
    expect(paths.scratch).toBe(path.resolve('some-root', 'scratch'));
    expect(paths.outDir).toBe(path.resolve('some-root', 'scratch', 'eval/rag-bench'));
  });
});

describe('calibrationCount', () => {
  const put = (text: string) => {
    mkdirSync(path.join(root, 'tests/eval/rag-bench'), { recursive: true });
    writeFileSync(path.join(root, 'tests/eval/rag-bench/calibration.json'), text);
  };

  it('counts the cases in the file', () => {
    fresh();
    put(JSON.stringify({ cases: [{}, {}, {}] }));
    expect(calibrationCount(root)).toBe(3);
  });

  it('falls back to 30 for a missing file, garbage, or no cases key', () => {
    fresh();
    expect(calibrationCount(root)).toBe(30);
    put(`{${GARBAGE_MARKER}`);
    expect(calibrationCount(root)).toBe(30);
    put(JSON.stringify({}));
    expect(calibrationCount(root)).toBe(30);
  });

  it('counts the committed calibration set', () => {
    expect(calibrationCount(path.resolve(__dirname, '../../..'))).toBeGreaterThan(30);
  });
});

describe('writeJson and writeText', () => {
  const POLICY = calibrationTextPolicy({
    launched: true,
    ci: false,
    corpusSource: 'fictional',
  });

  it('writeJson writes a confined, pretty file and returns a root-relative path', () => {
    fresh();
    // The artifact path is resolved through links, so the root must be its real path too.
    const paths = benchPaths(realpathSync.native(root));
    const written = writeJson(paths, 'report-1.json', { a: 1 });
    expect(written).toBe(path.join('scratch', 'eval', 'rag-bench', 'report-1.json'));
    expect(readFileSync(path.join(paths.root, written), 'utf8')).toBe('{\n  "a": 1\n}\n');
  });

  it('writeJson refuses a name that is not a plain file name', () => {
    fresh();
    const paths = benchPaths(root);
    for (const name of ['../escape.json', 'a/b.json', 'a\\b.json', '', 'x'.repeat(121), 'a b']) {
      expect(() => writeJson(paths, name, {}), name).toThrow(/invalid artifact name/);
    }
    expect(existsSync(path.join(root, 'escape.json'))).toBe(false);
  });

  it('writeText needs a policy that allows text', () => {
    fresh();
    const paths = benchPaths(realpathSync.native(root));
    const file = writeText(paths, POLICY, 'debug-1.json', { text: 'fictional' });
    expect(JSON.parse(readFileSync(path.join(paths.root, file), 'utf8'))).toEqual({
      text: 'fictional',
    });
    expect(() => writeText(paths, TEXT_FREE, 'debug-2.json', {})).toThrow();
    expect(() =>
      writeText(paths, { allowed: true } as unknown as typeof POLICY, 'debug-3.json', {})
    ).toThrow();
    expect(existsSync(path.join(paths.outDir, 'debug-2.json'))).toBe(false);
    expect(existsSync(path.join(paths.outDir, 'debug-3.json'))).toBe(false);
  });
});

describe('calibrationTextPolicy', () => {
  it('allows text for a launched, non-CI, fictional run with no database involved', () => {
    expect(
      calibrationTextPolicy({ launched: true, ci: false, corpusSource: 'fictional' }).allowed
    ).toBe(true);
  });

  it('refuses in CI, for a real corpus and when not launched', () => {
    expect(() =>
      calibrationTextPolicy({ launched: true, ci: true, corpusSource: 'fictional' })
    ).toThrow();
    expect(() =>
      calibrationTextPolicy({ launched: true, ci: false, corpusSource: 'real' })
    ).toThrow();
    expect(() =>
      calibrationTextPolicy({ launched: false, ci: false, corpusSource: 'fictional' })
    ).toThrow();
  });
});

describe('stamp', () => {
  it('is a filesystem-safe ISO timestamp', () => {
    expect(stamp(new Date('2026-12-14T02:00:27.505Z'))).toBe('2026-12-14T02-00-27-505Z');
    expect(stamp()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
  });
});

describe('pool', () => {
  it('keeps input order and runs at most size lanes at once', async () => {
    let running = 0;
    let peak = 0;
    const out = await pool([30, 10, 20, 5, 1], 2, async (ms) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, ms));
      running -= 1;
      return ms * 2;
    });
    expect(out).toEqual([60, 20, 40, 10, 2]);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('handles no items and a size larger than the items', async () => {
    expect(await pool([], 4, async () => 1)).toEqual([]);
    expect(await pool([1, 2], 10, async (n) => n + 1)).toEqual([2, 3]);
  });

  it('propagates a worker error', async () => {
    await expect(
      pool([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error('boom');
        return n;
      })
    ).rejects.toThrow('boom');
  });
});

describe('chunkVectorsYielding', () => {
  it('matches chunkVectors in order, across batches, and yields to the event loop', async () => {
    const inputs = Array.from({ length: 450 }, (_, i) => ({
      sourceId: `s${i}`,
      input: `text-${i}`,
    })) as unknown as Parameters<typeof chunkVectorsYielding>[0];
    const lookup = (input: string) => [Number(input.split('-')[1]), 1];
    const out = await chunkVectorsYielding(inputs, lookup);
    expect(out).toHaveLength(450);
    expect(out[0]?.sourceId).toBe('s0');
    expect(out[449]?.sourceId).toBe('s449');
    expect(Array.from(out[300]?.embedding ?? [])).toEqual([300, 1]);
  });

  it('skips inputs with no cached vector, like chunkVectors', async () => {
    const inputs = [
      { sourceId: 'a', input: 'present' },
      { sourceId: 'b', input: 'absent' },
    ] as unknown as Parameters<typeof chunkVectorsYielding>[0];
    const out = await chunkVectorsYielding(inputs, (input) =>
      input === 'present' ? [1, 2] : null
    );
    expect(out.map((v) => v.sourceId)).toEqual(['a']);
  });
});

describe('importing bench-loaders makes no network or database call', () => {
  it('a fetch spy installed before a dynamic import is never called, and no env is required', async () => {
    const calls: Array<unknown> = [];
    const original = globalThis.fetch;
    globalThis.fetch = ((...args: Array<unknown>) => {
      calls.push(args);
      throw new Error('network is not allowed');
    }) as unknown as typeof fetch;
    try {
      const { vi } = await import('vitest');
      vi.resetModules();
      const fresh = await import('./bench-loaders');
      expect(typeof fresh.latestCalibration).toBe('function');
      expect(typeof fresh.pool).toBe('function');
      expect(calls).toEqual([]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('the module opens no connection and reads no bench environment at load (static)', () => {
    const source = readFileSync(path.join(__dirname, 'bench-loaders.ts'), 'utf8');
    expect(source).not.toMatch(/createClient|connectLocal|supabase|completeJson|OpenAI/i);
    expect(source).not.toMatch(/process\.env/);
    expect(source).not.toMatch(/from '\.\/local-db'/);
  });

  it('bench.eval.ts uses the module instead of its own copies (static)', () => {
    expect(BENCH_SOURCE).toMatch(/from '\.\/bench-loaders'/);
    for (const name of ['loadQuestions', 'latestCalibration', 'loadCalibrationRaw', 'pool']) {
      expect(BENCH_SOURCE, name).not.toMatch(new RegExp(`\\nfunction ${name}\\(`));
    }
  });
});

describe('calibration integrity (round 2, rule B4)', () => {
  const put = (file: string, value: unknown) => {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, JSON.stringify(value));
  };
  const rawOf = (id: string, runs: number, extra: Record<string, unknown> = {}) => ({
    id,
    runs: Array.from({ length: runs }, () => ({
      raw: perfectRaw(COMMITTED_CASES[0] as CalibrationCase),
    })),
    ...extra,
  });
  const paths = () => benchPaths(root);
  const rawFile = (cases: Array<unknown>, runs: 1 | 2) =>
    putRecord(root, RAW_TS, { judgeFingerprint: FP, judgeRuns: runs, cases }, 'calibration-raw');

  it('loadCalibration refuses duplicate case ids and a file without a cases array', () => {
    fresh();
    put('tests/eval/rag-bench/calibration.json', { cases: [{ id: 'a' }, { id: 'a' }] });
    expect(refusal(() => loadCalibration(root))).toBe(
      'input refused: calibration.json has duplicate case ids'
    );
    put('tests/eval/rag-bench/calibration.json', { cases: 'nope' });
    expect(refusal(() => loadCalibration(root))).toBe(
      'input refused: calibration.json has no cases'
    );
    put('tests/eval/rag-bench/calibration.json', { cases: [{ id: 'a' }, { id: 'b' }] });
    expect(loadCalibration(root)).toHaveLength(2);
    // The committed file itself has unique ids.
    expect(new Set(COMMITTED_CASES.map((c) => c.id)).size).toBe(COMMITTED_CASES.length);
  });

  it('loadCalibrationRawCases refuses a duplicate case id', () => {
    fresh();
    rawFile([rawOf('c1', 1), rawOf('c1', 1)], 1);
    expect(
      refusal(() => loadCalibrationRawCases(paths(), RAW_TS, { fingerprint: FP, runs: 1 }))
    ).toBe('input refused: calibration raw file has duplicate case ids');
  });

  it('loadCalibrationRawCases refuses a case whose run count is not the advertised one', () => {
    fresh();
    rawFile([rawOf('c1', 1)], 2);
    expect(
      refusal(() => loadCalibrationRawCases(paths(), RAW_TS, { fingerprint: FP, runs: 2 }))
    ).toBe('input refused: a calibration raw case has the wrong number of runs');
    rawFile([rawOf('c1', 2)], 1);
    expect(() => loadCalibrationRawCases(paths(), RAW_TS, { fingerprint: FP, runs: 1 })).toThrow(
      /wrong number of runs/
    );
    rawFile([rawOf('c1', 2), rawOf('c2', 2)], 2);
    const loaded = loadCalibrationRawCases(paths(), RAW_TS, { fingerprint: FP, runs: 2 });
    expect([...loaded.keys()]).toEqual(['c1', 'c2']);
    expect(loaded.get('c1')?.inputHash).toBeNull();
  });

  describe('replayCalibration', () => {
    const two = COMMITTED_CASES.slice(0, 2);
    const saved = (ids: Array<string>, hash?: (id: string) => string | null) =>
      new Map(
        ids.map((id) => {
          const testCase = COMMITTED_CASES.find((c) => c.id === id) as CalibrationCase;
          return [
            id,
            {
              inputHash: hash ? hash(id) : calibrationInputHash(testCase),
              runs: [{ raw: perfectRaw(testCase) }],
            },
          ] as const;
        })
      );

    it('scores every case from its saved runs', () => {
      const results = replayCalibration(two, saved(two.map((c) => c.id)));
      expect(results.map((r) => r.id)).toEqual(two.map((c) => c.id));
      expect(results.every((r) => r.error === null)).toBe(true);
    });

    it('refuses a missing case, an extra case, and a different case set of the same size', () => {
      const [first, second] = two as [CalibrationCase, CalibrationCase];
      expect(() => replayCalibration(two, saved([first.id]))).toThrow(/does not cover exactly/);
      expect(() =>
        replayCalibration(two, saved([first.id, second.id, COMMITTED_CASES[2]?.id as string]))
      ).toThrow(/does not cover exactly/);
      expect(() =>
        replayCalibration(two, saved([first.id, COMMITTED_CASES[2]?.id as string]))
      ).toThrow(/does not cover exactly/);
    });

    it('refuses an input hash that is not the case input hash today', () => {
      const ids = two.map((c) => c.id);
      expect(() =>
        replayCalibration(
          two,
          saved(ids, () => 'a'.repeat(16))
        )
      ).toThrow(/judged on another input/);
    });

    it('accepts a legacy raw case with no input hash', () => {
      expect(() =>
        replayCalibration(
          two,
          saved(
            two.map((c) => c.id),
            () => null
          )
        )
      ).not.toThrow();
    });
  });

  describe('calibrationInputHash', () => {
    it('is stable, 16 hex, and changes with the question, answer, sources or facts', () => {
      const base = COMMITTED_CASES[0] as CalibrationCase;
      const hash = calibrationInputHash(base);
      expect(hash).toMatch(/^[0-9a-f]{16}$/);
      expect(calibrationInputHash(structuredClone(base))).toBe(hash);
      expect(calibrationInputHash({ ...base, answer: `${base.answer} x` })).not.toBe(hash);
      expect(calibrationInputHash({ ...base, question: `${base.question} x` })).not.toBe(hash);
      const sources = structuredClone(base.sources);
      if (sources[0]) sources[0].text += ' x';
      expect(calibrationInputHash({ ...base, sources })).not.toBe(hash);
      expect(
        calibrationInputHash({ ...base, requiredFacts: [...base.requiredFacts, { claim: 'new' }] })
      ).not.toBe(hash);
    });

    it('ignores the labels (expected), which the judge never sees', () => {
      const base = COMMITTED_CASES[0] as CalibrationCase;
      expect(
        calibrationInputHash({ ...base, expected: { ...base.expected, outcome: 'abstained' } })
      ).toBe(calibrationInputHash(base));
    });
  });
});
