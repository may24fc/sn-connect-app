import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { type JudgeVerdict, mergeRuns, postCheck, summarize } from './judge';
import type { JudgeInput } from './judge-prompt';
import type { SeedManifest } from './local-db';
import type { JudgeSummary } from './report';
import { type StepEvidence, stepFailure } from './runner';

/**
 * Incremental checkpoints for a full bench run (after run 9 lost a whole run to one hung call):
 * each finished question and each judge result is appended as it completes, under
 * scratch/eval/rag-bench/checkpoint-<ts>/.
 *
 * Text rule: answer, source and prompt TEXT is written only with `--debug-text`. Without it the
 * checkpoint holds ids, labels, numbers and hashes only, and cannot be resumed (re-judging needs
 * the answer text).
 */

/**
 * Where the bench corpus comes from. This PR's corpus is fictional. PR B (real meeting notes)
 * MUST pass `'real'` for its corpus: `assertDebugTextAllowed` then refuses `--debug-text`, so no
 * real note text can ever reach a scratch file.
 */
export type CorpusSource = 'fictional' | 'real';

export type TextRefusal = 'ci' | 'real_corpus' | 'not_launched' | 'foreign_sources';

export class DebugTextRefused extends Error {
  constructor(
    readonly reason: TextRefusal,
    /** foreign_sources only: how many retrievable sources are not the bench's (a count only). */
    count = 0
  ) {
    super(
      reason === 'ci'
        ? '--debug-text is never allowed in CI.'
        : reason === 'real_corpus'
          ? '--debug-text is refused for a real-note corpus: text checkpoints are fictional-data only.'
          : reason === 'not_launched'
            ? 'Text output needs the --debug-text flag of `pnpm eval:rag:bench`; RAG_BENCH_DEBUG_TEXT alone never enables it.'
            : `Text output refused: ${count} eligible retrievable sources are not the bench's.`
    );
    this.name = 'DebugTextRefused';
  }
}

declare const TEXT_POLICY: unique symbol;
/** Whether this process may write text. Only `resolveTextPolicy` issues one. */
export interface TextPolicy {
  readonly allowed: boolean;
  readonly [TEXT_POLICY]: true;
}
const policies = new WeakSet<object>();
function issuePolicy(allowed: boolean): TextPolicy {
  const policy = Object.freeze({ allowed }) as TextPolicy;
  policies.add(policy);
  return policy;
}
/** The text-free policy (every writer's default). */
export const TEXT_FREE: TextPolicy = issuePolicy(false);

/**
 * The one place text output is decided. Text needs ALL of: the request, the launcher flag (a bare
 * RAG_BENCH_DEBUG_TEXT under direct vitest is refused), not CI, a fictional corpus, and (when the
 * text comes from the database) zero eligible retrievable sources outside the bench. Throws on a
 * refused request; a non-request gets `TEXT_FREE`.
 */
export function resolveTextPolicy(input: {
  requested: boolean;
  launched: boolean;
  ci: boolean;
  corpusSource: CorpusSource;
  /** Eligible retrievable notes + documents that are not the bench's; 'no_database' for text that
   * never comes from the database (the committed fictional calibration cases). */
  foreignSources: number | 'no_database';
}): TextPolicy {
  if (!input.requested) return TEXT_FREE;
  if (input.ci) throw new DebugTextRefused('ci');
  if (input.corpusSource !== 'fictional') throw new DebugTextRefused('real_corpus');
  if (!input.launched) throw new DebugTextRefused('not_launched');
  if (input.foreignSources !== 'no_database' && input.foreignSources !== 0)
    throw new DebugTextRefused('foreign_sources', input.foreignSources);
  return issuePolicy(true);
}

/** Throws unless `policy` was issued by `resolveTextPolicy` and allows text. */
export function assertTextAllowed(policy: unknown): asserts policy is TextPolicy {
  if (
    typeof policy !== 'object' ||
    policy === null ||
    !policies.has(policy) ||
    (policy as TextPolicy).allowed !== true
  ) {
    throw new DebugTextRefused('not_launched');
  }
}

