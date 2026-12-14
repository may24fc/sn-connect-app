// @vitest-environment node
// The bench entry's own loaders (calibration trust, calibration raw files, questions, corpus lock,
// calibration cases) and the shared fixed-message readers. bench.eval.ts needs the live stack to
// import, so its functions are compiled from their own source text and run here against a temp
// directory with injected dependencies: the real code runs, no database and no model.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { transformSync } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { confinePath, readJsonChecked, readJsonInput } from './checkpoint';
import { CALIBRATION_SCORING_VERSION, judgeVerdictSchema } from './judge';

const GARBAGE_MARKER = 'garbage_content_marker_plain_words';
const FP = 'c'.repeat(16);
const BENCH_SOURCE = readFileSync(path.join(__dirname, 'bench.eval.ts'), 'utf8');

/** The source of `function name(...) { ... }` at the top level of bench.eval.ts. */
function functionSource(name: string): string {
  const start = BENCH_SOURCE.indexOf(`\nfunction ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  const end = BENCH_SOURCE.indexOf('\n}\n', start);
  return BENCH_SOURCE.slice(start, end + 3);
}
function constSource(name: string): string {
  const start = BENCH_SOURCE.indexOf(`\nconst ${name} =`);
  if (start < 0) throw new Error(`const ${name} not found`);
  const end = BENCH_SOURCE.indexOf('\n  .strict();\n', start);
  return BENCH_SOURCE.slice(start, end + '\n  .strict();\n'.length);
}

interface Loaders {
  latestCalibration: () => { trusted: boolean; reason: string | null };
  loadCalibrationRaw: (ts: string) => Map<string, unknown>;
  loadQuestions: () => unknown;
  lockHash: () => string;
  loadCalibration: () => Array<unknown>;
}

function compile(root: string, over: { runs?: number; fingerprint?: string } = {}): Loaders {
  const scratch = path.resolve(root, 'scratch');
  const outDir = path.resolve(scratch, 'eval/rag-bench');
  const source = [
    'function factory() {',
    constSource('calibrationRawSchema'),
    functionSource('loadQuestions'),
    functionSource('lockHash'),
    functionSource('loadCalibrationRaw'),
    functionSource('loadCalibration'),
    functionSource('latestCalibration'),
    'return { latestCalibration, loadCalibrationRaw, loadQuestions, lockHash, loadCalibration };',
    '}',
  ].join('\n');
  const { code } = transformSync(source, { loader: 'ts', format: 'cjs' });
  const names = [
    'path',
    'existsSync',
    'readdirSync',
    'z',
    'judgeVerdictSchema',
    'ROOT',
    'SCRATCH',
    'OUT_DIR',
    'judgeFingerprint',
    'judgeRuns',
    'CALIBRATION_SCORING_VERSION',
    'readJsonInput',
    'readJsonChecked',
    'confinePath',
  ];
  const build = new Function(...names, `${code}\nreturn factory();`);
  return build(
    path,
    existsSync,
    readdirSync,
    z,
    judgeVerdictSchema,
    root,
    scratch,
    outDir,
    () => over.fingerprint ?? FP,
    over.runs ?? 1,
    CALIBRATION_SCORING_VERSION,
    readJsonInput,
    readJsonChecked,
    confinePath
  ) as Loaders;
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
const putRecord = (r: string, ts: string, record: unknown, prefix = 'calibration') => {
  const dir = outDirOf(r);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${prefix}-${ts}.json`), JSON.stringify(record));
};
const record = (over: Record<string, unknown> = {}) => ({
  judgeFingerprint: FP,
  judgeRuns: 1,
  scoringVersion: CALIBRATION_SCORING_VERSION,
  verdict: { trusted: true },
  ...over,
});
const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('should have refused');
};

describe('CALIBRATION_SCORING_VERSION', () => {
  it('is 2 (the scoring rules of review rule 2)', () => {
    expect(CALIBRATION_SCORING_VERSION).toBe(2);
  });

  it('every calibration record the bench writes carries it (static)', () => {
    expect(BENCH_SOURCE).toMatch(/scoringVersion: CALIBRATION_SCORING_VERSION/);
  });
});

