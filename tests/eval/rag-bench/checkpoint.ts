import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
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

export class DebugTextRefused extends Error {
  constructor(reason: 'ci' | 'real_corpus') {
    super(
      reason === 'ci'
        ? '--debug-text is never allowed in CI.'
        : '--debug-text is refused for a real-note corpus: text checkpoints are fictional-data only.'
    );
    this.name = 'DebugTextRefused';
  }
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
  version: 1;
  ts: string;
  lockHash: string;
  /** Hash of the seeded ids and versions: a reseed between run and resume changes it. */
  manifestHash: string;
  judgeFingerprint: string;
  judgeRuns: number;
  debugText: boolean;
  corpusSource: CorpusSource;
  questionIds: Array<string>;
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

export function checkpointDir(outDir: string, ts: string): string {
  if (!/^[0-9TZ-]{10,40}$/.test(ts)) throw new Error('invalid checkpoint timestamp');
  return path.join(outDir, `checkpoint-${ts}`);
}

/** Opens a checkpoint: a new one (writes meta), or an existing one to append to on resume. */
export function openCheckpoint(outDir: string, meta: CheckpointMeta, resume = false): Checkpoint {
  const dir = checkpointDir(outDir, meta.ts);
  mkdirSync(dir, { recursive: true });
  if (!resume) writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  const questions = path.join(dir, 'questions.jsonl');
  const judges = path.join(dir, 'judge.jsonl');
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

function readLines<T>(file: string): Array<T> {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as T];
      } catch {
        // A line cut short by a kill is skipped; its work is redone.
        return [];
      }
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
  const metaFile = path.join(dir, 'meta.json');
  if (!existsSync(metaFile)) throw new Error(`no checkpoint at ${path.basename(dir)}`);
  const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as CheckpointMeta;
  const questions = new Map<string, Array<StepEvidence>>();
  for (const line of readLines<QuestionLine>(path.join(dir, 'questions.jsonl'))) {
    if (line.steps) questions.set(line.questionId, line.steps);
  }
  const judged = new Map<string, JudgeLine>();
  for (const line of readLines<JudgeLine>(path.join(dir, 'judge.jsonl'))) {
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
  if (meta.questionIds.join(',') !== current.questionIds.join(','))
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
  questions: ReadonlyArray<{ id: string; steps: { length: number } }>,
  loaded: Pick<LoadedCheckpoint, 'questions'>
): Array<string> {
  return questions
    .filter((question) => {
      const steps = loaded.questions.get(question.id);
      return (
        !steps || steps.length < question.steps.length || steps.some((s) => stepFailure(s) !== null)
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

/** A judge line still valid for this step: same answer, and the judge did not fail. */
export function reusableJudgement(
  line: JudgeLine | undefined,
  evidence: Pick<StepEvidence, 'outcome'>
): JudgeSummary | null {
  if (!line || line.summary.error !== null) return null;
  return line.answerHash === answerHash(evidence) ? line.summary : null;
}
