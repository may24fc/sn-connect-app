import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chunkBsbNote, embeddingInput } from '@/lib/ai/rag/bsb-chunks';
import { fastIntentCall, fastMapCall, fastPlannerCall } from '@/lib/ai/rag/generate';
import { openAiEmbed } from '@/lib/ai/rag/turn';
import { chunkDocument, embedTexts, streamCompletion } from '@hr-portal/ai';
import { describe, expect, it } from 'vitest';
import { corpusLock, generateCorpus } from './corpus/generate';
import { createEmbedCache } from './embed-cache';
import { estimate, formatEstimate } from './estimate';
import {
  type CalibrationCase,
  type JudgeVerdict,
  calibrationInput,
  judge,
  judgeFingerprint,
  judgeModel,
  postCheck,
  scoreCalibrationCase,
  summarize,
  trustVerdict,
} from './judge';
import { connectLocal, foreignEligibleNotes, isCi, loadManifest, reset, seed } from './local-db';
import {
  type JudgeSummary,
  assertTextFree,
  baselineRefusals,
  buildReport,
  scoreStep,
  toBaseline,
} from './report';
import { type BenchModels, chunkInputs, chunkVectors, runQuestions } from './runner';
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
const OUT_DIR = path.resolve(ROOT, 'scratch/eval/rag-bench');
const mode = process.env.RAG_BENCH_MODE ?? 'estimate';
const offline = process.env.RAG_BENCH_OFFLINE === '1';
const debugText = process.env.RAG_BENCH_DEBUG_TEXT === '1';
const judgeRuns = Number(process.env.RAG_BENCH_JUDGE_RUNS ?? '1') === 2 ? 2 : 1;
/** `--limit=N`: the first N questions only (a smoke run). */
const limit = Number(process.env.RAG_BENCH_LIMIT ?? '0');
const updateBaseline = process.env.RAG_BENCH_UPDATE_BASELINE === '1';

const OPENAI_BASE_URL = 'https://api.openai.com/v1';

function loadQuestions(): QuestionFile {
  return JSON.parse(
    readFileSync(path.resolve(ROOT, 'tests/eval/rag-bench/questions.json'), 'utf8')
  ) as QuestionFile;
}

function lockHash(): string {
  const lock = JSON.parse(
    readFileSync(path.resolve(ROOT, 'tests/eval/rag-bench/corpus.lock.json'), 'utf8')
  ) as { sha256: string };
  return lock.sha256;
}

function cache() {
  return createEmbedCache({
    root: ROOT,
    offline,
    backends: {
      batch: (texts, options) =>
        embedTexts(texts, {
          baseURL: OPENAI_BASE_URL,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.gate ? { gate: options.gate } : {}),
        }),
      query: openAiEmbed,
    },
  });
}