/**
 * Resolves `target` (following links on every existing ancestor) and throws unless it lies strictly
 * inside `base` (also resolved). Returns the resolved path.
 */
export function confinePath(base: string, target: string): string {
  mkdirSync(base, { recursive: true });
  const realBase = realpathSync.native(base);
  let existing = path.resolve(target);
  const rest: Array<string> = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  const real = path.join(realpathSync.native(existing), ...rest);
  const rel = path.relative(realBase, real);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('path refused: outside the bench output directory');
  }
  return real;
}

/** Writes a TEXT artifact (debug step text, judge debug, calibration raws): policy-checked. */
export function writeTextArtifact(
  policy: TextPolicy,
  outDir: string,
  name: string,
  value: unknown
): string {
  assertTextAllowed(policy);
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) throw new Error('invalid artifact name');
  const file = confinePath(outDir, path.join(outDir, name));
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

/** Throws unless writing text is allowed: never in CI, never for a real-note corpus. */
export function assertDebugTextAllowed(input: {
  debugText: boolean;
  ci: boolean;
  corpusSource: CorpusSource;
}): void {
  if (!input.debugText) return;
  if (input.ci) throw new DebugTextRefused('ci');
  if (input.corpusSource !== 'fictional') throw new DebugTextRefused('real_corpus');
}

export interface CheckpointMeta {
  /** 1: run 11 and earlier (no question-set hash: resume checks each step's question text). */
  version: 1 | 2;
  ts: string;
  lockHash: string;
  /** Hash of the seeded ids and versions: a reseed between run and resume changes it. */
  manifestHash: string;
  judgeFingerprint: string;
  judgeRuns: number;
  debugText: boolean;
  corpusSource: CorpusSource;
  questionIds: Array<string>;
  /** v2: hash of the selected questions' full definitions. */
  questionSetHash?: string;
}

const TS = /^[0-9TZ-]{10,40}$/;
const HEX16 = /^[0-9a-f]{16}$/;

const metaSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    ts: z.string().regex(TS),
    lockHash: z.string().regex(/^[0-9a-f]{64}$/),
    manifestHash: z.string().regex(HEX16),
    judgeFingerprint: z.string().regex(HEX16),
    judgeRuns: z.union([z.literal(1), z.literal(2)]),
    debugText: z.boolean(),
    corpusSource: z.enum(['fictional', 'real']),
    questionIds: z.array(z.string().min(1).max(200)).max(2000),
    questionSetHash: z.string().regex(HEX16).optional(),
  })
  .strict()
  .refine((m) => m.version === 1 || m.questionSetHash !== undefined, 'v2 needs questionSetHash');

const bounded = (max: number) => z.string().max(max);
const numbers = (max: number) => z.array(z.number().finite()).max(max);
const evidenceSchema = z
  .object({
    questionId: bounded(200),
    stepIndex: z.number().int().min(0).max(20),
    question: bounded(4000),
    expect: z.enum(['answer', 'abstain', 'decline', 'catalog']),
    role: z.enum(['admin', 'employee']),
    // The production TurnOutcome: its core fields checked, the rest kept as stored (bounded size).
    outcome: z
      .object({
        status: z.enum(['complete', 'aborted', 'error', 'delegated']),
        text: bounded(200_000),
        sources: z
          .array(
            z
              .object({ n: z.number().int(), sourceId: bounded(100), title: bounded(1000) })
              .passthrough()
          )
          .max(200),
        valid: numbers(500),
        abstained: z.boolean(),
      })
      .passthrough()
      .nullable(),
    streamed: bounded(400_000),
    frameNumbers: numbers(500),
    searches: z
      .array(
        z
          .object({
            queryText: bounded(4000),
            sourceIds: z.array(bounded(100)).max(2000).nullable(),
            embedding: numbers(4096),
            rows: z.array(z.object({}).passthrough()).max(1000),
          })
          .passthrough()
      )
      .max(100),
    streamPrompts: z
      .array(z.object({ systemPrompt: bounded(400_000), user: bounded(400_000) }).strict())
      .max(50),
    mapCalls: z
      .array(z.object({ input: bounded(400_000), output: bounded(100_000) }).strict())
      .max(200),
    intentCalls: z.number().int().min(0).max(100),
    plannerCalls: z.number().int().min(0).max(100),
    timings: z.record(numbers(1000)),
    error: bounded(100).nullable(),
  })
  .passthrough();

