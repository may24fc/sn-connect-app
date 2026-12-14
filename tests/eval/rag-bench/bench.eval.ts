import path from 'node:path';
import { chunkBsbNote, embeddingInput } from '@/lib/ai/rag/bsb-chunks';
import { fastIntentCall, fastMapCall, fastPlannerCall } from '@/lib/ai/rag/generate';
import { openAiEmbed } from '@/lib/ai/rag/turn';
import { chunkDocument, embedTexts, streamCompletion } from '@hr-portal/ai';
import { describe, expect, it } from 'vitest';
import {
  assertResumedRawDigest,
  benchPaths,
  calibrationCount,
  calibrationInputHash,
  calibrationRawDigest,
  calibrationTextPolicy,
  chunkVectorsYielding,
  debugTextEntries,
  latestCalibration,
  loadCalibration,
  loadQuestions,
  lockHash,
  pool,
  readCalibrationRaw,
  replayCalibration,
  stamp,
  writeBaseline,
  writeJson,
  writeText,
} from './bench-loaders';
import {
  type Checkpoint,
  type CorpusSource,
  type JudgeDebugEntry,
  type LoadedCheckpoint,
  SCORING_VERSION,
  answerHash,
  assertStepSourcesSeeded,
  confinePath,
  confirmTextPolicy,
  incompatibleResumeMessage,
  judgeDebugEntry,
  judgeInputFor,
  judgeInputHash,
  judgeKey,
  loadCheckpoint,
  manifestHash,
  openCheckpoint,
  questionSetHash,
  questionsToRun,
  rescoreJudgement,
  resolveTextPolicy,
  resumeIncompatibilities,
  resumeRefusalMessage,
  resumeRefusals,
  reusableJudgement,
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
  type CalibrationCaseResult,
  type CalibrationRawRun,
  type JudgeResult,
  type JudgeVerdict,
  calibrationInput,
  judge,
  judgeFingerprint,
  judgeModel,
  judgeRun,
  mergeRuns,
  scoreCalibrationCase,
  summarize,
  trustVerdict,
} from './judge';
import {
  assertNoForeignSources,
  connectLocal,
  foreignEligibleSources,
  isCi,
  loadManifest,
  reset,
  seed,
} from './local-db';
import { baselineSchema, calibrationRecordSchema, project, runReportSchema } from './outputs';
import { OPENAI_PINNED_BASE_URL, assertPinnedEndpoint, pinned } from './provider';
import { type ManifestSource, recoverManifest } from './recovered-manifest';
import {
  type JudgeSummary,
  assertTextFree,
  baselineRefusals,
  buildReport,
  scoreStep,
  toBaseline,
} from './report';
import { type BenchModels, type QuestionRun, chunkInputs, judgeDue, runQuestions } from './runner';

/**
 * The rag-bench entry (`pnpm eval:rag:bench -- <flags>`, see scripts/ai/eval-rag-bench.mjs). Never
 * part of `pnpm test`: the file name doesn't match *.test.ts, and the live eval launcher filters to
 * tests/eval/unified-rag. Modes come from RAG_BENCH_MODE, set only by the launcher.
 *
 * Outputs: scores only, to scratch/eval/rag-bench/ (ids, enums, numbers). `--debug-text` (refused
 * in CI) also writes the step text (fictional corpus) to a separate debug file.
 */

const ROOT = process.cwd();
const PATHS = benchPaths(ROOT);
/** Every bench output lives inside scratch, with no link on the way (checked before any use). */
const OUT_DIR = confinePath(PATHS.scratch, PATHS.outDir);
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
/** `recovered`: a legacy checkpoint's manifest rebuilt from its evidence (--rescore only). */
const manifestSource: ManifestSource =
  process.env.RAG_BENCH_MANIFEST === 'recovered' ? 'recovered' : 'seeded';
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

/** This run's judge (fingerprint and run count): calibration files must belong to it. */
const judgeIdentity = () => ({ fingerprint: judgeFingerprint(), runs: judgeRuns });