function writeJson(name: string, value: unknown): string {
  mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, name);
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return path.relative(ROOT, file);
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
    const corpus = generateCorpus();
    const lock = corpusLock(corpus);
    const committed = lockHash();
    // The committed lock must match the generator (criterion 1); a mismatch means refresh both.
    expect(lock.sha256).toBe(committed);
    const file = loadQuestions();
    const questions = limit > 0 ? file.questions.slice(0, limit) : file.questions;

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
      if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not set');
      const cases = loadCalibration();
      const results = await pool(cases, 4, async (testCase) =>
        scoreCalibrationCase(testCase, await judge(calibrationInput(testCase), { runs: judgeRuns }))
      );
      const verdict = trustVerdict(results);
      const record = {
        ranAt: new Date().toISOString(),
        judgeModel: judgeModel(),
        judgeFingerprint: judgeFingerprint(),
        judgeRuns,
        verdict,
        // Ids, labels and counts only.
        cases: results,
      };
      console.log(`Calibration written to ${writeJson(`calibration-${stamp()}.json`, record)}`);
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
    const manifest = await loadManifest(db.admin, corpus, committed);
    const foreign = await foreignEligibleNotes(db.admin);
    const embeddings = cache();
    const vectors = await chunkVectorsYielding(chunkInputs(corpus, manifest), (input) =>
      embeddings.get(input)
    );
    const users = { admin: await db.signIn('admin'), employee: await db.signIn('employee') };
    const models: BenchModels = {
      intentCall: fastIntentCall,
      plannerCall: fastPlannerCall,
      stream: streamCompletion,
      mapCall: fastMapCall,
    };
    const runs = await runQuestions(
      {
        corpus,
        manifest,
        admin: db.admin,
        users,
        embed: embeddings.query,
        models,
        mode,
        onQuestion: (done, total) => {
          if (done % 10 === 0 || done === total) console.log(`  questions ${done}/${total}`);
        },
      },
      questions
    );
    const ctx = { corpus, manifest, chunks: vectors, stubAnswers: mode === 'retrieval' };

    // Full mode: judge every model-written answer and every decline step (fixed server replies
    // are scored deterministically).
    const judged = new Map<string, JudgeSummary>();
    // --debug-text only (scratch, fictional data): the judge input and each run's raw verdict, so
    // quote mismatches and uncited claims can be classified and re-aggregated offline.
    const judgeDebug: Array<unknown> = [];
    if (mode === 'full') {
      const work = runs.flatMap((run) =>
        run.steps.flatMap((s) => {
          const step = run.question.steps[s.stepIndex];
          const outcome = s.outcome;
          if (!(step && outcome)) return [];
          const modelWritten = s.streamPrompts.length > 0 && outcome.status === 'complete';
          if (!(modelWritten || step.expect === 'decline')) return [];
          return [{ run, s, step, outcome }];
        })
      );
      let done = 0;
      await pool(work, 4, async ({ run, s, step, outcome }) => {
        const input = {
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
        const raws: Array<JudgeVerdict> = [];
        const merged = await judge(input, {
          runs: judgeRuns,
          ...(debugText ? { onRaw: (raw: JudgeVerdict) => raws.push(raw) } : {}),
        });
        judged.set(`${run.question.id}#${s.stepIndex}`, summarize(merged));
        if (debugText) {
          judgeDebug.push({
            questionId: run.question.id,
            stepIndex: s.stepIndex,
            type: run.question.type,
            input,
            error: merged.result.ok ? null : merged.result.error,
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
                    quoteDowngraded: after?.verdict !== claim.verdict,
                    uncitedFactual:
                      (after?.verdict ?? claim.verdict) !== 'not_factual' &&
                      (after?.markers.length ?? claim.markers.length) === 0,
                  };
                }),
              };
            }),
          });
        }
        done += 1;
        if (done % 20 === 0 || done === work.length) console.log(`  judged ${done}/${work.length}`);
      });
    }
    const records = runs.flatMap((run) =>
      run.steps.map((s) =>
        scoreStep(run.question, s, ctx, judged.get(`${run.question.id}#${s.stepIndex}`) ?? null)
      )
    );
    const calibration = mode === 'full' ? latestCalibration() : null;
    const report = buildReport({
      mode,
      runs,
      records,
      generatorVersion: corpus.generatorVersion,
      lockHash: committed,
      judgeRuns: mode === 'full' ? judgeRuns : 0,
      judgeTrusted: mode === 'full' ? (calibration?.trusted ?? null) : null,
      foreignEligibleNotes: foreign,
    });
    assertTextFree(report, corpus, questions);
    const ts = stamp();
    console.log(`Scores written to ${writeJson(`run-${ts}.json`, report)}`);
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
      console.warn(`--debug-text: step TEXT written to ${writeJson(`debug-${ts}.json`, debug)}`);
      if (judgeDebug.length > 0) {
        console.warn(
          `--debug-text: judge TEXT written to ${writeJson(`judge-debug-${ts}.json`, judgeDebug)}`
        );
      }
    }
    console.log(
      JSON.stringify(
        {
          foreignEligibleNotes: foreign,
          judgeTrusted: report.judgeTrusted,
          embeddings: embeddings.stats,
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

    if (updateBaseline) {
      const refusals = baselineRefusals({
        mode,
        foreign,
        limit,
        judgeTrusted: report.judgeTrusted,
        safety: report.safetyFailures.length,
        errors: report.overall.errors,
        judgeErrors: report.overall.judgeErrors,
      });
      if (refusals.length > 0) throw new Error(`baseline refused: ${refusals.join(', ')}`);
      const baseline = toBaseline(report, {
        judgeModel: judgeModel(),
        judgeFingerprint: judgeFingerprint(),
      });
      assertTextFree(baseline, corpus, questions);
      const target = path.resolve(ROOT, 'tests/eval/rag-bench/baseline.json');
      writeFileSync(target, `${JSON.stringify(baseline, null, 2)}\n`);
      console.log(`Baseline written to ${path.relative(ROOT, target)}`);
    }
    expect(report.safetyFailures).toEqual([]);
    if (mode === 'full') expect(report.overall.judgeErrors).toBe(0);
  }, 7_200_000);
});

function loadCalibration(): Array<CalibrationCase> {
  const raw = JSON.parse(
    readFileSync(path.resolve(ROOT, 'tests/eval/rag-bench/calibration.json'), 'utf8')
  ) as { cases: Array<CalibrationCase> };
  return raw.cases;
}

/** The latest calibration run for this judge (model, prompt, schema, runs), if any. */
function latestCalibration(): { trusted: boolean } | null {
  if (!existsSync(OUT_DIR)) return null;
  const files = readdirSync(OUT_DIR)
    .filter((f) => /^calibration-.*\.json$/.test(f))
    .sort()
    .reverse();
  for (const f of files) {
    const record = JSON.parse(readFileSync(path.join(OUT_DIR, f), 'utf8')) as {
      judgeFingerprint?: string;
      judgeRuns?: number;
      verdict?: { trusted?: boolean };
    };
    if (record.judgeFingerprint === judgeFingerprint() && record.judgeRuns === judgeRuns) {
      return { trusted: record.verdict?.trusted === true };
    }
  }
  return null;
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