const questionLineSchema = z
  .object({
    questionId: bounded(200),
    steps: z.array(evidenceSchema).max(20).nullable(),
    stepErrors: z.array(bounded(100).nullable()).max(20),
  })
  .strict();

const judgeLineSchema = z
  .object({
    key: z.string().regex(/^[^#\s]{1,200}#\d{1,2}$/),
    answerHash: z.string().regex(HEX16),
    inputHash: z.string().regex(HEX16).optional(),
    summary: z.object({ error: bounded(100).nullable() }).passthrough(),
    debug: z
      .object({
        questionId: bounded(200),
        stepIndex: z.number().int().min(0).max(20),
        type: bounded(100),
        input: z
          .object({
            question: bounded(4000),
            answer: bounded(200_000),
            sources: z
              .array(
                z.object({ n: z.number().int(), title: bounded(1000), text: bounded(400_000) })
              )
              .max(200),
            requiredFacts: z.array(bounded(2000)).max(50),
            expect: z.enum(['answer', 'abstain', 'decline', 'catalog']),
          })
          .strict(),
        error: bounded(100).nullable(),
        runs: z.array(z.object({ raw: z.object({}).passthrough() }).passthrough()).max(2),
      })
      .passthrough()
      .nullable(),
  })
  .strict();

/** Hash of the selected questions' full definitions (any edit changes it). */
export function questionSetHash(questions: ReadonlyArray<unknown>): string {
  return createHash('sha256').update(JSON.stringify(questions)).digest('hex').slice(0, 16);
}

/** Hash of the effective judge input (what the judge model is shown, plus the expected outcome). */
export function judgeInputHash(input: JudgeInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.question,
        input.answer,
        input.sources.map((s) => [s.n, s.title, s.text]),
        input.requiredFacts,
        input.expect,
      ])
    )
    .digest('hex')
    .slice(0, 16);
}

/** Text-free line per finished question; `steps` carries full evidence only with debug text. */
interface QuestionLine {
  questionId: string;
  steps: Array<StepEvidence> | null;
  stepErrors: Array<string | null>;
}

/** One judge result; `debug` (input and raw verdicts, i.e. text) only with debug text. */
export interface JudgeLine {
  key: string;
  /** Hash of the judged answer and its source ids: a re-answered step invalidates the line. */
  answerHash: string;
  /** `judgeInputHash` of the input judged (newer lines; older ones carry it in `debug.input`). */
  inputHash?: string;
  summary: JudgeSummary;
  debug: JudgeDebugEntry | null;
}

export interface JudgeDebugClaim {
  text: string;
  kind: 'content' | 'absence';
  markers: Array<number>;
  evidenceSource: number | null;
  evidenceQuote: string;
  rawVerdict: string;
  checkedVerdict: string | null;
  /** postCheck took credit: the quote was not in the source it had to come from. */
  quoteDowngraded: boolean;
  /** postCheck took credit: the quote came from a title that does not cover the claim (F1). */
  titleOnly?: boolean;
  uncitedFactual: boolean;
}

export interface JudgeDebugEntry {
  questionId: string;
  stepIndex: number;
  type: string;
  input: JudgeInput;
  error: string | null;
  runs: Array<{ raw: JudgeVerdict; claims: Array<JudgeDebugClaim> }>;
}

