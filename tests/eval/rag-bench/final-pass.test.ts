// Round-3 final fix pass (F1–F4 and N1): foreign-source aborts, calibration raw integrity and
// provenance, scoring-version resume checks, and link-free output paths. Fictional fixtures only;
// no database, no model, no network.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type BenchPaths,
  assertResumedRawDigest,
  baselinePath,
  calibrationInputHash,
  calibrationRawDigest,
  debugTextEntries,
  latestCalibration,
  readCalibrationRaw,
  writeBaseline,
  writeJson,
} from './bench-loaders';
import {
  type CheckpointMeta,
  ForeignSourceInStep,
  type LoadedCheckpoint,
  SCORING_VERSION,
  type TextPolicy,
  assertStepSourcesSeeded,
  confinePath,
  incompatibleResumeMessage,
  manifestHash,
  openCheckpoint,
  readJsonInputDigested,
  resolveTextPolicy,
  resumeIncompatibilities,
  stepSourceIds,
  writeTextArtifact,
} from './checkpoint';
import { CALIBRATION_SCORING_VERSION, type CalibrationCase, type JudgeVerdict } from './judge';
import { ForeignSourcesRefused, type SeedManifest, assertNoForeignSources } from './local-db';
import { TRUST_REASONS, baselineSchema, runReportSchema } from './outputs';
import type { StepEvidence } from './runner';

const ROOT = path.resolve(__dirname, '../../..');
const BENCH_SOURCE = readFileSync(path.join(__dirname, 'bench.eval.ts'), 'utf8');
const LOCAL_DB_SOURCE = readFileSync(path.join(__dirname, 'local-db.ts'), 'utf8');
const LAUNCHER = path.join(ROOT, 'scripts/ai/eval-rag-bench.mjs');

const HASH64 = 'a'.repeat(64);
const HASH16 = 'b'.repeat(16);
const TS = '2026-12-14T08-00-00-000Z';
const SEEDED_NOTE = '00000000-0000-4000-8000-0000000000a1';
const SEEDED_DOC = '00000000-0000-4000-8000-0000000000d1';
const FOREIGN = '00000000-0000-4000-8000-0000000000ff';
const ANSWER_MARKER = 'ANSWER_TEXT_MARKER';

let dirs: Array<string> = [];
const tmp = (prefix = 'ragbench-final-') => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

const manifest = (): SeedManifest => ({
  lockHash: HASH64,
  notes: {
    n1: {
      id: SEEDED_NOTE,
      driveFileId: 'ragbench-aaaaaaaa-n1',
      version: '2025-01-01T00:00:00+00:00',
      revision: 1,
    },
  },
  documents: { d1: { id: SEEDED_DOC } },
});

const meta = (over: Partial<CheckpointMeta> = {}): CheckpointMeta => ({
  version: 2,
  ts: TS,
  lockHash: HASH64,
  manifestHash: manifestHash(manifest()),
  judgeFingerprint: HASH16,
  judgeRuns: 1,
  debugText: true,
  corpusSource: 'fictional',
  questionIds: ['q1'],
  questionSetHash: HASH16,
  scoringVersion: SCORING_VERSION,
  ...over,
});

/** A step whose rows, restrictions, answer sources, citations and refs are given ids. */
const step = (
  ids: {
    rows?: Array<string>;
    restrict?: Array<string> | null;
    sources?: Array<string>;
    citations?: Array<string>;
    refs?: Array<string>;
  } = {}
): StepEvidence =>
  ({
    questionId: 'q1',
    stepIndex: 0,
    question: 'Q?',
    expect: 'answer',
    role: 'admin',
    outcome: {
      status: 'complete',
      text: ANSWER_MARKER,
      sources: (ids.sources ?? [SEEDED_NOTE]).map((sourceId, i) => ({
        n: i + 1,
        sourceId,
        title: 'T',
      })),
      citations: (ids.citations ?? []).map((sourceId) => ({ sourceId })),
      bsbRefs: (ids.refs ?? []).map((sourceId) => ({ sourceId, version: 'v', revision: 1 })),
      valid: [1],
      abstained: false,
    },
    streamed: ANSWER_MARKER,
    frameNumbers: [1],
    searches: [
      {
        seq: 0,
        queryText: 'Q?',
        sourceIds: ids.restrict ?? null,
        embedding: [0.1],
        rows: (ids.rows ?? [SEEDED_NOTE, SEEDED_DOC]).map((sourceId) => ({ sourceId })),
      },
    ],
    streamPrompts: [],
    mapCalls: [],
    intentCalls: 0,
    plannerCalls: 0,
    timings: { embed: [], search: [], intent: [], planner: [], map: [], stream: [] },
    error: null,
  }) as unknown as StepEvidence;

