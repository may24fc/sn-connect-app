import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chunkBsbNote, embeddingInput } from '@/lib/ai/rag/bsb-chunks';
import { fastIntentCall, fastMapCall, fastPlannerCall } from '@/lib/ai/rag/generate';
import { openAiEmbed } from '@/lib/ai/rag/turn';
import { chunkDocument, embedTexts, streamCompletion } from '@hr-portal/ai';
import { describe, expect, it } from 'vitest';
import { corpusLock, generateCorpus } from './corpus/generate';
import { createEmbedCache } from './embed-cache';
import { estimate, formatEstimate } from './estimate';
import { connectLocal, foreignEligibleNotes, isCi, loadManifest, reset, seed } from './local-db';
import { assertTextFree, buildReport, scoreStep } from './report';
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
          chunkBsbNote(note.text).map((chunk) => embeddingInput(note.title, note.modifiedAt, chunk))
        ),
        ...corpus.documents.flatMap((doc) =>
          chunkDocument({
            id: doc.key,
            content: doc.text,
            sourceType: 'manual',
            title: doc.title,
          }).chunks.map((chunk) => chunk.content)
        ),
      ].map((input) => ({ input, cached: embeddings.get(input) !== null }));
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

    if (mode !== 'retrieval') throw new Error(`unknown mode ${mode}`);
    const manifest = await loadManifest(db.admin, corpus, committed);
    const foreign = await foreignEligibleNotes(db.admin);
    const embeddings = cache();
    const vectors = chunkVectors(chunkInputs(corpus, manifest), (input) => embeddings.get(input));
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
        mode: 'retrieval',
        onQuestion: (done, total) => {
          if (done % 10 === 0 || done === total) console.log(`  questions ${done}/${total}`);
        },
      },
      questions
    );
    const ctx = { corpus, manifest, chunks: vectors };
    const records = runs.flatMap((run) => run.steps.map((s) => scoreStep(run.question, s, ctx)));
    const report = buildReport({
      mode: 'retrieval',
      runs,
      records,
      generatorVersion: corpus.generatorVersion,
      lockHash: committed,
      judgeRuns: 0,
      judgeTrusted: null,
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
    }
    console.log(
      JSON.stringify(
        {
          foreignEligibleNotes: foreign,
          embeddings: embeddings.stats,
          overall: report.overall,
          byType: Object.fromEntries(
            Object.entries(report.byType).map(([type, a]) => [
              type,
              {
                steps: a.steps,
                recallAt8: a.recallAt8,
                contextRecall: a.contextRecall,
                mrr: a.mrr,
              },
            ])
          ),
          safetyFailures: report.safetyFailures.length,
        },
        null,
        2
      )
    );
    expect(report.safetyFailures).toEqual([]);
  }, 7_200_000);
});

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
