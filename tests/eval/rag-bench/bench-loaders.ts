import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  type CorpusSource,
  type TextPolicy,
  assertStepSourcesSeeded,
  confinePath,
  judgeInputHash,
  readJsonChecked,
  readJsonInput,
  readJsonInputDigested,
  resolveTextPolicy,
  writeTextArtifact,
} from './checkpoint';
import {
  CALIBRATION_SCORING_VERSION,
  type CalibrationCase,
  type CalibrationCaseResult,
  type CalibrationRawRun,
  JUDGE_ERROR_LABELS,
  calibrationInput,
  judgeVerdictSchema,
  rescoreCalibrationCase,
  trustVerdict,
} from './judge';
import { TRUST_REASONS, type TrustReason } from './outputs';
import { type QuestionRun, type chunkInputs, chunkVectors } from './runner';
import type { QuestionFile } from './types';

/**
 * The bench entry's pure loaders and decisions, importable without the live stack: nothing here
 * connects to a database or a model, or reads the bench's environment at module load. Paths and
 * the judge identity are passed in, so tests can point them at a temp dir. `bench.eval.ts` wires
 * them to the real values.
 */

export interface BenchPaths {
  /** The repository root (the bench runs with it as cwd). */
  root: string;
  /** `<root>/scratch`: every output and scratch input must resolve inside it. */
  scratch: string;
  /** `<root>/scratch/eval/rag-bench`. */
  outDir: string;
}

export function benchPaths(root: string): BenchPaths {
  const scratch = path.resolve(root, 'scratch');
  return { root, scratch, outDir: path.resolve(scratch, 'eval/rag-bench') };
}

/** The judge a calibration file must belong to. */
export interface JudgeIdentity {
  fingerprint: string;
  runs: number;
}

export function loadQuestions(root: string): QuestionFile {
  return readJsonInput(
    path.resolve(root, 'tests/eval/rag-bench/questions.json'),
    'questions.json'
  ) as QuestionFile;
}

export function lockHash(root: string): string {
  return readJsonChecked(
    path.resolve(root, 'tests/eval/rag-bench/corpus.lock.json'),
    'corpus.lock.json',
    z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }).passthrough()
  ).sha256;
}

/** The committed calibration cases; refuses duplicate case ids. */
export function loadCalibration(root: string): Array<CalibrationCase> {
  const raw = readJsonInput(
    path.resolve(root, 'tests/eval/rag-bench/calibration.json'),
    'calibration.json'
  ) as { cases?: unknown };
  if (!Array.isArray(raw.cases)) throw new Error('input refused: calibration.json has no cases');
  const cases = raw.cases as Array<CalibrationCase>;
  if (new Set(cases.map((c) => c.id)).size !== cases.length)
    throw new Error('input refused: calibration.json has duplicate case ids');
  return cases;
}

/** The hash a raw calibration case is bound to: the case's model input (question, answer, sources, facts). */
export function calibrationInputHash(testCase: CalibrationCase): string {
  return judgeInputHash(calibrationInput(testCase));
}

/** Calibration case count for the estimate (30 when the file cannot be read). */
export function calibrationCount(root: string): number {
  try {
    const raw = JSON.parse(
      readFileSync(path.resolve(root, 'tests/eval/rag-bench/calibration.json'), 'utf8')
    ) as { cases?: Array<unknown> };
    return raw.cases?.length ?? 30;
  } catch {
    return 30;
  }
}

export const calibrationRawSchema = z
  .object({
    judgeFingerprint: z.string().regex(/^[0-9a-f]{16}$/),
    judgeRuns: z.union([z.literal(1), z.literal(2)]),
    cases: z
      .array(
        z
          .object({
            id: z.string().min(1).max(200),
            /** `calibrationInputHash` of the case judged (files before round 2 carry none). */
            inputHash: z
              .string()
              .regex(/^[0-9a-f]{16}$/)
              .optional(),
            runs: z
              .array(
                z.union([
                  z.object({ raw: judgeVerdictSchema }).strict(),
                  z.object({ error: z.enum(JUDGE_ERROR_LABELS) }).strict(),
                ])
              )
              .min(1)
              .max(2),
          })
          .strict()
      )
      .max(500),
  })
  .strict();