/** The embedding cache; `forceOffline` (a rescore) never calls the provider. */
function cache(forceOffline = false) {
  return createEmbedCache({
    root: ROOT,
    offline: offline || forceOffline,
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
    const committed = lockHash(ROOT);
    // The committed lock must match the generator (criterion 1); a mismatch means refresh both.
    expect(lock.sha256).toBe(committed);
    const file = loadQuestions(ROOT);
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
              calibrationCases: calibrationCount(ROOT),
              judgeRuns,
            })
          )
        );
      }
      return;
    }

    if (mode === 'calibrate') {
      const cases = loadCalibration(ROOT);
      let results: Array<CalibrationCaseResult>;
      const ts = stamp();
      let rawSha256: string;
      if (resumeTs) {
        // Offline re-score of a saved calibration run with today's scoring: no model calls.
        // Every case exactly once, the advertised run count, and (when recorded) the same input.
        // One bounded read: the digest covers exactly the bytes replayed, and must equal the
        // digest any earlier record of this raw file stored.
        const raw = readCalibrationRaw(PATHS, resumeTs, judgeIdentity());
        assertResumedRawDigest(PATHS, resumeTs, raw.sha256);
        rawSha256 = raw.sha256;
        results = replayCalibration(cases, raw.cases);
      } else {
        if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not set');
        const raws: Array<{ id: string; inputHash: string; runs: Array<CalibrationRawRun> }> = [];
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
          raws.push({ id: testCase.id, inputHash: calibrationInputHash(testCase), runs });
          return scoreCalibrationCase(testCase, mergeRuns(outcomes, input.expect));
        });
        // Raw verdicts of the FICTIONAL calibration cases, so scoring changes re-score offline.
        console.log(
          `Calibration raw verdicts written to ${writeText(
            PATHS,
            calibrationTextPolicy({ launched, ci: isCi(), corpusSource: BENCH_CORPUS_SOURCE }),
            `calibration-raw-${ts}.json`,
            {
              judgeFingerprint: judgeFingerprint(),
              judgeRuns,
              cases: raws,
            }
          )}`
        );
        rawSha256 = calibrationRawDigest(PATHS, ts, judgeIdentity());
      }
      const verdict = trustVerdict(results, judgeRuns);
      const record = {
        ranAt: new Date().toISOString(),
        judgeModel: judgeModel(),
        judgeFingerprint: judgeFingerprint(),
        judgeRuns,
        scoringVersion: CALIBRATION_SCORING_VERSION,
        // Trust is always recomputed from this raw file; the stored verdict is a summary only.
        rawTs: resumeTs || ts,
        // The exact raw bytes this record was scored from (verified on every replay).
        rawSha256,
        verdict,
        // Ids, labels and counts only.
        cases: results,
      };
      console.log(
        `Calibration written to ${writeJson(
          PATHS,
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
    // A rescore is offline: it never needs (or reads) the API key.
    if (mode === 'full' && !rescore && !process.env.OPENAI_API_KEY)
      throw new Error('OPENAI_API_KEY is not set');
    if (resumeTs && mode !== 'full') throw new Error('--resume applies to a full run only.');
    if (rescore && !resumeTs) throw new Error('--rescore needs --resume=<ts>.');
    if (resumeTs && !debugText)
      throw new Error('--resume needs --debug-text (re-judging needs the answer text).');
    if (manifestSource === 'recovered' && !(rescore && resumeTs && mode === 'full'))
      throw new Error('--recovered-manifest applies to a full --rescore only.');
    // N1: a recovered manifest never publishes a baseline.
    if (manifestSource === 'recovered' && updateBaseline)
      throw new Error(
        'input refused: recovered_manifest_baseline (--update-baseline with --recovered-manifest).'
      );
    // The checkpoint is read and its compatibility decided BEFORE any other work.
    const loaded: LoadedCheckpoint | null = resumeTs ? loadCheckpoint(OUT_DIR, resumeTs) : null;
    if (loaded && !rescore) {
      const reasons = resumeIncompatibilities(loaded);
      if (reasons.length > 0) throw new Error(incompatibleResumeMessage(reasons));
    }
    if (loaded && rescore && loaded.manifest && manifestSource === 'recovered')
      throw new Error('--recovered-manifest refused: this checkpoint stores its manifest.');
    if (loaded && rescore && !loaded.manifest && manifestSource !== 'recovered')
      throw new Error(incompatibleResumeMessage(['no_stored_manifest']));
    // A recovered manifest comes from the checkpoint's own evidence (every check refuses on a
    // mismatch); a rescore otherwise uses the manifest stored with the checkpoint. Neither reads
    // the seed from the database (it may be gone).
    const recovered =
      loaded && manifestSource === 'recovered'
        ? recoverManifest(corpus, committed, [...loaded.questions.values()].flat())
        : null;
    if (recovered)
      console.log(
        `  recovered manifest: ${recovered.seen} sources from evidence, ${recovered.placeholders} placeholders`
      );
    const manifest =
      recovered?.manifest ??
      (rescore && loaded?.manifest
        ? loaded.manifest
        : await setup(() => loadManifest(db.admin, corpus, committed)));
    // Every eligible retrievable source must be the bench's before any text is captured (and
    // before a baseline is published): counts only.
    const foreignSources = await setup(() => foreignEligibleSources(db.admin, committed));
    // Preflight: any foreign retrievable source aborts the run (every mode, text or not).
    assertNoForeignSources(foreignSources);
    const foreign = foreignSources.notes;
    const textPolicy = resolveTextPolicy({
      requested: debugText,
      launched,
      ci: isCi(),
      corpusSource: BENCH_CORPUS_SOURCE,
      foreignSources: foreignSources.notes + foreignSources.documents,
    });
    const embeddings = cache(rescore);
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
      if (loaded) {
        // A recovered manifest cannot reproduce the seed's hash (placeholder ids); its
        // consistency checks stand in for the hash check.
        const refusals = resumeRefusals(
          loaded.meta,
          recovered ? { ...current, manifestHash: loaded.meta.manifestHash } : current
        );
        if (refusals.length > 0) throw new Error(resumeRefusalMessage(refusals));
        checkpoint = openCheckpoint(OUT_DIR, loaded.meta, true, textPolicy, manifest);
      } else {
        checkpoint = openCheckpoint(
          OUT_DIR,
          { version: 2, ts, debugText, scoringVersion: SCORING_VERSION, ...current },
          false,
          textPolicy,
          manifest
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
    let aborted = false;
    const answered = await runQuestions(
      {
        corpus,
        manifest,
        admin: db.admin,
        users,
        embed: embeddings.query,
        models,
        mode,
        // A refused text append aborts the run: no new question starts after it.
        shouldStop: () => aborted || clock.expired(),
        remainingMs: clock.remainingMs,
        onQuestionRun: (run) => {
          try {
            // --debug-text in EVERY mode (retrieval-only has no checkpoint): a step outside the
            // seeded manifest aborts the run before any of its text can be kept.
            if (debugText) assertStepSourcesSeeded(run.steps, manifest);
            checkpoint?.appendQuestion(run.question.id, run.steps);
          } catch (error) {
            aborted = true;
            throw error;
          }
        },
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
              judgeRuns,
              input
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
    // Post-flight: the foreign check again, immediately before any text artifact or baseline is
    // written (a row added mid-run counts). Non-zero at either point refuses both.
    const foreignAfter = await withDeadline(WRITE_RESERVE_MS, 'setup', () =>
      foreignEligibleSources(db.admin, committed)
    );
    confirmTextPolicy(textPolicy, foreignAfter.notes + foreignAfter.documents);
    const foreignNotes = Math.max(foreign, foreignAfter.notes);
    const foreignDocuments = Math.max(foreignSources.documents, foreignAfter.documents);
    const calibration = mode === 'full' ? latestCalibration(PATHS, judgeIdentity()) : null;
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
        foreignEligibleNotes: foreignNotes,
        foreignEligibleDocuments: foreignDocuments,
      }),
      manifestSource,
      partial,
      unjudged,
    };
    // Strict projection (named fields, closed labels, bounded numbers), then the text check.
    const projected = project(runReportSchema, report, 'run report');
    assertTextFree(projected, corpus, questions);
    const outTs = stamp();
    console.log(
      `Scores written to ${writeJson(PATHS, `run-${outTs}${partial ? '.partial' : ''}.json`, projected)}`
    );
    if (debugText) {
      // Every step (fresh and resumed) is checked against the manifest BEFORE either text file
      // is written: a refusal writes nothing.
      const debug = debugTextEntries(runs, manifest);
      console.warn(
        `--debug-text: step TEXT written to ${writeText(PATHS, textPolicy, `debug-${outTs}.json`, debug)}`
      );
      if (judgeDebug.length > 0) {
        console.warn(
          `--debug-text: judge TEXT written to ${writeText(PATHS, textPolicy, `judge-debug-${outTs}.json`, judgeDebug)}`
        );
      }
    }
    console.log(
      JSON.stringify(
        {
          foreignEligibleNotes: foreignNotes,
          foreignEligibleDocuments: foreignDocuments,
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
        foreign: foreignNotes,
        foreignDocuments,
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
        calibrationRawTs: calibration?.rawTs ?? null,
        calibrationRawSha256: calibration?.rawSha256 ?? null,
      });
      const projectedBaseline = project(baselineSchema, baseline, 'baseline');
      assertTextFree(projectedBaseline, corpus, questions);
      console.log(`Baseline written to ${writeBaseline(ROOT, projectedBaseline)}`);
    }
    expect(report.safetyFailures).toEqual([]);
    if (mode === 'full') {
      expect(report.overall.judgeErrors).toBe(0);
      expect(unjudged).toBe(0);
    }
  }, 7_200_000);
});