export function manifestHash(manifest: SeedManifest): string {
  const notes = Object.entries(manifest.notes)
    .map(([key, n]) => `${key}|${n.id}|${n.version}|${n.revision}`)
    .sort();
  const docs = Object.entries(manifest.documents)
    .map(([key, d]) => `${key}|${d.id}`)
    .sort();
  return createHash('sha256')
    .update(JSON.stringify([notes, docs]))
    .digest('hex')
    .slice(0, 16);
}

export function judgeKey(questionId: string, stepIndex: number): string {
  return `${questionId}#${stepIndex}`;
}

/** Hash of what the judge saw for a step (text never leaves this function). */
export function answerHash(evidence: Pick<StepEvidence, 'outcome'>): string {
  const outcome = evidence.outcome;
  return createHash('sha256')
    .update(
      JSON.stringify([
        outcome?.text ?? null,
        (outcome?.sources ?? []).map((s) => [s.n, s.sourceId]),
      ])
    )
    .digest('hex')
    .slice(0, 16);
}

/** The per-claim debug table for one judged step (debug text only). */
export function judgeDebugEntry(
  meta: { questionId: string; stepIndex: number; type: string },
  input: JudgeInput,
  raws: ReadonlyArray<JudgeVerdict>,
  error: string | null
): JudgeDebugEntry {
  return {
    ...meta,
    input,
    error,
    runs: raws.map((raw) => {
      const checked = postCheck(raw, input);
      return {
        raw,
        claims: raw.claims.map((claim, i) => {
          const after = checked.claims[i];
          return {
            text: claim.text,
            kind: claim.kind,
            markers: claim.markers,
            evidenceSource: claim.evidenceSource,
            evidenceQuote: claim.evidenceQuote,
            rawVerdict: claim.verdict,
            checkedVerdict: after?.verdict ?? null,
            quoteDowngraded: after?.evidenceCheck === 'quote_mismatch',
            titleOnly: after?.evidenceCheck === 'title_only',
            uncitedFactual:
              (after?.verdict ?? claim.verdict) !== 'not_factual' &&
              (after?.markers.length ?? claim.markers.length) === 0,
          };
        }),
      };
    }),
  };
}

export interface Checkpoint {
  dir: string;
  meta: CheckpointMeta;
  appendQuestion: (questionId: string, steps: ReadonlyArray<StepEvidence>) => void;
  appendJudge: (line: JudgeLine) => void;
}

/** The checkpoint directory for `ts`; throws unless it resolves (links followed) inside `outDir`. */
export function checkpointDir(outDir: string, ts: string): string {
  if (!TS.test(ts)) throw new Error('invalid checkpoint timestamp');
  const dir = path.join(outDir, `checkpoint-${ts}`);
  confinePath(outDir, dir);
  return dir;
}

/**
 * Cuts a torn last line (a kill mid-append) so the next append starts on a fresh line: the cut
 * line's work is redone.
 */
export function repairTornTail(file: string): void {
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  if (text.length === 0 || text.endsWith('\n')) return;
  const keep = text.lastIndexOf('\n') + 1;
  truncateSync(file, Buffer.byteLength(text.slice(0, keep), 'utf8'));
}

/**
 * Opens a checkpoint: a new one (writes meta), or an existing one to append to on resume. A
 * `debugText` meta needs a text policy that allows it (else it throws before writing anything).
 */
export function openCheckpoint(
  outDir: string,
  meta: CheckpointMeta,
  resume = false,
  policy: TextPolicy = TEXT_FREE
): Checkpoint {
  if (meta.debugText) assertTextAllowed(policy);
  const dir = checkpointDir(outDir, meta.ts);
  mkdirSync(dir, { recursive: true });
  const questions = confinePath(outDir, path.join(dir, 'questions.jsonl'));
  const judges = confinePath(outDir, path.join(dir, 'judge.jsonl'));
  if (resume) {
    repairTornTail(questions);
    repairTornTail(judges);
  } else {
    writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  }
  return {
    dir,
    meta,
    appendQuestion: (questionId, steps) => {
      const line: QuestionLine = {
        questionId,
        steps: meta.debugText ? [...steps] : null,
        stepErrors: steps.map((s) => s.error),
      };
      appendFileSync(questions, `${JSON.stringify(line)}\n`);
    },
    appendJudge: (line) => {
      const stored: JudgeLine = meta.debugText ? line : { ...line, debug: null };
      appendFileSync(judges, `${JSON.stringify(stored)}\n`);
    },
  };
}