export interface CalibrationRawCase {
  inputHash: string | null;
  runs: Array<CalibrationRawRun>;
}

/**
 * A saved calibration raw file. Refuses one made by another judge or run count, a duplicate case
 * id, or a case without EXACTLY the advertised number of runs.
 */
export function loadCalibrationRawCases(
  paths: BenchPaths,
  ts: string,
  judge: JudgeIdentity
): Map<string, CalibrationRawCase> {
  return readCalibrationRaw(paths, ts, judge).cases;
}

/**
 * A calibration raw file read ONCE (bounded by the checkpoint size limit): its cases, and the
 * sha256 of exactly the bytes they were parsed from.
 */
export function readCalibrationRaw(
  paths: BenchPaths,
  ts: string,
  judge: JudgeIdentity
): { cases: Map<string, CalibrationRawCase>; sha256: string } {
  if (!/^[0-9TZ-]{10,40}$/.test(ts)) throw new Error('invalid calibration timestamp');
  const file = confinePath(paths.scratch, path.join(paths.outDir, `calibration-raw-${ts}.json`));
  const read = readJsonInputDigested(file, 'calibration raw file');
  const checked = calibrationRawSchema.safeParse(read.value);
  if (!checked.success) throw new Error('input refused: calibration raw file fails its schema');
  const raw = checked.data as {
    judgeFingerprint: string;
    judgeRuns: number;
    cases: Array<{ id: string; inputHash?: string; runs: Array<CalibrationRawRun> }>;
  };
  if (raw.judgeFingerprint !== judge.fingerprint || raw.judgeRuns !== judge.runs)
    throw new Error('calibration raw file was made by another judge or run count');
  const out = new Map<string, CalibrationRawCase>();
  for (const c of raw.cases) {
    if (out.has(c.id))
      throw new Error('input refused: calibration raw file has duplicate case ids');
    if (c.runs.length !== raw.judgeRuns)
      throw new Error('input refused: a calibration raw case has the wrong number of runs');
    out.set(c.id, { inputHash: c.inputHash ?? null, runs: c.runs });
  }
  return { cases: out, sha256: read.sha256 };
}

/** `loadCalibrationRawCases`, runs only. */
export function loadCalibrationRaw(
  paths: BenchPaths,
  ts: string,
  judge: JudgeIdentity
): Map<string, Array<CalibrationRawRun>> {
  return new Map(
    [...loadCalibrationRawCases(paths, ts, judge)].map(([id, c]) => [id, c.runs] as const)
  );
}

/**
 * Re-scores every calibration case from its saved raw runs (no model call). Refuses unless the
 * raw file covers exactly the cases, and each case's recorded input hash (when the file has one)
 * equals the hash of the case's input today.
 */
export function replayCalibration(
  cases: ReadonlyArray<CalibrationCase>,
  saved: ReadonlyMap<string, CalibrationRawCase>
): Array<CalibrationCaseResult> {
  // A raw case WITHOUT a hash replays for diagnostics only; `latestCalibration` never trusts it.
  if (saved.size !== cases.length || cases.some((c) => !saved.has(c.id)))
    throw new Error('input refused: calibration raw file does not cover exactly the cases');
  return cases.map((testCase) => {
    const raw = saved.get(testCase.id) as CalibrationRawCase;
    if (raw.inputHash !== null && raw.inputHash !== calibrationInputHash(testCase))
      throw new Error('input refused: a calibration raw case was judged on another input');
    return rescoreCalibrationCase(testCase, raw.runs);
  });
}

export { TRUST_REASONS, type TrustReason };

export interface CalibrationTrust {
  trusted: boolean;
  /**
   * `calibration_outdated` (no current-rules record), `calibration_no_raw` (its raw verdicts are
   * missing or refused), `calibration_raw_digest_mismatch` (the raw file is not the one the record
   * was scored from), `calibration_legacy_raw` (a raw case without an input hash: diagnostic only)
   * or `calibration_failed`; null when trusted.
   */
  reason: TrustReason | null;
  /** The raw file trust was recomputed from, and its sha256 (null when none was used). */
  rawTs: string | null;
  rawSha256: string | null;
}

/**
 * sha256 of a calibration raw file's bytes (confined to scratch, no links), from the same single
 * bounded read that parses and checks it.
 */
