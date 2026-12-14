import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chunkBsbNote, embeddingInput } from '@/lib/ai/rag/bsb-chunks';
import { fastIntentCall, fastMapCall, fastPlannerCall } from '@/lib/ai/rag/generate';
import { openAiEmbed } from '@/lib/ai/rag/turn';
import { chunkDocument, embedTexts, streamCompletion } from '@hr-portal/ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type Checkpoint,
  type CorpusSource,
  type JudgeDebugEntry,
  type LoadedCheckpoint,
  type TextPolicy,
  answerHash,
  confinePath,
  judgeDebugEntry,
  judgeInputFor,
  judgeInputHash,
  judgeKey,
  loadCheckpoint,
  manifestHash,
  openCheckpoint,
  questionSetHash,
  questionsToRun,
  readJsonChecked,
  readJsonInput,
  rescoreJudgement,
  resolveTextPolicy,
  resumeRefusalMessage,
  resumeRefusals,
  reusableJudgement,
  writeTextArtifact,
} from './checkpoint';
import { corpusLock, generateCorpus } from './corpus/generate';
import {
  WALL_CLOCK_MS,
  WRITE_RESERVE_MS,
  createWallClock,
  poolUntil,
  withDeadline,
} from './deadline';
import { createEmbedCache } from './embed-cache';
import { estimate, formatEstimate } from './estimate';
import {
  CALIBRATION_SCORING_VERSION,
  type CalibrationCase,
  type CalibrationCaseResult,
  type CalibrationRawRun,
  type JudgeResult,
  type JudgeVerdict,
  calibrationInput,
  judge,
  judgeFingerprint,
  judgeModel,
  judgeRun,
  judgeVerdictSchema,
  mergeRuns,
  rescoreCalibrationCase,
  scoreCalibrationCase,
  summarize,
  trustVerdict,
} from './judge';
import { connectLocal, foreignEligibleSources, isCi, loadManifest, reset, seed } from './local-db';
import { baselineSchema, calibrationRecordSchema, project, runReportSchema } from './outputs';
import { OPENAI_PINNED_BASE_URL, assertPinnedEndpoint, pinned } from './provider';
import {
  type JudgeSummary,
  assertTextFree,
  baselineRefusals,
  buildReport,
  scoreStep,
  toBaseline,
} from './report';
import {
  type BenchModels,
  type QuestionRun,
  chunkInputs,
  chunkVectors,
  judgeDue,
  runQuestions,
} from './runner';
import type { QuestionFile } from './types';

/**
 * The rag-bench entry (`pnpm eval:rag:bench -- <flags>`, see scripts/ai/eval-rag-bench.mjs). Never
 * part of `pnpm test`: the file name doesn't match *.test.ts, and the live eval launcher filters to
 * tests/eval/unified-rag. Modes come from RAG_BENCH_MODE, set only by the launcher.
 *
 * Outputs: scores only, to scratch/eval/rag-bench/ (ids, enums, numbers). `--debug-text` (refused
 * in CI) also writes the step text (fictional corpus) to a separate debug file.
 */

