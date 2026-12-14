import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import {
  MAX_CHECKPOINT_BYTES,
  TS,
  confinePath,
  judgeLineSchema,
  metaSchema,
  questionLineSchema,
  readJsonChecked,
  readJsonInput,
  readJsonInputDigested,
  storedManifestSchema,
} from './checkpoint-schema';

export { confinePath, readJsonChecked, readJsonInput, readJsonInputDigested };
import { type JudgeVerdict, mergeRuns, postCheck, summarize } from './judge';
import type { JudgeInput } from './judge-prompt';
import type { SeedManifest } from './local-db';
import {
  judgeLineHeadSchema,
  judgeSummarySchema,
  project,
  textFreeQuestionLineSchema,
} from './outputs';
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

/**
 * The post-flight check: text (and a baseline) needs zero foreign sources AFTER the run too. A
 * non-zero count revokes `policy`, so every later text write through it refuses.
 */
export function confirmTextPolicy(policy: TextPolicy, foreignSourcesAfter: number): void {
  if (foreignSourcesAfter !== 0) policies.delete(policy);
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
  // A new artifact never replaces an existing file or link ('wx').
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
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
  /** `SCORING_VERSION` when written (absent: written before it existed). */
  scoringVersion?: number;
}

/**
 * Version of the STEP scoring rules (judge post-checks and report scoring) that stored judge
 * summaries were made under. A plain resume reuses stored summaries, so it refuses another version;
 * `--rescore` recomputes every summary from raw verdicts and may cross versions.
 * 3: review round 2 (S2 evidence, S3 context recall, S4 denominators, S5 legacy order).
 */
export const SCORING_VERSION = 3;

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

/** A step's retrieved and cited source ids (search rows and restrictions, answer sources, citations, refs). */
export function stepSourceIds(step: StepEvidence): Set<string> {
  const ids = new Set<string>();
  const add = (id: unknown) => {
    if (typeof id === 'string') ids.add(id.toLowerCase());
  };
  for (const search of step.searches ?? []) {
    for (const row of search.rows ?? []) add(row.sourceId);
    for (const id of search.sourceIds ?? []) add(id);
  }
  const outcome = step.outcome;
  if (outcome) {
    for (const s of outcome.sources ?? []) add(s.sourceId);
    for (const c of outcome.citations ?? []) add(c.sourceId);
    for (const r of outcome.bsbRefs ?? []) add(r.sourceId);
  }
  return ids;
}

/** Text from a source outside the seeded manifest: the run aborts and no text is written. */
export class ForeignSourceInStep extends Error {
  constructor() {
    super('run refused: a step retrieved or cited a source outside the seeded manifest.');
    this.name = 'ForeignSourceInStep';
  }
}

/** Throws unless every step's retrieved and cited source is in `manifest` (null refuses). */
export function assertStepSourcesSeeded(
  steps: ReadonlyArray<StepEvidence>,
  manifest: SeedManifest | null
): void {
  if (!manifest) throw new ForeignSourceInStep();
  const seeded = new Set([
    ...Object.values(manifest.notes).map((n) => n.id.toLowerCase()),
    ...Object.values(manifest.documents).map((d) => d.id.toLowerCase()),
  ]);
  for (const step of steps) {
    for (const id of stepSourceIds(step)) if (!seeded.has(id)) throw new ForeignSourceInStep();
  }
}

export interface Checkpoint {
  dir: string;
  meta: CheckpointMeta;
  appendQuestion: (questionId: string, steps: ReadonlyArray<StepEvidence>) => void;
  appendJudge: (line: JudgeLine) => void;
}

/** The checkpoint directory for `ts`; throws unless it lies inside `outDir` with no link on the way. */
export function checkpointDir(outDir: string, ts: string): string {
  if (!TS.test(ts)) throw new Error('invalid checkpoint timestamp');
  const dir = path.join(outDir, `checkpoint-${ts}`);
  confinePath(outDir, dir);
  return dir;
}

/**
 * Repairs a last line without its newline (a kill mid-append) so the next append starts on a fresh
 * line: a COMPLETE final JSON record is kept and gets its newline; a torn one is cut (its work is
 * redone).
 */
export function repairTornTail(file: string): void {
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  if (text.length === 0 || text.endsWith('\n')) return;
  const keep = text.lastIndexOf('\n') + 1;
  let complete = false;
  try {
    JSON.parse(text.slice(keep));
    complete = true;
  } catch {
    complete = false;
  }
  if (complete) {
    appendFileSync(file, '\n');
    return;
  }
  truncateSync(file, Buffer.byteLength(text.slice(0, keep), 'utf8'));
}