export function calibrationRawDigest(paths: BenchPaths, ts: string, judge: JudgeIdentity): string {
  return readCalibrationRaw(paths, ts, judge).sha256;
}

/** Calibration record files (calibration-<ts>.json), newest first; never the raw-verdict files. */
function calibrationRecordFiles(paths: BenchPaths): Array<string> {
  if (!existsSync(paths.outDir)) return [];
  return readdirSync(paths.outDir)
    .filter((f) => /^calibration-\d[0-9TZ-]*\.json$/.test(f))
    .sort()
    .reverse();
}

/**
 * `--calibrate --resume`: every existing record that names this raw file AND carries a digest must
 * match the digest of the raw read now, or the resume is refused (the raw file changed since it was
 * recorded). A record without a digest (legacy) is not evidence either way.
 */
export function assertResumedRawDigest(paths: BenchPaths, rawTs: string, sha256: string): void {
  for (const f of calibrationRecordFiles(paths)) {
    const record = readJsonInput(
      confinePath(paths.scratch, path.join(paths.outDir, f)),
      'calibration record'
    ) as { rawTs?: unknown; rawSha256?: unknown };
    if (
      record.rawTs === rawTs &&
      typeof record.rawSha256 === 'string' &&
      record.rawSha256 !== sha256
    )
      throw new Error(
        'input refused: calibration_raw_digest_mismatch (the raw file changed since it was recorded).'
      );
  }
}

/**
 * Trust from the latest calibration record for this judge (fingerprint and run count) scored
 * under the CURRENT calibration rules. The record's stored `trusted` flag is never believed: trust
 * is recomputed from its saved raw verdicts against today's calibration cases, and only when the
 * raw file's sha256 equals the record's `rawSha256` and EVERY raw case carries a matching input
 * hash (a raw without hashes is diagnostic only). A record scored under older rules, or none at
 * all, is not evidence: untrusted with reason `calibration_outdated`.
 *
 * Threat model: same-user tampering with local scratch files is out of scope. The raw file's
 * timestamp and digest are copied into the committed baseline, so which calibration backs trust
 * is visible (and reviewable) in the PR diff.
 */
export function latestCalibration(paths: BenchPaths, judge: JudgeIdentity): CalibrationTrust {
  const untrusted = (
    reason: TrustReason,
    rawTs: string | null = null,
    rawSha256: string | null = null
  ): CalibrationTrust => ({ trusted: false, reason, rawTs, rawSha256 });
  const outdated = untrusted('calibration_outdated');
  const noRaw = untrusted('calibration_no_raw');
  for (const f of calibrationRecordFiles(paths)) {
    const record = readJsonInput(
      confinePath(paths.scratch, path.join(paths.outDir, f)),
      'calibration record'
    ) as {
      judgeFingerprint?: unknown;
      judgeRuns?: unknown;
      scoringVersion?: unknown;
      rawTs?: unknown;
      rawSha256?: unknown;
    };
    if (
      record.judgeFingerprint === judge.fingerprint &&
      record.judgeRuns === judge.runs &&
      record.scoringVersion === CALIBRATION_SCORING_VERSION
    ) {
      if (typeof record.rawTs !== 'string' || typeof record.rawSha256 !== 'string') return noRaw;
      const rawTs = record.rawTs;
      let digest: string;
      let saved: Map<string, CalibrationRawCase>;
      let cases: Array<CalibrationCase>;
      try {
        // One bounded read: the digest covers exactly the bytes that are parsed and replayed.
        const raw = readCalibrationRaw(paths, rawTs, judge);
        digest = raw.sha256;
        saved = raw.cases;
        cases = loadCalibration(paths.root);
      } catch {
        return noRaw;
      }
      if (digest !== record.rawSha256)
        return untrusted('calibration_raw_digest_mismatch', rawTs, digest);
      if ([...saved.values()].some((c) => c.inputHash === null))
        return untrusted('calibration_legacy_raw', rawTs, digest);
      let results: Array<CalibrationCaseResult>;
      try {
        results = replayCalibration(cases, saved);
      } catch {
        return untrusted('calibration_no_raw', rawTs, digest);
      }
      const runs = judge.runs === 2 ? 2 : 1;
      const trusted = trustVerdict(results, runs).trusted;
      return { trusted, reason: trusted ? null : 'calibration_failed', rawTs, rawSha256: digest };
    }
  }
  return outdated;
}