const ROOT = process.cwd();
const SCRATCH = path.resolve(ROOT, 'scratch');
const OUT_DIR = path.resolve(SCRATCH, 'eval/rag-bench');
const mode = process.env.RAG_BENCH_MODE ?? 'estimate';
const offline = process.env.RAG_BENCH_OFFLINE === '1';
const debugText = process.env.RAG_BENCH_DEBUG_TEXT === '1';
/** Set only by scripts/ai/eval-rag-bench.mjs: text output needs it (direct vitest never gets text). */
const launched = process.env.RAG_BENCH_LAUNCHED === '1';
const judgeRuns = Number(process.env.RAG_BENCH_JUDGE_RUNS ?? '1') === 2 ? 2 : 1;
/** `--limit=N`: the first N questions only (a smoke run). */
const limit = Number(process.env.RAG_BENCH_LIMIT ?? '0');
const updateBaseline = process.env.RAG_BENCH_UPDATE_BASELINE === '1';
const resumeTs = process.env.RAG_BENCH_RESUME ?? '';
/** With --resume: recompute reused judgements from their raw verdicts (no model calls). */
const rescore = process.env.RAG_BENCH_RESCORE === '1';
const wallClockMs = (() => {
  const raw = Number(process.env.RAG_BENCH_WALL_MS ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : WALL_CLOCK_MS;
})();
/**
 * This PR's bench corpus is fictional. PR B (real meeting notes) must set its corpus source to
 * 'real', which makes `assertDebugTextAllowed` refuse --debug-text and `resumeRefusals` refuse
 * every resume.
 */
const BENCH_CORPUS_SOURCE: CorpusSource = 'fictional';

function loadQuestions(): QuestionFile {
  return readJsonInput(
    path.resolve(ROOT, 'tests/eval/rag-bench/questions.json'),
    'questions.json'
  ) as QuestionFile;
}

function lockHash(): string {
  return readJsonChecked(
    path.resolve(ROOT, 'tests/eval/rag-bench/corpus.lock.json'),
    'corpus.lock.json',
    z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }).passthrough()
  ).sha256;
}

function cache() {
  return createEmbedCache({
    root: ROOT,
    offline,
    backends: {
      batch: (texts, options) =>
        pinned(embedTexts)(texts, {
          baseURL: OPENAI_PINNED_BASE_URL,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.gate ? { gate: options.gate } : {}),
        }),
      query: pinned(openAiEmbed),
    },
  });
}

/** Writes a TEXT-FREE artifact under scratch/eval/rag-bench (links resolved, confined). */
function writeJson(name: string, value: unknown): string {
  mkdirSync(OUT_DIR, { recursive: true });
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) throw new Error('invalid artifact name');
  const file = confinePath(SCRATCH, path.join(confinePath(SCRATCH, OUT_DIR), name));
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return path.relative(ROOT, file);
}

/** Writes a TEXT artifact: only under a policy that allows text. */
function writeText(policy: TextPolicy, name: string, value: unknown): string {
  return path.relative(ROOT, writeTextArtifact(policy, confinePath(SCRATCH, OUT_DIR), name, value));
}