describe('latestCalibration: trust needs a current-rules record', () => {
  it('no output directory, or no record at all, is untrusted: calibration_outdated', () => {
    expect(compile(fresh()).latestCalibration()).toEqual({
      trusted: false,
      reason: 'calibration_outdated',
    });
    mkdirSync(outDirOf(root), { recursive: true });
    expect(compile(root).latestCalibration()).toEqual({
      trusted: false,
      reason: 'calibration_outdated',
    });
  });

  it('a record from older rules (version 1, or none) is untrusted: calibration_outdated', () => {
    for (const scoringVersion of [1, 0, undefined, '2', null]) {
      root = '';
      const r = fresh();
      putRecord(r, '2026-12-13T08-00-00-000Z', record({ scoringVersion }));
      expect(compile(r).latestCalibration(), String(scoringVersion)).toEqual({
        trusted: false,
        reason: 'calibration_outdated',
      });
      rmSync(r, { recursive: true, force: true });
    }
  });

  it('an old record that was trusted does not carry trust', () => {
    const r = fresh();
    putRecord(
      r,
      '2026-12-13T08-00-00-000Z',
      record({ scoringVersion: 1, verdict: { trusted: true } })
    );
    expect(compile(r).latestCalibration().trusted).toBe(false);
  });

  it('a current passing record is trusted, with no reason', () => {
    const r = fresh();
    putRecord(r, '2026-12-14T08-00-00-000Z', record());
    expect(compile(r).latestCalibration()).toEqual({ trusted: true, reason: null });
  });

  it('a current record that failed is untrusted: calibration_failed', () => {
    const r = fresh();
    putRecord(r, '2026-12-14T08-00-00-000Z', record({ verdict: { trusted: false } }));
    expect(compile(r).latestCalibration()).toEqual({
      trusted: false,
      reason: 'calibration_failed',
    });
    putRecord(r, '2026-12-14T09-00-00-000Z', record({ verdict: {} }));
    expect(compile(r).latestCalibration().reason).toBe('calibration_failed');
  });

  it('a different judge fingerprint or run count is outdated, even when passing and current', () => {
    const r = fresh();
    putRecord(r, '2026-12-14T08-00-00-000Z', record({ judgeFingerprint: 'd'.repeat(16) }));
    expect(compile(r).latestCalibration()).toEqual({
      trusted: false,
      reason: 'calibration_outdated',
    });
    expect(compile(r, { fingerprint: 'd'.repeat(16) }).latestCalibration().trusted).toBe(true);
    // Same record, judged with two runs: a different judge.
    expect(compile(r, { fingerprint: 'd'.repeat(16), runs: 2 }).latestCalibration()).toEqual({
      trusted: false,
      reason: 'calibration_outdated',
    });
    putRecord(r, '2026-12-14T09-00-00-000Z', record({ judgeRuns: 2 }));
    expect(compile(r, { runs: 1 }).latestCalibration().reason).toBe('calibration_outdated');
    expect(compile(r, { runs: 2 }).latestCalibration()).toEqual({ trusted: true, reason: null });
  });

  it('skips a newer non-matching record and uses the newest MATCHING one', () => {
    const r = fresh();
    putRecord(r, '2026-12-14T08-00-00-000Z', record({ verdict: { trusted: true } }));
    putRecord(r, '2026-12-14T09-00-00-000Z', record({ scoringVersion: 1 }));
    expect(compile(r).latestCalibration()).toEqual({ trusted: true, reason: null });
    // And when the newest matching one failed, that is the answer.
    putRecord(r, '2026-12-14T10-00-00-000Z', record({ verdict: { trusted: false } }));
    expect(compile(r).latestCalibration().reason).toBe('calibration_failed');
  });

  it('never reads a calibration-raw file as a record', () => {
    const r = fresh();
    putRecord(r, '2026-12-14T08-00-00-000Z', record({ verdict: { trusted: false } }));
    // A newer raw file that would "pass" if it were read.
    putRecord(r, '2026-12-14T09-00-00-000Z', record(), 'calibration-raw');
    expect(compile(r).latestCalibration()).toEqual({
      trusted: false,
      reason: 'calibration_failed',
    });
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
