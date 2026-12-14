import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  type CorpusSource,
  type TextPolicy,
  confinePath,
  readJsonChecked,
  readJsonInput,
  resolveTextPolicy,
  writeTextArtifact,
} from './checkpoint';
import {
  CALIBRATION_SCORING_VERSION,
  type CalibrationCase,
  type CalibrationRawRun,
  judgeVerdictSchema,
} from './judge';
import { type chunkInputs, chunkVectors } from './runner';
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

export function loadCalibration(root: string): Array<CalibrationCase> {
  const raw = readJsonInput(
    path.resolve(root, 'tests/eval/rag-bench/calibration.json'),
    'calibration.json'
  ) as { cases: Array<CalibrationCase> };
  return raw.cases;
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
            runs: z
              .array(
                z.union([
                  z.object({ raw: judgeVerdictSchema }).strict(),
                  z.object({ error: z.string().max(100) }).strict(),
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

/** A saved calibration raw file; refuses one made by another judge or run count. */
export function loadCalibrationRaw(
  paths: BenchPaths,
  ts: string,
  judge: JudgeIdentity
): Map<string, Array<CalibrationRawRun>> {
  if (!/^[0-9TZ-]{10,40}$/.test(ts)) throw new Error('invalid calibration timestamp');
  const file = confinePath(paths.scratch, path.join(paths.outDir, `calibration-raw-${ts}.json`));
  const raw = readJsonChecked(file, 'calibration raw file', calibrationRawSchema) as {
    judgeFingerprint: string;
    judgeRuns: number;
    cases: Array<{ id: string; runs: Array<CalibrationRawRun> }>;
  };
  if (raw.judgeFingerprint !== judge.fingerprint || raw.judgeRuns !== judge.runs)
    throw new Error('calibration raw file was made by another judge or run count');
  return new Map(raw.cases.map((c) => [c.id, c.runs]));
}

export interface CalibrationTrust {
  trusted: boolean;
  /** `calibration_outdated` (no current-rules record) or `calibration_failed`; null when trusted. */
  reason: string | null;
}

/**
 * Trust from the latest calibration record for this judge (fingerprint and run count) scored
 * under the CURRENT calibration rules. A record scored under older rules, or none at all, is not
 * evidence: untrusted with reason `calibration_outdated`.
 */
export function latestCalibration(paths: BenchPaths, judge: JudgeIdentity): CalibrationTrust {
  const outdated = { trusted: false, reason: 'calibration_outdated' };
  if (!existsSync(paths.outDir)) return outdated;
  const files = readdirSync(paths.outDir)
    // Calibration records only (calibration-<ts>.json), never the raw-verdict files.
    .filter((f) => /^calibration-\d[0-9TZ-]*\.json$/.test(f))
    .sort()
    .reverse();
  for (const f of files) {
    const record = readJsonInput(
      confinePath(paths.scratch, path.join(paths.outDir, f)),
      'calibration record'
    ) as {
      judgeFingerprint?: unknown;
      judgeRuns?: unknown;
      scoringVersion?: unknown;
      verdict?: { trusted?: unknown };
    };
    if (
      record.judgeFingerprint === judge.fingerprint &&
      record.judgeRuns === judge.runs &&
      record.scoringVersion === CALIBRATION_SCORING_VERSION
    ) {
      const trusted = record.verdict?.trusted === true;
      return { trusted, reason: trusted ? null : 'calibration_failed' };
    }
  }
  return outdated;
}

/** Writes a TEXT-FREE artifact under `outDir` (links resolved, confined to scratch). */
export function writeJson(paths: BenchPaths, name: string, value: unknown): string {
  mkdirSync(paths.outDir, { recursive: true });
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) throw new Error('invalid artifact name');
  const file = confinePath(
    paths.scratch,
    path.join(confinePath(paths.scratch, paths.outDir), name)
  );
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return path.relative(paths.root, file);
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