/** The policy for text that never comes from the database (the fictional calibration cases). */
function calibrationTextPolicy(): TextPolicy {
  return resolveTextPolicy({
    requested: true,
    launched,
    ci: isCi(),
    corpusSource: BENCH_CORPUS_SOURCE,
    foreignSources: 'no_database',
  });
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

/**
 * `chunkVectors` in batches that yield to the event loop. Reading ~8k cached vectors can take
 * over a minute on a loaded machine; done synchronously, the local gateway closes the idle
 * keep-alive socket unseen and the next request reuses it ("other side closed").
 */
async function chunkVectorsYielding(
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

describe('rag-bench', () => {
  it(`runs (${mode})`, async () => {
    // The wall-clock guard counts setup too: no new work starts after it expires.
    // The work budget ends a write reserve before the wall clock, so outputs are always written.
    const clock = createWallClock(
      wallClockMs,
      Date.now,
      Math.min(WRITE_RESERVE_MS, Math.floor(wallClockMs / 10))
    );
    /** Setup work under the remaining budget (a stalled setup ends as `deadline: setup`). */
    const setup = <T>(work: () => Promise<T>): Promise<T> =>
      withDeadline(clock.remainingMs(), 'setup', () => work());
    // Text is written only with --debug-text from the launcher: never in CI, never for a
    // real-note corpus, and (checked again once the database is read) never with foreign sources.
    resolveTextPolicy({
      requested: debugText,
      launched,
      ci: isCi(),
      corpusSource: BENCH_CORPUS_SOURCE,
      foreignSources: 'no_database',
    });
    const corpus = generateCorpus();
    const lock = corpusLock(corpus);
    const committed = lockHash();
    // The committed lock must match the generator (criterion 1); a mismatch means refresh both.
    expect(lock.sha256).toBe(committed);
    const file = loadQuestions();
    const questions = limit > 0 ? file.questions.slice(0, limit) : file.questions;
    // The official OpenAI endpoint only (no OPENAI_BASE_URL or similar override).
    if (mode !== 'estimate') assertPinnedEndpoint();

    if (mode === 'estimate') {
      const embeddings = cache();
      const indexInputs = [
        ...corpus.notes.flatMap((note) =>
          chunkBsbNote(note.text).map((chunk) => ({
            source: note.key,
            input: embeddingInput(note.title, note.modifiedAt, chunk),
          }))
        ),
        ...corpus.documents.flatMap((doc) =>
          chunkDocument({
            id: doc.key,
            content: doc.text,
            sourceType: 'manual',
            title: doc.title,
          }).chunks.map((chunk) => ({ source: doc.key, input: chunk.content }))
        ),
      ].map((i) => ({ ...i, cached: embeddings.get(i.input) !== null }));
      const which = (process.env.RAG_BENCH_ESTIMATE_FOR ?? 'all').split(',');
      for (const m of ['seed', 'retrieval', 'full', 'calibrate'] as const) {
        if (!(which.includes('all') || which.includes(m))) continue;
        console.log(
          formatEstimate(
            estimate({
              mode: m,
              corpus,
              questions,
              indexInputs,
              calibrationCases: calibrationCount(),
              judgeRuns,
            })
          )
        );
      }
      return;
    }

    if (mode === 'calibrate') {
      const cases = loadCalibration();
      let results: Array<CalibrationCaseResult>;
      const ts = stamp();
      if (resumeTs) {
        // Offline re-score of a saved calibration run with today's scoring: no model calls.
        const saved = loadCalibrationRaw(resumeTs);
        results = cases.map((testCase) => {
          const runs = saved.get(testCase.id);
          if (!runs) throw new Error('calibration raw file does not cover every case');
          return rescoreCalibrationCase(testCase, runs);
        });
      } else {
        if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not set');
        const raws: Array<{ id: string; runs: Array<CalibrationRawRun> }> = [];
        results = await pool(cases, 4, async (testCase) => {
          const input = calibrationInput(testCase);
          const runs: Array<CalibrationRawRun> = [];
          const outcomes: Array<JudgeResult> = [];
          for (let i = 0; i < judgeRuns; i += 1) {
            const kept: Array<JudgeVerdict> = [];
            const result = await judgeRun(input, { onRaw: (value) => kept.push(value) });
            outcomes.push(result);
            const raw = kept[0];
            runs.push(
              raw && result.ok
                ? { raw }
                : { error: result.ok ? 'judge_error:no_run' : result.error }
            );
          }
          raws.push({ id: testCase.id, runs });
          return scoreCalibrationCase(testCase, mergeRuns(outcomes, input.expect));
        });
        // Raw verdicts of the FICTIONAL calibration cases, so scoring changes re-score offline.
        console.log(
          `Calibration raw verdicts written to ${writeText(
            calibrationTextPolicy(),
            `calibration-raw-${ts}.json`,
            {
              judgeFingerprint: judgeFingerprint(),
              judgeRuns,
              cases: raws,
            }
          )}`
        );
      }
      const verdict = trustVerdict(results);
      const record = {
        ranAt: new Date().toISOString(),
        judgeModel: judgeModel(),
        judgeFingerprint: judgeFingerprint(),
        judgeRuns,
        scoringVersion: CALIBRATION_SCORING_VERSION,
        verdict,
        // Ids, labels and counts only.
        cases: results,
      };
      console.log(
        `Calibration written to ${writeJson(
          `calibration-${ts}.json`,
          project(calibrationRecordSchema, record, 'calibration record')
        )}`
      );
      console.log(JSON.stringify(verdict, null, 2));
      expect(verdict.failedBars, 'judge untrusted').toEqual([]);
      return;
    }

    if (isCi()) throw new Error('rag-bench never runs against a database in CI.');
    const db = await connectLocal(ROOT);

    if (mode === 'reset') {
      const removed = await reset(db.admin);
      console.log(
        `rag-bench reset: removed ${removed.notes} notes and ${removed.documents} documents.`
      );
      return;
    }

    if (mode === 'seed') {
      const embeddings = cache();
      const result = await seed(db.admin, corpus, committed, embeddings.batch, (done, total) => {
        if (done % 50 === 0 || done === total) console.log(`  indexed ${done}/${total}`);
      });
      console.log(
        JSON.stringify(
          {
            inserted: result.inserted,
            removedStale: result.removedStale,
            outcomes: result.outcomes,
            documentsInserted: result.documentsInserted,
            embeddings: embeddings.stats,
          },
          null,
          2
        )
      );
      console.warn(
        'REMINDER: bench notes are visible to every worktree using this local database. Run `pnpm eval:rag:bench -- --reset` when the bench session is finished.'
      );
      expect(result.outcomes.error ?? 0).toBe(0);
      return;
    }

    if (mode !== 'retrieval' && mode !== 'full') throw new Error(`unknown mode ${mode}`);
    if (mode === 'full' && !process.env.OPENAI_API_KEY)
      throw new Error('OPENAI_API_KEY is not set');
    if (resumeTs && mode !== 'full') throw new Error('--resume applies to a full run only.');
    if (rescore && !resumeTs) throw new Error('--rescore needs --resume=<ts>.');
    if (resumeTs && !debugText)
      throw new Error('--resume needs --debug-text (re-judging needs the answer text).');
    const manifest = await setup(() => loadManifest(db.admin, corpus, committed));
    // Every eligible retrievable source must be the bench's before any text is captured (and
    // before a baseline is published): counts only.
    const foreignSources = await setup(() => foreignEligibleSources(db.admin, committed));
    const foreign = foreignSources.notes;
    const textPolicy = resolveTextPolicy({
      requested: debugText,
      launched,
      ci: isCi(),
      corpusSource: BENCH_CORPUS_SOURCE,
      foreignSources: foreignSources.notes + foreignSources.documents,
    });
    const embeddings = cache();
    const inputs = chunkInputs(corpus, manifest);
    const vectors = await setup(() =>
      chunkVectorsYielding(inputs, (input) => embeddings.get(input))
    );
    // Exact-pool diagnostics need EVERY chunk vector; a partial set makes them N/A, never a guess.
    const chunksComplete = vectors.length === inputs.length;
    const users = {
      admin: await setup(() => db.signIn('admin')),
      employee: await setup(() => db.signIn('employee')),
    };
    // Every model call re-checks the pinned endpoint before its request.
    const models: BenchModels = {
      intentCall: pinned(fastIntentCall),
      plannerCall: pinned(fastPlannerCall),
      stream: pinned(streamCompletion),
      mapCall: pinned(fastMapCall),
    };

    // Full mode checkpoints every finished question and judge result (text only with
    // --debug-text), so a late failure never loses the run; --resume=<ts> continues one.
    const ts = resumeTs || stamp();
    let checkpoint: Checkpoint | null = null;
    let loaded: LoadedCheckpoint | null = null;
    if (mode === 'full') {
      const current = {
        lockHash: committed,
        manifestHash: manifestHash(manifest),
        judgeFingerprint: judgeFingerprint(),
        judgeRuns,
        corpusSource: BENCH_CORPUS_SOURCE,
        questionIds: questions.map((q) => q.id),
        questionSetHash: questionSetHash(questions),
      };
      if (resumeTs) {
        loaded = loadCheckpoint(OUT_DIR, resumeTs);
        const refusals = resumeRefusals(loaded.meta, current);
        if (refusals.length > 0) throw new Error(resumeRefusalMessage(refusals));
        checkpoint = openCheckpoint(OUT_DIR, loaded.meta, true, textPolicy);
      } else {
        checkpoint = openCheckpoint(
          OUT_DIR,
          { version: 2, ts, debugText, ...current },
          false,
          textPolicy
        );
      }
      console.log(`Checkpoint: ${path.relative(ROOT, checkpoint.dir)}`);
    }

    const pending = loaded
      ? new Set(questionsToRun(questions, loaded))
      : new Set(questions.map((q) => q.id));
    // --rescore is offline only: refuse rather than call a model for anything.
    if (rescore && pending.size > 0)
      throw new Error(
        `rescore refused: ${pending.size} questions would need answering (model calls).`
      );
    const answered = await runQuestions(
      {
        corpus,
        manifest,
        admin: db.admin,
        users,
        embed: embeddings.query,
        models,
        mode,
        shouldStop: clock.expired,
        remainingMs: clock.remainingMs,
        onQuestionRun: (run) => checkpoint?.appendQuestion(run.question.id, run.steps),
        onQuestion: (done, total) => {
          if (done % 10 === 0 || done === total) console.log(`  questions ${done}/${total}`);
        },
      },
      questions.filter((q) => pending.has(q.id))
    );
    const fresh = new Map(answered.runs.map((run) => [run.question.id, run]));
    const runs: Array<QuestionRun> = questions.flatMap((question) => {
      const run = fresh.get(question.id);
      if (run) return [run];
      const steps = loaded?.questions.get(question.id);
      return steps && !pending.has(question.id) ? [{ question, steps }] : [];
    });
    if (loaded) console.log(`  resumed: ${runs.length - fresh.size} questions reused`);
    const ctx = {
      corpus,
      manifest,
      chunks: vectors,
      chunksComplete,
      stubAnswers: mode === 'retrieval',
    };

    // Full mode: judge every model-written answer and every decline step (fixed server replies
    // are scored deterministically).
    const judged = new Map<string, JudgeSummary>();
    // --debug-text only (scratch, fictional data): the judge input and each run's raw verdict, so
    // quote mismatches and uncited claims can be classified and re-aggregated offline.
    const judgeDebug: Array<JudgeDebugEntry> = [];
    let judgeSkipped = 0;
    let due = 0;
    if (mode === 'full') {
      const work = runs.flatMap((run) =>
        run.steps.flatMap((s) => {
          const step = run.question.steps[s.stepIndex];
          const outcome = s.outcome;
          if (!(step && outcome && judgeDue(step, s))) return [];
          const input = judgeInputFor(step, outcome);
          return [{ run, s, input, key: judgeKey(run.question.id, s.stepIndex) }];
        })
      );
      due = work.length;
      let rescored = 0;
      const todo = work.filter(({ run, s, input, key }) => {
        const line = loaded?.judged.get(key);
        const reuse = reusableJudgement(line, s, input);
        if (!(reuse && line)) return true;
        // --rescore: re-derive the summary from the stored raw verdicts with today's post-checks.
        const again = rescore
          ? rescoreJudgement(
              line,
              { questionId: run.question.id, stepIndex: s.stepIndex, type: run.question.type },
              judgeRuns
            )
          : null;
        if (rescore && !again) return true;
        if (again) rescored += 1;
        judged.set(key, again?.summary ?? reuse);
        const debug = again?.debug ?? line.debug;
        if (debug) judgeDebug.push(debug);
        return false;
      });
      if (loaded) {
        console.log(
          `  resumed: ${work.length - todo.length} judgements reused (${rescored} rescored offline)`
        );
      }
      if (rescore && todo.length > 0)
        throw new Error(`rescore refused: ${todo.length} judgements would need the judge model.`);
      let done = 0;
      const result = await poolUntil(
        todo,
        4,
        async ({ run, s, input, key }) => {
          const raws: Array<JudgeVerdict> = [];
          const merged = await judge(input, {
            runs: judgeRuns,
            remainingMs: clock.remainingMs,
            ...(debugText ? { onRaw: (raw: JudgeVerdict) => raws.push(raw) } : {}),
          });
          const summary = summarize(merged);
          judged.set(key, summary);
          const debug = debugText
            ? judgeDebugEntry(
                { questionId: run.question.id, stepIndex: s.stepIndex, type: run.question.type },
                input,
                raws,
                merged.result.ok ? null : merged.result.error
              )
            : null;
          if (debug) judgeDebug.push(debug);
          checkpoint?.appendJudge({
            key,
            answerHash: answerHash(s),
            inputHash: judgeInputHash(input),
            summary,
            debug,
          });
          done += 1;
          if (done % 20 === 0 || done === todo.length)
            console.log(`  judged ${done}/${todo.length}`);
        },
        clock.expired
      );
      judgeSkipped = result.skipped;
    }
    // Every due step needs a SUCCESSFUL judgement; an errored one is still unjudged.
    const unjudged =
      mode === 'full' ? due - [...judged.values()].filter((j) => j.error === null).length : 0;
    const partial =
      answered.skipped > 0 || judgeSkipped > 0
        ? {
            questionsSkipped: answered.skipped,
            judgementsSkipped: judgeSkipped,
            elapsedMinutes: Math.round(clock.elapsedMs() / 60_000),
          }
        : null;
    const records = runs.flatMap((run) =>
      run.steps.map((s) =>
        scoreStep(run.question, s, ctx, judged.get(judgeKey(run.question.id, s.stepIndex)) ?? null)
      )
    );
    const calibration = mode === 'full' ? latestCalibration() : null;
    const report = {
      ...buildReport({
        mode,
        runs,
        records,
        generatorVersion: corpus.generatorVersion,
        lockHash: committed,
        judgeRuns: mode === 'full' ? judgeRuns : 0,
        judgeTrusted: mode === 'full' ? (calibration?.trusted ?? null) : null,
        judgeTrustReason: mode === 'full' ? (calibration?.reason ?? null) : null,
        foreignEligibleNotes: foreign,
        foreignEligibleDocuments: foreignSources.documents,
      }),
      partial,
      unjudged,
    };
    // Strict projection (named fields, closed labels, bounded numbers), then the text check.
    const projected = project(runReportSchema, report, 'run report');
    assertTextFree(projected, corpus, questions);
    const outTs = stamp();
    console.log(
      `Scores written to ${writeJson(`run-${outTs}${partial ? '.partial' : ''}.json`, projected)}`
    );
    if (debugText) {
      const debug = runs.flatMap((run) =>
        run.steps.map((s) => ({
          questionId: s.questionId,
          stepIndex: s.stepIndex,
          question: s.question,
          answer: s.outcome?.text ?? null,
          prompts: s.streamPrompts,
          queries: s.searches.map((q) => q.queryText),
        }))
      );
      console.warn(
        `--debug-text: step TEXT written to ${writeText(textPolicy, `debug-${outTs}.json`, debug)}`
      );
      if (judgeDebug.length > 0) {
        console.warn(
          `--debug-text: judge TEXT written to ${writeText(textPolicy, `judge-debug-${outTs}.json`, judgeDebug)}`
        );
      }
    }
    console.log(
      JSON.stringify(
        {
          foreignEligibleNotes: foreign,
          foreignEligibleDocuments: foreignSources.documents,
          judgeTrusted: report.judgeTrusted,
          embeddings: embeddings.stats,
          partial,
          unjudged,
          overall: report.overall,
          gated: report.gated,
          byType: Object.fromEntries(
            Object.entries(report.byType).map(([type, a]) => [
              type,
              {
                steps: a.steps,
                recallAt8: a.recallAt8,
                contextRecall: a.contextRecall,
                mrr: a.mrr,
                correctness: a.correctness,
                faithfulness: a.faithfulness,
                abstentionAccuracy: a.abstentionAccuracy,
              },
            ])
          ),
          safetyFailures: report.safetyFailures.length,
        },
        null,
        2
      )
    );

    if (partial) {
      throw new Error(
        `wall-clock guard: stopped at ${partial.elapsedMinutes} min with ${partial.questionsSkipped} questions and ${partial.judgementsSkipped} judgements not started. Partial scores were written; resume with --resume=${ts}${debugText ? ' --debug-text' : ' (only possible for a --debug-text run)'}.`
      );
    }

    if (updateBaseline) {
      const refusals = baselineRefusals({
        mode,
        foreign,
        foreignDocuments: foreignSources.documents,
        limit,
        judgeTrusted: report.judgeTrusted,
        safety: report.safetyFailures.length,
        errors: report.overall.errors,
        judgeErrors: report.overall.judgeErrors,
        unjudged,
        partial: partial !== null,
        missingSteps: report.missingSteps,
      });
      if (refusals.length > 0) throw new Error(`baseline refused: ${refusals.join(', ')}`);
      const baseline = toBaseline(report, {
        judgeModel: judgeModel(),
        judgeFingerprint: judgeFingerprint(),
      });
      const projectedBaseline = project(baselineSchema, baseline, 'baseline');
      assertTextFree(projectedBaseline, corpus, questions);
      const target = path.resolve(ROOT, 'tests/eval/rag-bench/baseline.json');
      writeFileSync(target, `${JSON.stringify(projectedBaseline, null, 2)}\n`);
      console.log(`Baseline written to ${path.relative(ROOT, target)}`);
    }
    expect(report.safetyFailures).toEqual([]);
    if (mode === 'full') {
      expect(report.overall.judgeErrors).toBe(0);
      expect(unjudged).toBe(0);
    }
  }, 7_200_000);
});

const calibrationRawSchema = z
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
function loadCalibrationRaw(ts: string): Map<string, Array<CalibrationRawRun>> {
  if (!/^[0-9TZ-]{10,40}$/.test(ts)) throw new Error('invalid calibration timestamp');
  const file = confinePath(SCRATCH, path.join(OUT_DIR, `calibration-raw-${ts}.json`));
  const raw = readJsonChecked(file, 'calibration raw file', calibrationRawSchema) as {
    judgeFingerprint: string;
    judgeRuns: number;
    cases: Array<{ id: string; runs: Array<CalibrationRawRun> }>;
  };
  if (raw.judgeFingerprint !== judgeFingerprint() || raw.judgeRuns !== judgeRuns)
    throw new Error('calibration raw file was made by another judge or run count');
  return new Map(raw.cases.map((c) => [c.id, c.runs]));
}

function loadCalibration(): Array<CalibrationCase> {
  const raw = readJsonInput(
    path.resolve(ROOT, 'tests/eval/rag-bench/calibration.json'),
    'calibration.json'
  ) as { cases: Array<CalibrationCase> };
  return raw.cases;
}

/**
 * Trust from the latest calibration record for this judge (fingerprint and run count) scored
 * under the CURRENT calibration rules. A record scored under older rules, or none at all, is not
 * evidence: untrusted with reason `calibration_outdated`.
 */
function latestCalibration(): { trusted: boolean; reason: string | null } {
  const outdated = { trusted: false, reason: 'calibration_outdated' };
  if (!existsSync(OUT_DIR)) return outdated;
  const files = readdirSync(OUT_DIR)
    // Calibration records only (calibration-<ts>.json), never the raw-verdict files.
    .filter((f) => /^calibration-\d[0-9TZ-]*\.json$/.test(f))
    .sort()
    .reverse();
  for (const f of files) {
    const record = readJsonInput(
      confinePath(SCRATCH, path.join(OUT_DIR, f)),
      'calibration record'
    ) as {
      judgeFingerprint?: unknown;
      judgeRuns?: unknown;
      scoringVersion?: unknown;
      verdict?: { trusted?: unknown };
    };
    if (
      record.judgeFingerprint === judgeFingerprint() &&
      record.judgeRuns === judgeRuns &&
      record.scoringVersion === CALIBRATION_SCORING_VERSION
    ) {
      const trusted = record.verdict?.trusted === true;
      return { trusted, reason: trusted ? null : 'calibration_failed' };
    }
  }
  return outdated;
}

async function pool<T, R>(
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

function calibrationCount(): number {
  try {
    const raw = JSON.parse(
      readFileSync(path.resolve(ROOT, 'tests/eval/rag-bench/calibration.json'), 'utf8')
    ) as { cases?: Array<unknown> };
    return raw.cases?.length ?? 30;
  } catch {
    return 30;
  }
}