const textPolicy = (): TextPolicy =>
  resolveTextPolicy({
    requested: true,
    launched: true,
    ci: false,
    corpusSource: 'fictional',
    foreignSources: 0,
  });

/** Creates a directory junction (no admin needed on Windows); skips the test where unsupported. */
function junction(target: string, link: string, skip: () => void): boolean {
  try {
    symlinkSync(target, link, 'junction');
    return true;
  } catch {
    skip();
    return false;
  }
}

// ---------------------------------------------------------------------------
// F1: foreign sources
// ---------------------------------------------------------------------------

describe('F1a: any preflight foreign source aborts the run', () => {
  it('a foreign note or a foreign document refuses; zero passes', () => {
    expect(() => assertNoForeignSources({ notes: 0, documents: 0 })).not.toThrow();
    expect(() => assertNoForeignSources({ notes: 1, documents: 0 })).toThrow(ForeignSourcesRefused);
    expect(() => assertNoForeignSources({ notes: 0, documents: 1 })).toThrow(ForeignSourcesRefused);
    try {
      assertNoForeignSources({ notes: 2, documents: 3 });
    } catch (error) {
      expect((error as ForeignSourcesRefused).count).toBe(5);
      expect((error as Error).message).toBe(
        "run refused: 5 retrievable sources are not the bench's (foreign_sources)."
      );
    }
  });

  it('the bench asserts it right after the preflight count, before the text policy (static)', () => {
    const count = BENCH_SOURCE.indexOf('foreignEligibleSources(db.admin, committed)');
    const abort = BENCH_SOURCE.indexOf('assertNoForeignSources(foreignSources)');
    const policy = BENCH_SOURCE.indexOf('const textPolicy = resolveTextPolicy(');
    expect(count).toBeGreaterThan(0);
    expect(abort).toBeGreaterThan(count);
    expect(policy).toBeGreaterThan(abort);
  });

  it("the guard's scope cites the retrieval SQL it mirrors (static)", () => {
    expect(LOCAL_DB_SOURCE).toContain(
      'supabase/migrations/20261212000005_unified_rag_search_use_vector_index.sql'
    );
    expect(LOCAL_DB_SOURCE).toMatch(/`ks\.is_active = true` and `s\.decision = 'approved'`/);
  });
});