/** Max bytes of one checkpoint file read back (a bound, not an expected size). */
const MAX_CHECKPOINT_BYTES = 1_000_000_000;

function readLines<T>(file: string, schema: z.ZodType<unknown>): Array<T> {
  if (!existsSync(file)) return [];
  if (statSync(file).size > MAX_CHECKPOINT_BYTES) throw new Error('checkpoint file too large');
  const lines = readFileSync(file, 'utf8').split('\n');
  return lines.flatMap((line, i) => {
    if (line.trim().length === 0) return [];
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // Only the LAST line may be torn (a kill mid-append): it is skipped and its work redone.
      if (i === lines.length - 1) return [];
      throw new Error('checkpoint refused: a line is not valid JSON');
    }
    if (!schema.safeParse(value).success)
      throw new Error('checkpoint refused: a line fails its schema');
    return [value as T];
  });
}

export interface LoadedCheckpoint {
  meta: CheckpointMeta;
  /** Finished questions with full evidence (debug-text checkpoints only); last line wins. */
  questions: Map<string, Array<StepEvidence>>;
  /** Judge lines by key; last line wins. */
  judged: Map<string, JudgeLine>;
}

export function loadCheckpoint(outDir: string, ts: string): LoadedCheckpoint {
  const dir = checkpointDir(outDir, ts);
  const metaFile = confinePath(outDir, path.join(dir, 'meta.json'));
  if (!existsSync(metaFile)) throw new Error(`no checkpoint at ${path.basename(dir)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(metaFile, 'utf8'));
  } catch {
    throw new Error('checkpoint refused: meta.json is not valid JSON');
  }
  const checked = metaSchema.safeParse(parsed);
  if (!checked.success) throw new Error('checkpoint refused: meta.json fails its schema');
  const meta = checked.data as CheckpointMeta;
  // The meta must be the requested checkpoint's own (not a copied or swapped file).
  if (meta.ts !== ts) throw new Error('checkpoint refused: meta.json belongs to another run');
  const questions = new Map<string, Array<StepEvidence>>();
  const questionFile = confinePath(outDir, path.join(dir, 'questions.jsonl'));
  for (const line of readLines<QuestionLine>(questionFile, questionLineSchema)) {
    if (line.steps) questions.set(line.questionId, line.steps);
  }
  const judged = new Map<string, JudgeLine>();
  const judgeFile = confinePath(outDir, path.join(dir, 'judge.jsonl'));
  for (const line of readLines<JudgeLine>(judgeFile, judgeLineSchema)) {
    judged.set(line.key, line);
  }
  return { meta, questions, judged };
}

/**
 * Why a checkpoint cannot be resumed here (empty = resumable): it must hold text, and match the
 * corpus lock, the seeded manifest, the judge fingerprint, the judge run count and the question
 * set.
 */
export function resumeRefusals(
  meta: CheckpointMeta,
  current: {
    lockHash: string;
    manifestHash: string;
    judgeFingerprint: string;
    judgeRuns: number;
    corpusSource: CorpusSource;
    questionIds: ReadonlyArray<string>;
    questionSetHash: string;
  }
): Array<string> {
  const out: Array<string> = [];
  if (!meta.debugText) out.push('checkpoint_has_no_text');
  if (meta.corpusSource !== 'fictional' || current.corpusSource !== 'fictional')
    out.push('not_fictional_corpus');
  if (meta.lockHash !== current.lockHash) out.push('lock_hash_mismatch');
  if (meta.manifestHash !== current.manifestHash) out.push('manifest_mismatch');
  if (meta.judgeFingerprint !== current.judgeFingerprint) out.push('judge_fingerprint_mismatch');
  if (meta.judgeRuns !== current.judgeRuns) out.push('judge_runs_mismatch');
  if (
    meta.questionIds.join(',') !== current.questionIds.join(',') ||
    (meta.questionSetHash !== undefined && meta.questionSetHash !== current.questionSetHash)
  )
    out.push('question_set_mismatch');
  return out;
}

/** A human message for a refused resume. */
export function resumeRefusalMessage(refusals: ReadonlyArray<string>): string {
  const hint = refusals.includes('checkpoint_has_no_text')
    ? ' Resume needs a checkpoint written with --debug-text (re-judging needs the answer text).'
    : '';
  return `resume refused: ${refusals.join(', ')}.${hint}`;
}

/**
 * Questions to (re)answer on resume: never reuse a failed turn. A question is re-run when it has
 * no line, any step without a terminal success (`stepFailure`: thrown, no result, or a failure
 * status), or fewer recorded steps than it expects.
 */
export function questionsToRun(
  questions: ReadonlyArray<{ id: string; steps: ReadonlyArray<{ question: string }> }>,
  loaded: Pick<LoadedCheckpoint, 'questions'>
): Array<string> {
  return questions
    .filter((question) => {
      const steps = loaded.questions.get(question.id);
      return (
        !steps ||
        steps.length < question.steps.length ||
        steps.some((s) => stepFailure(s) !== null) ||
        // Stored evidence answers the question text it was asked with: an edited step re-runs.
        question.steps.some((step, i) => steps[i]?.question !== step.question)
      );
    })
    .map((question) => question.id);
}

/**
 * Re-derives a reusable judge line from its stored raw verdicts with the CURRENT post-checks (no
 * model call): how a post-check fix (e.g. quote normalization) is applied to a finished run.
 * Null when the line has no debug record or not every run's raw verdict was kept.
 */
export function rescoreJudgement(
  line: JudgeLine,
  meta: { questionId: string; stepIndex: number; type: string },
  judgeRuns: number
): { summary: JudgeSummary; debug: JudgeDebugEntry } | null {
  const debug = line.debug;
  if (!debug || debug.runs.length !== judgeRuns) return null;
  const merged = mergeRuns(
    debug.runs.map((run) => ({ ok: true as const, verdict: postCheck(run.raw, debug.input) })),
    debug.input.expect
  );
  return {
    summary: summarize(merged),
    debug: judgeDebugEntry(
      meta,
      debug.input,
      debug.runs.map((run) => run.raw),
      null
    ),
  };
}

/** The effective input hash a judge line was judged with, if it records one. */
export function lineInputHash(line: JudgeLine): string | null {
  return line.inputHash ?? (line.debug ? judgeInputHash(line.debug.input) : null);
}

/**
 * A judge line still valid for this step: same answer, the same effective judge input (question,
 * answer, sources, required facts, expected outcome), and the judge did not fail.
 */
export function reusableJudgement(
  line: JudgeLine | undefined,
  evidence: Pick<StepEvidence, 'outcome'>,
  input: JudgeInput
): JudgeSummary | null {
  if (!line || line.summary.error !== null) return null;
  if (line.answerHash !== answerHash(evidence)) return null;
  return lineInputHash(line) === judgeInputHash(input) ? line.summary : null;
}

/** The judge input for a step's outcome (shared by the live judge and resume checks). */
export function judgeInputFor(
  step: {
    question: string;
    requiredFacts: ReadonlyArray<{ claim: string }>;
    expect: JudgeInput['expect'];
  },
  outcome: { text: string; sources: ReadonlyArray<{ n: number; title: string; text: string }> }
): JudgeInput {
  return {
    question: step.question,
    answer: outcome.text,
    sources: outcome.sources.map((source) => ({
      n: source.n,
      title: source.title,
      text: source.text,
    })),
    requiredFacts: step.requiredFacts.map((f) => f.claim),
    expect: step.expect,
  };
}