/**
 * Opens a checkpoint: a new one (writes meta and the seeded manifest), or an existing one to
 * append to on resume. A `debugText` meta needs a text policy that allows it (else it throws
 * before writing anything). The text decision is captured HERE and never re-read from `meta`;
 * each text append still re-checks the policy (a post-flight revocation refuses it).
 *
 * New files are created exclusively ('wx'): an existing file or link at a new checkpoint's path
 * refuses. A checkpoint opened without a manifest stores none and is legacy for resume.
 *
 * `manifest` is also the seeded set every TEXT append is checked against: a step that retrieved or
 * cited any source outside it throws `ForeignSourceInStep` before anything is written (a text
 * checkpoint opened without a manifest refuses every text append).
 */
export function openCheckpoint(
  outDir: string,
  meta: CheckpointMeta,
  resume = false,
  policy: TextPolicy = TEXT_FREE,
  manifest: SeedManifest | null = null
): Checkpoint {
  const textOn = meta.debugText === true;
  if (textOn) assertTextAllowed(policy);
  const frozen: CheckpointMeta = Object.freeze({ ...meta, questionIds: [...meta.questionIds] });
  const dir = checkpointDir(outDir, frozen.ts);
  mkdirSync(dir, { recursive: true });
  const metaFile = confinePath(outDir, path.join(dir, 'meta.json'));
  const questions = confinePath(outDir, path.join(dir, 'questions.jsonl'));
  const judges = confinePath(outDir, path.join(dir, 'judge.jsonl'));
  const manifestFile = confinePath(outDir, path.join(dir, 'manifest.json'));
  if (resume) {
    repairTornTail(questions);
    repairTornTail(judges);
  } else {
    // Strict projection: only the named meta fields are ever written.
    const projected = project(metaSchema, frozen, 'checkpoint meta');
    const stored = manifest ? project(storedManifestSchema, manifest, 'checkpoint manifest') : null;
    if (stored && manifestHash(stored) !== frozen.manifestHash)
      throw new Error('checkpoint manifest does not match the meta manifest hash');
    writeFileSync(metaFile, `${JSON.stringify(projected, null, 2)}\n`, { flag: 'wx' });
    if (stored) writeFileSync(manifestFile, `${JSON.stringify(stored, null, 2)}\n`, { flag: 'wx' });
    writeFileSync(questions, '', { flag: 'wx' });
    writeFileSync(judges, '', { flag: 'wx' });
  }
  return {
    dir,
    meta: frozen,
    appendQuestion: (questionId, steps) => {
      const errors = steps.map((s) => s.error);
      if (textOn) {
        assertTextAllowed(policy);
        assertStepSourcesSeeded(steps, manifest);
      }
      // Text-free unless debug text: then only the strict id/label projection is written.
      const line: QuestionLine = textOn
        ? { questionId, steps: [...steps], stepErrors: errors }
        : project(
            textFreeQuestionLineSchema,
            { questionId, steps: null, stepErrors: errors },
            'checkpoint question line'
          );
      // Re-checked before every append: no component may have become a link.
      appendFileSync(confinePath(outDir, questions), `${JSON.stringify(line)}\n`);
    },
    appendJudge: (line) => {
      // The text-free head is always the strict projection; `debug` (text) only with debug text.
      const { debug, ...head } = line;
      if (textOn && debug) assertTextAllowed(policy);
      const checked = project(judgeLineHeadSchema, head, 'checkpoint judge line');
      const stored: JudgeLine = {
        key: checked.key,
        answerHash: checked.answerHash,
        ...(checked.inputHash !== undefined ? { inputHash: checked.inputHash } : {}),
        summary: checked.summary,
        debug: textOn ? debug : null,
      };
      appendFileSync(confinePath(outDir, judges), `${JSON.stringify(stored)}\n`);
    },
  };
}

function readLines<T>(file: string, schema: z.ZodType<unknown>): Array<T> {
  if (!existsSync(file)) return [];
  if (statSync(file).size > MAX_CHECKPOINT_BYTES)
    throw new Error('input refused: a checkpoint file is too large');
  const lines = readFileSync(file, 'utf8').split('\n');
  return lines.flatMap((line, i) => {
    if (line.trim().length === 0) return [];
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // Only the LAST line may be torn (a kill mid-append): it is skipped and its work redone.
      if (i === lines.length - 1) return [];
      throw new Error('input refused: a checkpoint line is not valid JSON');
    }
    if (!schema.safeParse(value).success)
      throw new Error('input refused: a checkpoint line fails its schema');
    return [value as T];
  });
}