/** Writes a NEW text-free artifact under `outDir` (inside scratch, no links, never replacing). */
export function writeJson(paths: BenchPaths, name: string, value: unknown): string {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) throw new Error('invalid artifact name');
  // The path is checked before the directory is created.
  mkdirSync(confinePath(paths.scratch, paths.outDir), { recursive: true });
  const file = confinePath(paths.scratch, path.join(paths.outDir, name));
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  return path.relative(paths.root, file);
}

/** The committed baseline's one fixed path. */
export function baselinePath(root: string): string {
  return path.resolve(root, 'tests/eval/rag-bench/baseline.json');
}

/**
 * Writes the committed baseline at its FIXED repo path only. Confined from the REPO ROOT: every
 * path component from `root` down to baseline.json is lstat-ed and any link or junction refuses
 * (as does the temp file's path); the content goes to a new temp file in the same directory
 * ('wx'), then a rename replaces the baseline in one step.
 */
export function writeBaseline(root: string, value: unknown): string {
  const target = confinePath(root, baselinePath(root));
  const dir = path.dirname(target);
  try {
    lstatSync(dir);
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'ENOENT') throw error;
    throw new Error('path refused: the baseline directory is missing');
  }
  const temp = confinePath(
    root,
    path.join(dir, `.baseline.json.${process.pid}.${randomUUID()}.tmp`)
  );
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  try {
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return path.relative(root, target);
}

/**
 * The --debug-text step entries. EVERY step of EVERY run is checked against the seeded manifest
 * first (any mode, fresh or resumed): one foreign source throws `ForeignSourceInStep` before any
 * entry exists, so the caller writes nothing.
 */
export function debugTextEntries(
  runs: ReadonlyArray<Pick<QuestionRun, 'steps'>>,
  manifest: Parameters<typeof assertStepSourcesSeeded>[1]
) {
  for (const run of runs) assertStepSourcesSeeded(run.steps, manifest);
  return runs.flatMap((run) =>
    run.steps.map((s) => ({
      questionId: s.questionId,
      stepIndex: s.stepIndex,
      question: s.question,
      answer: s.outcome?.text ?? null,
      prompts: s.streamPrompts,
      queries: s.searches.map((q) => q.queryText),
    }))
  );
}

/** Writes a TEXT artifact: only under a policy that allows text. */
export function writeText(
  paths: BenchPaths,
  policy: TextPolicy,
  name: string,
  value: unknown
): string {
  return path.relative(
    paths.root,
    writeTextArtifact(policy, confinePath(paths.scratch, paths.outDir), name, value)
  );
}

/** The policy for text that never comes from the database (the fictional calibration cases). */
export function calibrationTextPolicy(input: {
  launched: boolean;
  ci: boolean;
  corpusSource: CorpusSource;
}): TextPolicy {
  return resolveTextPolicy({
    requested: true,
    launched: input.launched,
    ci: input.ci,
    corpusSource: input.corpusSource,
    foreignSources: 'no_database',
  });
}

/** A filesystem-safe timestamp (`2026-12-14T02-00-27-505Z`). */
export function stamp(now: Date = new Date()): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

/**
 * `chunkVectors` in batches that yield to the event loop. Reading ~8k cached vectors can take
 * over a minute on a loaded machine; done synchronously, the local gateway closes the idle
 * keep-alive socket unseen and the next request reuses it ("other side closed").
 */
export async function chunkVectorsYielding(
  inputs: ReturnType<typeof chunkInputs>,
  lookup: (input: string) => ArrayLike<number> | null
): Promise<ReturnType<typeof chunkVectors>> {
  const out: ReturnType<typeof chunkVectors> = [];
  for (let i = 0; i < inputs.length; i += 200) {
    out.push(...chunkVectors(inputs.slice(i, i + 200), lookup));
    await new Promise((resolve) => setImmediate(resolve));
  }
  return out;
}

/** A small worker pool; results keep input order. */
export async function pool<T, R>(
  items: ReadonlyArray<T>,
  size: number,
  work: (item: T) => Promise<R>
): Promise<Array<R>> {
  const out: Array<R> = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, lane));
  return out;
}
