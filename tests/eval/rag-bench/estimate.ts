import { MAX_SECTIONS, SECTION_CHARS, SINGLE_PASS_MAX } from '@/lib/ai/rag/summarize';
import { AI_MODELS } from '@hr-portal/ai';
import type { BenchQuestion, Corpus } from './types';

/**
 * `--estimate`: requests, tokens and dollars for each bench mode (plan "Cost and request
 * estimate"). No network and no database: cache coverage comes from a lookup the caller passes.
 * Token counts are ceilings from typical prompt sizes, not measurements.
 */

export interface Price {
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens (0 for embeddings). */
  output: number;
}

/**
 * List prices, standard tier, USD per 1M tokens. Recorded from PRICES_SOURCE on PRICES_AS_OF;
 * the estimate says they are list prices as of that date (parent amendment 2).
 */
export const PRICES_AS_OF = '2026-12-13';
export const PRICES_SOURCE = 'https://developers.openai.com/api/docs/pricing';
export const PRICES: Record<'strong' | 'fast' | 'embedding', Price & { model: string }> = {
  // Standard tier, short context (cached-input rates ignored: a ceiling assumes no cache hits).
  strong: { model: AI_MODELS.strong, input: 2.0, output: 10.0 },
  fast: { model: AI_MODELS.fast, input: 0.1, output: 0.5 },
  embedding: { model: AI_MODELS.embedding, input: 0.02, output: 0 },
};

/** Typical sizes per call (tokens), used as ceilings. */
export const CALL_TOKENS = {
  intent: { input: 1_200, output: 150 },
  planner: { input: 2_000, output: 250 },
  answer: { input: 7_000, output: 500 },
  map: { input: 3_200, output: 400 },
  judge: { input: 9_000, output: 1_500 },
  queryEmbedding: { input: 30, output: 0 },
} as const;

/** Query embeddings per step, at most (the question, a compare side or a rewrite, a title). */
const QUERY_EMBEDS_PER_STEP = 3;
const EMBED_BATCH = 96;

export type EstimateMode = 'seed' | 'retrieval' | 'full' | 'calibrate';

export interface EstimateLine {
  label: string;
  tier: 'strong' | 'fast' | 'embedding';
  requests: number;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

export interface Estimate {
  mode: EstimateMode;
  judgeRuns: number;
  lines: Array<EstimateLine>;
  requests: number;
  usd: number;
  pricesAsOf: string;
  pricesSource: string;
}

function line(
  label: string,
  tier: EstimateLine['tier'],
  requests: number,
  inputTokens: number,
  outputTokens: number
): EstimateLine {
  const price = PRICES[tier];
  const usd = (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
  return { label, tier, requests, inputTokens, outputTokens, usd };
}

export interface EstimateInput {
  mode: EstimateMode;
  corpus: Corpus;
  questions: ReadonlyArray<BenchQuestion>;
  /**
   * Index embedding inputs (every note chunk and document chunk): whether each is cached and the
   * source (note or document key) it belongs to.
   */
  indexInputs: ReadonlyArray<{ input: string; cached: boolean; source: string }>;
  calibrationCases: number;
  judgeRuns: number;
}

/** Map calls a summary step can make: its sections, capped (only for notes over the limit). */
function mapCalls(corpus: Corpus, question: BenchQuestion): number {
  if (question.type !== 'summarize') return 0;
  const key = question.steps[0]?.gold[0]?.ref;
  const note = key && 'key' in key ? corpus.notes.find((n) => n.key === key.key) : undefined;
  if (!note || note.text.length <= SINGLE_PASS_MAX) return 0;
  return Math.min(MAX_SECTIONS, Math.ceil(note.text.length / SECTION_CHARS));
}

export function estimate(input: EstimateInput): Estimate {
  const lines: Array<EstimateLine> = [];
  const steps = input.questions.flatMap((q) => q.steps.map((_, i) => ({ q, first: i === 0 })));
  const firstSteps = steps.filter((s) => s.first).length;
  const laterSteps = steps.length - firstSteps;

  if (input.mode === 'seed') {
    const missing = input.indexInputs.filter((i) => !i.cached);
    const tokens = Math.ceil(missing.reduce((sum, i) => sum + i.input.length, 0) / 4);
    // `indexBsbSource` embeds one note at a time: batches are per source.
    const perSource = new Map<string, number>();
    for (const i of missing) perSource.set(i.source, (perSource.get(i.source) ?? 0) + 1);
    const requests = [...perSource.values()].reduce(
      (sum, n) => sum + Math.ceil(n / EMBED_BATCH),
      0
    );
    lines.push(line('index embeddings (uncached chunks)', 'embedding', requests, tokens, 0));
  }
  if (input.mode === 'retrieval' || input.mode === 'full') {
    const queries = steps.length * QUERY_EMBEDS_PER_STEP;
    lines.push(
      line(
        'query embeddings (ceiling; cached on reruns)',
        'embedding',
        queries,
        queries * CALL_TOKENS.queryEmbedding.input,
        0
      ),
      line(
        'intent (first steps)',
        'fast',
        firstSteps,
        firstSteps * CALL_TOKENS.intent.input,
        firstSteps * CALL_TOKENS.intent.output
      ),
      line(
        'planner (follow-up steps)',
        'fast',
        laterSteps,
        laterSteps * CALL_TOKENS.planner.input,
        laterSteps * CALL_TOKENS.planner.output
      )
    );
  }
  if (input.mode === 'full') {
    const maps = input.questions.reduce((sum, q) => sum + mapCalls(input.corpus, q), 0);
    const judged = steps.length * input.judgeRuns;
    lines.push(
      line(
        'answers and reduces',
        'strong',
        steps.length,
        steps.length * CALL_TOKENS.answer.input,
        steps.length * CALL_TOKENS.answer.output
      ),
      line('map passes', 'fast', maps, maps * CALL_TOKENS.map.input, maps * CALL_TOKENS.map.output),
      line(
        `judge (x${input.judgeRuns})`,
        'strong',
        judged,
        judged * CALL_TOKENS.judge.input,
        judged * CALL_TOKENS.judge.output
      )
    );
  }
  if (input.mode === 'calibrate') {
    const judged = input.calibrationCases * input.judgeRuns;
    lines.push(
      line(
        `calibration judge (x${input.judgeRuns})`,
        'strong',
        judged,
        judged * CALL_TOKENS.judge.input,
        judged * CALL_TOKENS.judge.output
      )
    );
  }
  return {
    mode: input.mode,
    judgeRuns: input.judgeRuns,
    lines,
    requests: lines.reduce((sum, l) => sum + l.requests, 0),
    usd: lines.reduce((sum, l) => sum + l.usd, 0),
    pricesAsOf: PRICES_AS_OF,
    pricesSource: PRICES_SOURCE,
  };
}

export function formatEstimate(e: Estimate): string {
  const rows = e.lines.map(
    (l) =>
      `  ${l.label} [${PRICES[l.tier].model}]: ${l.requests} requests, ~${l.inputTokens.toLocaleString('en-US')} in / ~${l.outputTokens.toLocaleString('en-US')} out tokens, ~$${l.usd.toFixed(2)}`
  );
  return [
    `rag-bench estimate (${e.mode}${e.mode === 'full' || e.mode === 'calibrate' ? `, judge runs ${e.judgeRuns}` : ''}): ceilings`,
    ...rows,
    `  total: ${e.requests} requests, ~$${e.usd.toFixed(2)}`,
    `  Prices are OpenAI list prices as of ${e.pricesAsOf} (${e.pricesSource}); actual spend may differ.`,
  ].join('\n');
}