describe('F1b: a text append needs every retrieved and cited source in the seeded manifest', () => {
  it('stepSourceIds covers rows, restrictions, answer sources, citations and refs', () => {
    const ids = stepSourceIds(
      step({
        rows: ['A'],
        restrict: ['B'],
        sources: ['C'],
        citations: ['D'],
        refs: ['E'],
      })
    );
    expect([...ids].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('a seeded step passes; a foreign id in any position refuses; no manifest refuses', () => {
    expect(() => assertStepSourcesSeeded([step()], manifest())).not.toThrow();
    for (const bad of [
      { rows: [SEEDED_NOTE, FOREIGN] },
      { restrict: [FOREIGN] },
      { sources: [FOREIGN] },
      { citations: [FOREIGN] },
      { refs: [FOREIGN] },
    ]) {
      expect(() => assertStepSourcesSeeded([step(bad)], manifest()), JSON.stringify(bad)).toThrow(
        ForeignSourceInStep
      );
    }
    expect(() => assertStepSourcesSeeded([step()], null)).toThrow(ForeignSourceInStep);
  });

  it('openCheckpoint writes NO text for a step with a foreign source', () => {
    const base = tmp();
    const cp = openCheckpoint(base, meta(), false, textPolicy(), manifest());
    expect(() => cp.appendQuestion('q1', [step({ rows: [FOREIGN] })])).toThrow(ForeignSourceInStep);
    const written = readFileSync(path.join(cp.dir, 'questions.jsonl'), 'utf8');
    expect(written).toBe('');
    expect(written).not.toContain(ANSWER_MARKER);
    // A seeded step still appends.
    cp.appendQuestion('q1', [step()]);
    expect(readFileSync(path.join(cp.dir, 'questions.jsonl'), 'utf8')).toContain(ANSWER_MARKER);
  });

  it('a text checkpoint opened without a manifest refuses every text append', () => {
    const base = tmp();
    const cp = openCheckpoint(base, meta(), false, textPolicy());
    expect(() => cp.appendQuestion('q1', [step()])).toThrow(ForeignSourceInStep);
  });

  it('a text-free checkpoint is not gated (it writes ids and labels only)', () => {
    const base = tmp();
    const cp = openCheckpoint(base, meta({ debugText: false }));
    expect(() => cp.appendQuestion('q1', [step({ rows: [FOREIGN] })])).not.toThrow();
  });

  it('the bench aborts the run on a refused append: no new question starts (static)', () => {
    expect(BENCH_SOURCE).toMatch(/shouldStop: \(\) => aborted \|\| clock\.expired\(\)/);
    expect(BENCH_SOURCE).toMatch(
      /checkpoint\?\.appendQuestion\(run\.question\.id, run\.steps\);\s*\} catch \(error\) \{\s*aborted = true;\s*throw error;/
    );
    expect(BENCH_SOURCE).toMatch(
      /openCheckpoint\(OUT_DIR, loaded\.meta, true, textPolicy, manifest\)/
    );
  });
});

// ---------------------------------------------------------------------------
// F2: calibration raw integrity and provenance
// ---------------------------------------------------------------------------

const FP = 'c'.repeat(16);
const CASES = (
  JSON.parse(readFileSync(path.join(ROOT, 'tests/eval/rag-bench/calibration.json'), 'utf8')) as {
    cases: Array<CalibrationCase>;
  }
).cases;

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

function calibrationRoot(opts: { hashes?: 'all' | 'one_missing' } = {}): BenchPaths {
  const root = tmp('ragbench-calib-');
  const paths: BenchPaths = {
    root,
    scratch: path.join(root, 'scratch'),
    outDir: path.join(root, 'scratch/eval/rag-bench'),
  };
  mkdirSync(path.join(root, 'tests/eval/rag-bench'), { recursive: true });
  writeFileSync(
    path.join(root, 'tests/eval/rag-bench/calibration.json'),
    JSON.stringify({ cases: CASES })
  );
  mkdirSync(paths.outDir, { recursive: true });
  writeFileSync(
    path.join(paths.outDir, `calibration-raw-${TS}.json`),
    JSON.stringify({
      judgeFingerprint: FP,
      judgeRuns: 1,
      cases: CASES.map((testCase, i) => ({
        id: testCase.id,
        ...(opts.hashes === 'one_missing' && i === 0
          ? {}
          : { inputHash: calibrationInputHash(testCase) }),
        runs: [{ raw: perfectRaw(testCase) }],
      })),
    })
  );
  return paths;
}

const JUDGE = { fingerprint: FP, runs: 1 } as const;

const putRecord = (paths: BenchPaths, rawSha256: string) =>
  writeFileSync(
    path.join(paths.outDir, 'calibration-2026-12-14T09-00-00-000Z.json'),
    JSON.stringify({
      judgeFingerprint: FP,
      judgeRuns: 1,
      scoringVersion: CALIBRATION_SCORING_VERSION,
      rawTs: TS,
      rawSha256,
      verdict: { trusted: true },
    })
  );

describe('F2: calibration trust needs a hashed, digest-verified raw file', () => {
  it('calibrationRawDigest is the sha256 of the raw file bytes', () => {
    const paths = calibrationRoot();
    const bytes = readFileSync(path.join(paths.outDir, `calibration-raw-${TS}.json`));
    expect(calibrationRawDigest(paths, TS, JUDGE)).toBe(
      createHash('sha256').update(bytes).digest('hex')
    );
  });

  it('a hashed raw whose digest matches is trusted, and names its raw file and digest', () => {
    const paths = calibrationRoot();
    const digest = calibrationRawDigest(paths, TS, JUDGE);
    putRecord(paths, digest);
    expect(latestCalibration(paths, { fingerprint: FP, runs: 1 })).toEqual({
      trusted: true,
      reason: null,
      rawTs: TS,
      rawSha256: digest,
    });
  });

  it('a raw with ANY case lacking its input hash is diagnostic only: calibration_legacy_raw', () => {
    const paths = calibrationRoot({ hashes: 'one_missing' });
    const digest = calibrationRawDigest(paths, TS, JUDGE);
    putRecord(paths, digest);
    expect(latestCalibration(paths, { fingerprint: FP, runs: 1 })).toEqual({
      trusted: false,
      reason: 'calibration_legacy_raw',
      rawTs: TS,
      rawSha256: digest,
    });
  });

  it('a raw file whose bytes changed after the record is calibration_raw_digest_mismatch', () => {
    const paths = calibrationRoot();
    putRecord(paths, calibrationRawDigest(paths, TS, JUDGE));
    const file = path.join(paths.outDir, `calibration-raw-${TS}.json`);
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);
    const trust = latestCalibration(paths, { fingerprint: FP, runs: 1 });
    expect(trust.trusted).toBe(false);
    expect(trust.reason).toBe('calibration_raw_digest_mismatch');
  });

  it('a record without a digest is calibration_no_raw', () => {
    const paths = calibrationRoot();
    writeFileSync(
      path.join(paths.outDir, 'calibration-2026-12-14T09-00-00-000Z.json'),
      JSON.stringify({
        judgeFingerprint: FP,
        judgeRuns: 1,
        scoringVersion: CALIBRATION_SCORING_VERSION,
        rawTs: TS,
        verdict: { trusted: true },
      })
    );
    expect(latestCalibration(paths, { fingerprint: FP, runs: 1 }).reason).toBe(
      'calibration_no_raw'
    );
  });

  it('the trust reason is a closed list that includes calibration_legacy_raw', () => {
    expect(TRUST_REASONS).toContain('calibration_legacy_raw');
    const shape = runReportSchema.shape.judgeTrustReason;
    expect(shape.safeParse('calibration_legacy_raw').success).toBe(true);
    expect(shape.safeParse('calibration_something_else').success).toBe(false);
    expect(shape.safeParse(null).success).toBe(true);
  });

  it('the baseline schema requires the calibration raw timestamp and digest', () => {
    const fields = baselineSchema.shape;
    expect(fields.calibrationRawTs.safeParse(TS).success).toBe(true);
    expect(fields.calibrationRawTs.safeParse('../x').success).toBe(false);
    expect(fields.calibrationRawSha256.safeParse(HASH64).success).toBe(true);
    expect(fields.calibrationRawSha256.safeParse('nothex').success).toBe(false);
    expect(fields.calibrationRawSha256.safeParse(undefined).success).toBe(false);
  });

  it('the bench records the digest and copies the raw file and digest into the baseline (static)', () => {
    expect(BENCH_SOURCE).toMatch(
      /rawSha256 = calibrationRawDigest\(PATHS, ts, judgeIdentity\(\)\);/
    );
    expect(BENCH_SOURCE).toMatch(/rawSha256 = raw\.sha256;/);
    expect(BENCH_SOURCE).toMatch(/calibrationRawTs: calibration\?\.rawTs \?\? null/);
    expect(BENCH_SOURCE).toMatch(/calibrationRawSha256: calibration\?\.rawSha256 \?\? null/);
    expect(BENCH_SOURCE).toMatch(/inputHash: calibrationInputHash\(testCase\)/);
  });
});

// ---------------------------------------------------------------------------
// F3: scoring version and N1
// ---------------------------------------------------------------------------

describe('F3: a plain resume refuses another scoring version', () => {
  const loaded = (m: CheckpointMeta): LoadedCheckpoint => ({
    meta: m,
    questions: new Map(),
    judged: new Map(),
    manifest: manifest(),
  });

  it('the current version is compatible; another or a missing one is scoring_version_mismatch', () => {
    expect(resumeIncompatibilities(loaded(meta()))).toEqual([]);
    expect(resumeIncompatibilities(loaded(meta({ scoringVersion: SCORING_VERSION - 1 })))).toEqual([
      'scoring_version_mismatch',
    ]);
    const { scoringVersion: _v, ...without } = meta();
    expect(resumeIncompatibilities(loaded(without as CheckpointMeta))).toEqual([
      'scoring_version_mismatch',
    ]);
    expect(incompatibleResumeMessage(['scoring_version_mismatch'])).toMatch(/--rescore/);
  });

  it('a new checkpoint stores the scoring version; a rescore is not gated by it (static)', () => {
    expect(BENCH_SOURCE).toMatch(/scoringVersion: SCORING_VERSION/);
    expect(BENCH_SOURCE).toMatch(
      /if \(loaded && !rescore\) \{\s*const reasons = resumeIncompatibilities/
    );
  });

  it('the stored meta round-trips the scoring version', () => {
    const base = tmp();
    const cp = openCheckpoint(base, meta({ debugText: false }), false, undefined, manifest());
    const stored = JSON.parse(readFileSync(path.join(cp.dir, 'meta.json'), 'utf8'));
    expect(stored.scoringVersion).toBe(SCORING_VERSION);
  });
});

describe('N1: --update-baseline is refused with --recovered-manifest', () => {
  const cleanEnv = () =>
    Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^OPENAI_/i.test(name) && name !== 'CI')
    );

  it('the launcher exits non-zero with the refused-input label, before running anything', () => {
    const result = spawnSync(
      process.execPath,
      [
        LAUNCHER,
        `--resume=${TS}`,
        '--debug-text',
        '--rescore',
        '--recovered-manifest',
        '--update-baseline',
      ],
      { cwd: ROOT, env: cleanEnv(), encoding: 'utf8' }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('input refused: recovered_manifest_baseline');
  });

  it('the bench refuses it too (static)', () => {
    expect(BENCH_SOURCE).toMatch(
      /if \(manifestSource === 'recovered' && updateBaseline\)\s*throw new Error\(\s*'input refused: recovered_manifest_baseline/
    );
  });
});

// ---------------------------------------------------------------------------
// F4: no links anywhere below the trusted root
// ---------------------------------------------------------------------------

describe('F4: confinePath refuses any link below the root, before any mkdir', () => {
  it('a normal new path is returned unresolved and nothing is created by the check', () => {
    const base = tmp();
    const target = path.join(base, 'a', 'b', 'file.json');
    expect(confinePath(base, target)).toBe(path.resolve(target));
    expect(existsSync(path.join(base, 'a'))).toBe(false);
  });

  it('refuses a link as an intermediate component, and creates nothing below it', (ctx) => {
    const base = tmp();
    const outside = tmp('ragbench-out-');
    if (!junction(outside, path.join(base, 'mid'), ctx.skip)) return;
    expect(() => confinePath(base, path.join(base, 'mid', 'x', 'file.json'))).toThrow(
      'path refused: a link in the path'
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a link as the leaf, even one that points inside the root', (ctx) => {
    const base = tmp();
    mkdirSync(path.join(base, 'real'));
    if (!junction(path.join(base, 'real'), path.join(base, 'leaf'), ctx.skip)) return;
    expect(() => confinePath(base, path.join(base, 'leaf'))).toThrow(
      'path refused: a link in the path'
    );
  });

  it('refuses a DANGLING link (its target was removed)', (ctx) => {
    const base = tmp();
    const gone = tmp('ragbench-gone-');
    if (!junction(gone, path.join(base, 'dangling'), ctx.skip)) return;
    rmSync(gone, { recursive: true, force: true });
    expect(() => confinePath(base, path.join(base, 'dangling'))).toThrow(
      'path refused: a link in the path'
    );
    expect(() => confinePath(base, path.join(base, 'dangling', 'file.json'))).toThrow(
      'path refused: a link in the path'
    );
  });

  it('refuses a root that is itself a link', (ctx) => {
    const holder = tmp();
    const real = tmp('ragbench-real-');
    const linkRoot = path.join(holder, 'root');
    if (!junction(real, linkRoot, ctx.skip)) return;
    expect(() => confinePath(linkRoot, path.join(linkRoot, 'file.json'))).toThrow(
      'path refused: a link in the path'
    );
  });

  it('a checkpoint append re-checks its path (a component turned into a link refuses)', (ctx) => {
    const base = tmp();
    const cp = openCheckpoint(base, meta({ debugText: false }), false, undefined, manifest());
    const outside = tmp('ragbench-out-');
    rmSync(cp.dir, { recursive: true, force: true });
    if (!junction(outside, cp.dir, ctx.skip)) return;
    expect(() => cp.appendQuestion('q1', [step()])).toThrow('path refused: a link in the path');
    expect(readdirSync(outside)).toEqual([]);
  });

  it('the bench confines OUT_DIR inside scratch at load (static)', () => {
    expect(BENCH_SOURCE).toMatch(/const OUT_DIR = confinePath\(PATHS\.scratch, PATHS\.outDir\)/);
  });
});

describe("F4: new artifacts are created with 'wx'", () => {
  const pathsIn = (root: string): BenchPaths => ({
    root,
    scratch: path.join(root, 'scratch'),
    outDir: path.join(root, 'scratch/eval/rag-bench'),
  });

  it('writeJson never replaces an existing artifact', () => {
    const paths = pathsIn(tmp());
    writeJson(paths, 'run-x.json', { a: 1 });
    expect(() => writeJson(paths, 'run-x.json', { a: 2 })).toThrow(/EEXIST/);
    expect(JSON.parse(readFileSync(path.join(paths.outDir, 'run-x.json'), 'utf8'))).toEqual({
      a: 1,
    });
  });

  it('writeTextArtifact never replaces an existing artifact', () => {
    const out = tmp();
    writeTextArtifact(textPolicy(), out, 'debug-x.json', { a: 1 });
    expect(() => writeTextArtifact(textPolicy(), out, 'debug-x.json', { a: 2 })).toThrow(/EEXIST/);
  });

  it('writeJson refuses an output directory reached through a link', (ctx) => {
    const root = tmp();
    const outside = tmp('ragbench-out-');
    mkdirSync(path.join(root, 'scratch'), { recursive: true });
    if (!junction(outside, path.join(root, 'scratch', 'eval'), ctx.skip)) return;
    expect(() => writeJson(pathsIn(root), 'run-y.json', {})).toThrow(
      'path refused: a link in the path'
    );
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe('F4: the baseline is written only at its fixed path, atomically', () => {
  it('writes at tests/eval/rag-bench/baseline.json via a temp file, leaving no temp behind', () => {
    const root = tmp();
    mkdirSync(path.join(root, 'tests/eval/rag-bench'), { recursive: true });
    writeFileSync(baselinePath(root), '{"old":true}\n');
    expect(writeBaseline(root, { fresh: 1 })).toBe(
      path.join('tests', 'eval', 'rag-bench', 'baseline.json')
    );
    expect(JSON.parse(readFileSync(baselinePath(root), 'utf8'))).toEqual({ fresh: 1 });
    expect(readdirSync(path.join(root, 'tests/eval/rag-bench'))).toEqual(['baseline.json']);
  });

  it('refuses a baseline directory that is a link', (ctx) => {
    const root = tmp();
    const outside = tmp('ragbench-out-');
    mkdirSync(path.join(root, 'tests/eval'), { recursive: true });
    if (!junction(outside, path.join(root, 'tests/eval/rag-bench'), ctx.skip)) return;
    expect(() => writeBaseline(root, {})).toThrow('path refused: a link in the path');
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a baseline.json that is a link', (ctx) => {
    const root = tmp();
    const dir = path.join(root, 'tests/eval/rag-bench');
    mkdirSync(dir, { recursive: true });
    const elsewhere = tmp('ragbench-out-');
    if (!junction(elsewhere, path.join(dir, 'baseline.json'), ctx.skip)) return;
    expect(() => writeBaseline(root, {})).toThrow('path refused: a link in the path');
  });

  it('refuses when the baseline directory is missing (never creates the repo path)', () => {
    const root = tmp();
    expect(() => writeBaseline(root, {})).toThrow(
      'path refused: the baseline directory is missing'
    );
    expect(existsSync(path.join(root, 'tests'))).toBe(false);
  });

  it('the bench writes the baseline only through writeBaseline (static)', () => {
    expect(BENCH_SOURCE).toMatch(/writeBaseline\(ROOT, projectedBaseline\)/);
    expect(BENCH_SOURCE).not.toMatch(/writeFileSync/);
  });
});

// ---------------------------------------------------------------------------
// G-pass: debug text in every mode, one bounded raw read, resume digest, repo-root confinement
// ---------------------------------------------------------------------------

describe('G1: every debug-text write is preceded by the per-step manifest check', () => {
  it('debugTextEntries returns the entries when every step is seeded', () => {
    const entries = debugTextEntries([{ steps: [step()] }], manifest());
    expect(entries).toHaveLength(1);
    expect(entries[0]?.questionId).toBe('q1');
  });

  it.each([
    ['a retrieved row', { rows: [FOREIGN] }],
    ['a search restriction', { restrict: [FOREIGN] }],
    ['an answer source', { sources: [FOREIGN] }],
    ['a citation', { citations: [FOREIGN] }],
    ['a BSB ref', { refs: [FOREIGN] }],
  ])('one foreign id in %s refuses ALL entries (nothing to write)', (_what, ids) => {
    const runs = [{ steps: [step()] }, { steps: [step(), step(ids)] }];
    expect(() => debugTextEntries(runs, manifest())).toThrow(ForeignSourceInStep);
  });

  it('no manifest refuses', () => {
    expect(() => debugTextEntries([{ steps: [step()] }], null)).toThrow(ForeignSourceInStep);
  });

  it('a refusal before the write leaves the output directory empty', () => {
    const root = tmp();
    const paths: BenchPaths = {
      root,
      scratch: path.join(root, 'scratch'),
      outDir: path.join(root, 'scratch/eval/rag-bench'),
    };
    const write = () => {
      const debug = debugTextEntries([{ steps: [step({ rows: [FOREIGN] })] }], manifest());
      writeTextArtifact(textPolicy(), paths.outDir, `debug-${TS}.json`, debug);
    };
    expect(write).toThrow(ForeignSourceInStep);
    expect(existsSync(paths.outDir) ? readdirSync(paths.outDir) : []).toEqual([]);
  });

  it('the bench checks each question in every mode (not only via the checkpoint), and aborts (static)', () => {
    const hook = BENCH_SOURCE.slice(BENCH_SOURCE.indexOf('onQuestionRun: (run) => {'));
    const check = hook.indexOf('if (debugText) assertStepSourcesSeeded(run.steps, manifest);');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(hook.indexOf('checkpoint?.appendQuestion('));
    expect(check).toBeLessThan(hook.indexOf('aborted = true;'));
  });

  it('the final debug files are built by debugTextEntries before either text write (static)', () => {
    const entries = BENCH_SOURCE.indexOf('const debug = debugTextEntries(runs, manifest);');
    expect(entries).toBeGreaterThan(0);
    expect(entries).toBeLessThan(BENCH_SOURCE.indexOf('`debug-${outTs}.json`'));
    expect(entries).toBeLessThan(BENCH_SOURCE.indexOf('`judge-debug-${outTs}.json`'));
  });
});

describe('G2: a calibration raw file is read once, bounded, and hashed from the parsed bytes', () => {
  it('readJsonInputDigested parses and hashes the same bytes', () => {
    const dir = tmp();
    const file = path.join(dir, 'x.json');
    writeFileSync(file, '{"a":1}\n');
    expect(readJsonInputDigested(file, 'x file')).toEqual({
      value: { a: 1 },
      sha256: createHash('sha256').update('{"a":1}\n').digest('hex'),
    });
  });

  it('readJsonInputDigested refuses a file over the size limit with a fixed message', () => {
    const dir = tmp();
    const file = path.join(dir, 'x.json');
    writeFileSync(file, '{"a":1}');
    expect(() => readJsonInputDigested(file, 'x file', 3)).toThrow(
      'input refused: x file is missing, unreadable or too large'
    );
  });

  it('readCalibrationRaw returns the cases and the digest of exactly that file', () => {
    const paths = calibrationRoot();
    const bytes = readFileSync(path.join(paths.outDir, `calibration-raw-${TS}.json`));
    const raw = readCalibrationRaw(paths, TS, JUDGE);
    expect(raw.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(raw.cases.size).toBe(CASES.length);
  });

  it('no digest is produced for a raw file that fails its schema', () => {
    const paths = calibrationRoot();
    writeFileSync(path.join(paths.outDir, `calibration-raw-${TS}.json`), '{"cases":"x"}');
    expect(() => calibrationRawDigest(paths, TS, JUDGE)).toThrow(
      'input refused: calibration raw file fails its schema'
    );
  });

  it('a raw file that cannot be read within bounds makes trust calibration_no_raw', () => {
    const paths = calibrationRoot();
    putRecord(paths, HASH64);
    writeFileSync(path.join(paths.outDir, `calibration-raw-${TS}.json`), 'not json');
    expect(latestCalibration(paths, JUDGE).reason).toBe('calibration_no_raw');
  });

  it('no calibration digest reads a file outside the bounded loader (static)', () => {
    const loaders = readFileSync(path.join(__dirname, 'bench-loaders.ts'), 'utf8');
    expect(loaders).not.toMatch(/createHash/);
    expect(loaders).toMatch(/readJsonInputDigested\(file, 'calibration raw file'\)/);
  });
});

describe("G3: --calibrate --resume verifies the earlier record's digest before recording", () => {
  it('passes with no record, a matching record, a digest-less record or another raw file', () => {
    const paths = calibrationRoot();
    const digest = calibrationRawDigest(paths, TS, JUDGE);
    expect(() => assertResumedRawDigest(paths, TS, digest)).not.toThrow();
    putRecord(paths, digest);
    writeFileSync(
      path.join(paths.outDir, 'calibration-2026-12-14T10-00-00-000Z.json'),
      JSON.stringify({ rawTs: TS })
    );
    writeFileSync(
      path.join(paths.outDir, 'calibration-2026-12-14T11-00-00-000Z.json'),
      JSON.stringify({ rawTs: '2026-12-01T00-00-00-000Z', rawSha256: HASH64 })
    );
    expect(() => assertResumedRawDigest(paths, TS, digest)).not.toThrow();
  });

  it('refuses when the raw file changed since a record stored its digest', () => {
    const paths = calibrationRoot();
    putRecord(paths, calibrationRawDigest(paths, TS, JUDGE));
    const file = path.join(paths.outDir, `calibration-raw-${TS}.json`);
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);
    const before = readdirSync(paths.outDir).sort();
    expect(() =>
      assertResumedRawDigest(paths, TS, readCalibrationRaw(paths, TS, JUDGE).sha256)
    ).toThrow('input refused: calibration_raw_digest_mismatch');
    expect(readdirSync(paths.outDir).sort()).toEqual(before);
  });

  it('the resume path reads the raw once, checks the prior digest, then replays (static)', () => {
    const resume = BENCH_SOURCE.slice(BENCH_SOURCE.indexOf('if (resumeTs) {'));
    const read = resume.indexOf(
      'const raw = readCalibrationRaw(PATHS, resumeTs, judgeIdentity());'
    );
    const check = resume.indexOf('assertResumedRawDigest(PATHS, resumeTs, raw.sha256);');
    const replay = resume.indexOf('replayCalibration(cases, raw.cases)');
    expect(read).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(read);
    expect(replay).toBeGreaterThan(check);
    expect(BENCH_SOURCE).not.toMatch(/loadCalibrationRawCases/);
  });
});

describe('G4: the baseline writer is confined from the repo root', () => {
  for (const at of ['tests', 'tests/eval'])
    it(`refuses a link at ${at} above the baseline directory`, (ctx) => {
      const root = tmp();
      const outside = tmp('ragbench-out-');
      mkdirSync(path.join(outside, 'eval/rag-bench'), { recursive: true });
      mkdirSync(path.join(outside, 'rag-bench'), { recursive: true });
      mkdirSync(path.dirname(path.join(root, at)), { recursive: true });
      if (!junction(outside, path.join(root, at), ctx.skip)) return;
      expect(() => writeBaseline(root, {})).toThrow('path refused: a link in the path');
      expect(readdirSync(path.join(outside, 'eval/rag-bench'))).toEqual([]);
      expect(readdirSync(path.join(outside, 'rag-bench'))).toEqual([]);
    });

  it('refuses when the repo root itself is a link', (ctx) => {
    const real = tmp();
    mkdirSync(path.join(real, 'tests/eval/rag-bench'), { recursive: true });
    const link = path.join(tmp(), 'root-link');
    if (!junction(real, link, ctx.skip)) return;
    expect(() => writeBaseline(link, {})).toThrow('path refused: a link in the path');
    expect(readdirSync(path.join(real, 'tests/eval/rag-bench'))).toEqual([]);
  });
});