export interface LoadedCheckpoint {
  meta: CheckpointMeta;
  /** Finished questions with full evidence (debug-text checkpoints only); last line wins. */
  questions: Map<string, Array<StepEvidence>>;
  /** Judge lines by key; last line wins. */
  judged: Map<string, JudgeLine>;
  /** The seeded manifest stored with the checkpoint; null for a legacy checkpoint. */
  manifest: SeedManifest | null;
}

export function loadCheckpoint(outDir: string, ts: string): LoadedCheckpoint {
  const dir = checkpointDir(outDir, ts);
  const metaFile = confinePath(outDir, path.join(dir, 'meta.json'));
  if (!existsSync(metaFile))
    throw new Error(`input refused: no checkpoint at ${path.basename(dir)}`);
  const meta = readJsonChecked(metaFile, 'checkpoint meta.json', metaSchema) as CheckpointMeta;
  // The meta must be the requested checkpoint's own (not a copied or swapped file).
  if (meta.ts !== ts) throw new Error('input refused: checkpoint meta.json belongs to another run');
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
  const manifestFile = confinePath(outDir, path.join(dir, 'manifest.json'));
  let manifest: SeedManifest | null = null;
  if (existsSync(manifestFile)) {
    manifest = readJsonChecked(manifestFile, 'checkpoint manifest.json', storedManifestSchema);
    if (manifestHash(manifest) !== meta.manifestHash || manifest.lockHash !== meta.lockHash)
      throw new Error('input refused: checkpoint manifest.json does not match its meta');
  }
  return { meta, questions, judged, manifest };
}

export type CheckpointIncompatibility =
  | 'scoring_version_mismatch'
  | 'legacy_meta'
  | 'no_stored_manifest'
  | 'legacy_summary'
  | 'legacy_evidence';

/**
 * Why an ORDINARY resume cannot reuse this checkpoint's work (empty = compatible): another
 * scoring version (or none recorded), a v1 meta, no
 * stored manifest, a judge summary not in today's shape (or without its input hash), or search
 * evidence without call-start order (`seq`). Such a checkpoint is re-scored with `--rescore`.
 */
export function resumeIncompatibilities(
  loaded: Pick<LoadedCheckpoint, 'meta' | 'questions' | 'judged' | 'manifest'>
): Array<CheckpointIncompatibility> {
  const out: Array<CheckpointIncompatibility> = [];
  if (loaded.meta.version !== 2) out.push('legacy_meta');
  if (loaded.meta.scoringVersion !== SCORING_VERSION) out.push('scoring_version_mismatch');
  if (!loaded.manifest) out.push('no_stored_manifest');
  for (const line of loaded.judged.values()) {
    if (line.inputHash === undefined || !judgeSummarySchema.safeParse(line.summary).success) {
      out.push('legacy_summary');
      break;
    }
  }
  const steps = [...loaded.questions.values()].flat();
  if (steps.some((step) => step.searches.some((search) => typeof search.seq !== 'number')))
    out.push('legacy_evidence');
  return out;
}

/** The refusal for an incompatible checkpoint on an ordinary resume (before any work). */
export function incompatibleResumeMessage(
  reasons: ReadonlyArray<CheckpointIncompatibility>
): string {
  return `resume refused: incompatible checkpoint (${reasons.join(', ')}). Re-score it offline with --rescore${reasons.includes('no_stored_manifest') ? ' --recovered-manifest' : ''}.`;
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
 * Null when the line has no debug record, not every run's raw verdict was kept, or the stored
 * input is not provably the one judged: its recomputed hash must equal the line's recorded
 * `inputHash` (lines written before that field existed carry none) AND the current step's input
 * hash (re-derived from the stored evidence and today's question).
 */
export function rescoreJudgement(
  line: JudgeLine,
  meta: { questionId: string; stepIndex: number; type: string },
  judgeRuns: number,
  current: JudgeInput
): { summary: JudgeSummary; debug: JudgeDebugEntry } | null {
  const debug = line.debug;
  if (!debug || debug.runs.length !== judgeRuns) return null;
  const stored = judgeInputHash(debug.input);
  if (line.inputHash !== undefined && stored !== line.inputHash) return null;
  if (current === undefined || stored !== judgeInputHash(current)) return null;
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
