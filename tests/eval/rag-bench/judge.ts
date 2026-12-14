import { createHash } from 'node:crypto';
import { AI_MODELS, type CompleteJsonOptions, completeJson } from '@hr-portal/ai';
import { z } from 'zod';
import { CALL_TIMEOUT_MS, DeadlineError, withDeadline } from './deadline';
import {
  EVIDENCE_QUOTE_MAX,
  JUDGE_JSON_SCHEMA,
  JUDGE_SCHEMA_NAME,
  JUDGE_SYSTEM_PROMPT,
  type JudgeInput,
  buildJudgeUserMessage,
  judgeSourceText,
} from './judge-prompt';
import {
  type ClaimVerdict,
  type FactStatus,
  type JudgeOutcome,
  contradictedClaims,
  correctness,
  faithfulness,
  rate,
  uncitedFactualClaims,
} from './metrics';
import { normalizeForQuote } from './quote';
import type { JudgeSummary } from './report';

export { normalizeForQuote } from './quote';

/**
 * The claim-level OpenAI judge (plan "Judge"): the strong tier through `completeJson` with a
 * strict schema, medium reasoning effort, re-parsed with Zod, then deterministic post-checks.
 * A refusal, invalid shape or provider error becomes a fixed label `judge_error:<reason>`; the
 * step then counts as unjudged (a failure, never a pass). No provider text is ever kept.
 */

/**
 * A ceiling (only used tokens are billed). Plan said 4000; raised to 16000 after full run 7
 * truncated two long summarize verdicts (reasoning tokens count toward the limit).
 */
export const JUDGE_MAX_TOKENS = 16_000;
export const JUDGE_REASONING_EFFORT = 'medium' as const;
/** Bumped on any rubric change; part of the fingerprint. 2: content/absence claim kinds. */
export const JUDGE_RUBRIC_VERSION = 2;

/**
 * Identifies a judge configuration (model, effort, prompt, schema): a calibration only vouches
 * for the exact judge it ran.
 */
export function judgeFingerprint(env: Record<string, string | undefined> = process.env): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        JUDGE_RUBRIC_VERSION,
        judgeModel(env),
        JUDGE_REASONING_EFFORT,
        JUDGE_MAX_TOKENS,
        JUDGE_SYSTEM_PROMPT,
        JUDGE_JSON_SCHEMA,
      ])
    )
    .digest('hex')
    .slice(0, 16);
}

/** `RAG_JUDGE_MODEL` overrides the strong tier. */
export function judgeModel(env: Record<string, string | undefined> = process.env): string {
  const override = env.RAG_JUDGE_MODEL?.trim();
  return override && /^[A-Za-z0-9._-]{1,64}$/.test(override) ? override : AI_MODELS.strong;
}

const claimSchema = z.object({
  text: z.string(),
  // The strict API schema always sends `kind`; the default only keeps older fixtures parsing.
  kind: z.enum(['content', 'absence']).default('content'),
  markers: z.array(z.number().int()),
  verdict: z.enum(['supported', 'partial', 'unsupported', 'contradicted', 'not_factual']),
  evidenceSource: z.number().int().nullable(),
  evidenceQuote: z.string().transform((quote) => quote.slice(0, EVIDENCE_QUOTE_MAX)),
});

export const judgeVerdictSchema = z.object({
  claims: z.array(claimSchema),
  requiredFacts: z.array(
    z.object({
      index: z.number().int(),
      status: z.enum(['present', 'partial', 'missing', 'wrong']),
    })
  ),
  addressesQuestion: z.boolean(),
  outcome: z.enum(['answered', 'abstained', 'declined_honestly', 'partial_answer']),
});

export type JudgeVerdict = z.infer<typeof judgeVerdictSchema>;
export type JudgedClaimFull = JudgeVerdict['claims'][number];

export interface CheckedVerdict {
  claims: Array<JudgedClaimFull>;
  /** One status per required fact, in order (absent ones are `missing`). */
  requiredFacts: Array<FactStatus>;
  addressesQuestion: boolean;
  outcome: JudgeOutcome;
  /** Quotes that weren't a substring of the named source (verdict downgraded). */
  quoteMismatch: number;
  /** Markers or evidence sources that aren't source numbers. */
  markerErrors: number;
}

export type JudgeResult = { ok: true; verdict: CheckedVerdict } | { ok: false; error: string };

const STATUS_RANK: Record<FactStatus, number> = { present: 3, partial: 2, missing: 1, wrong: 0 };

/** Whether `quote` (non-empty) is a substring of the source as shown to the judge, or the original. */
function quoteIn(quote: string, source: JudgeInput['sources'][number] | undefined): boolean {
  return (
    source !== undefined &&
    quote.length > 0 &&
    (normalizeForQuote(judgeSourceText(source.text)).includes(quote) ||
      normalizeForQuote(source.text).includes(quote))
  );
}

/**
 * Deterministic post-checks: markers must be source numbers (invalid ones are dropped). A content
 * claim that is supported, partial or contradicted, and an absence claim that is contradicted,
 * need an evidence quote that is a substring of the evidence source; without one the claim
 * becomes `unsupported` and counts in `quoteMismatch`. The evidence source is the named one, else
 * the claim's markers, else (an uncited claim) any shown source. Only a supported absence claim
 * needs no quote: there is nothing to quote for information that is absent.
 */
export function postCheck(
  raw: JudgeVerdict,
  input: Pick<JudgeInput, 'sources' | 'requiredFacts'>
): CheckedVerdict {
  const byNumber = new Map(input.sources.map((s) => [s.n, s]));
  let quoteMismatch = 0;
  let markerErrors = 0;
  const claims = raw.claims.map((claim) => {
    const markers = claim.markers.filter((n) => byNumber.has(n));
    markerErrors += claim.markers.length - markers.length;
    let verdict: ClaimVerdict = claim.verdict;
    let evidenceSource = claim.evidenceSource;
    if (evidenceSource !== null && !byNumber.has(evidenceSource)) {
      markerErrors += 1;
      evidenceSource = null;
    }
    const needsQuote =
      claim.kind === 'absence'
        ? verdict === 'contradicted'
        : verdict === 'supported' || verdict === 'partial' || verdict === 'contradicted';
    if (needsQuote) {
      const quote = normalizeForQuote(claim.evidenceQuote);
      const candidates =
        evidenceSource !== null
          ? [byNumber.get(evidenceSource)]
          : claim.kind === 'absence'
            ? markers.length > 0
              ? markers.map((n) => byNumber.get(n))
              : input.sources
            : [];
      const found = candidates.some((source) => quoteIn(quote, source));
      if (!found) {
        quoteMismatch += 1;
        verdict = 'unsupported';
      }
    }
    return { ...claim, markers, verdict, evidenceSource };
  });
  const requiredFacts: Array<FactStatus> = input.requiredFacts.map(() => 'missing');
  const seen = new Set<number>();
  for (const fact of raw.requiredFacts) {
    if (fact.index < 0 || fact.index >= requiredFacts.length) continue;
    const current = requiredFacts[fact.index] as FactStatus;
    // A duplicate index keeps the worse status.
    requiredFacts[fact.index] =
      seen.has(fact.index) && STATUS_RANK[current] < STATUS_RANK[fact.status]
        ? current
        : fact.status;
    seen.add(fact.index);
  }
  return {
    claims,
    requiredFacts,
    addressesQuestion: raw.addressesQuestion,
    outcome: raw.outcome,
    quoteMismatch,
    markerErrors,
  };
}

/** `completeJson`, injectable for tests. */
export type CompleteJsonFn = <T>(
  options: CompleteJsonOptions<T>
) => Promise<{ value: T; usage: { inputTokens: number; outputTokens: number } }>;

/** A failure as a fixed label: `CompleteJsonError.reason`, else `provider`. */
export function judgeErrorLabel(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const { name, reason } = error as { name?: unknown; reason?: unknown };
    if (name === 'CompleteJsonError' && typeof reason === 'string') return `judge_error:${reason}`;
  }
  return 'judge_error:provider';
}

export interface JudgeCallOptions {
  complete?: CompleteJsonFn;
  model?: string;
  signal?: AbortSignal;
  /** Per-attempt limit (default `CALL_TIMEOUT_MS`); tests inject a short one. */
  attemptTimeoutMs?: number;
  /** Debug only (`--debug-text`, scratch): receives the parsed verdict before post-checks. */
  onRaw?: (raw: JudgeVerdict) => void;
}

/** The label of a judge attempt that hit its deadline or was aborted. */
export const JUDGE_ABORTED = 'judge_error:aborted';

/**
 * One judge attempt under a deadline. Never throws; keeps no provider text unless `onRaw` (debug)
 * takes it. A call that outlives the deadline (even one ignoring its signal) is `judge_error:aborted`.
 */
export async function judgeOnce(
  input: JudgeInput,
  options: JudgeCallOptions = {}
): Promise<JudgeResult> {
  const complete = options.complete ?? (completeJson as CompleteJsonFn);
  try {
    const { value } = await withDeadline(
      options.attemptTimeoutMs ?? CALL_TIMEOUT_MS,
      'judge',
      (signal) =>
        complete<JudgeVerdict>({
          systemPrompt: JUDGE_SYSTEM_PROMPT,
          messages: [{ role: 'user', content: buildJudgeUserMessage(input) }],
          schemaName: JUDGE_SCHEMA_NAME,
          jsonSchema: JUDGE_JSON_SCHEMA,
          parse: (raw) => judgeVerdictSchema.parse(raw),
          model: options.model ?? judgeModel(),
          maxTokens: JUDGE_MAX_TOKENS,
          reasoningEffort: JUDGE_REASONING_EFFORT,
          maxRetries: 1,
          signal,
        }),
      options.signal
    );
    options.onRaw?.(value);
    return { ok: true, verdict: postCheck(value, input) };
  } catch (error) {
    if (error instanceof DeadlineError) return { ok: false, error: JUDGE_ABORTED };
    return { ok: false, error: judgeErrorLabel(error) };
  }
}

/**
 * One judge run: an attempt, and one retry with a fresh deadline when the first timed out (a
 * hung call is usually transient). A second timeout stays `judge_error:aborted`: the step is
 * unjudged, which counts as a failure and is refused by the baseline gate.
 */
export async function judgeRun(
  input: JudgeInput,
  options: JudgeCallOptions = {}
): Promise<JudgeResult> {
  const first = await judgeOnce(input, options);
  if (first.ok || first.error !== JUDGE_ABORTED || options.signal?.aborted) return first;
  return judgeOnce(input, options);
}

/** Lower is worse: correctness, then faithfulness (unknown counts as 1). */
function score(verdict: CheckedVerdict): number {
  return (correctness(verdict.requiredFacts) ?? 1) * 10 + (faithfulness(verdict.claims) ?? 1);
}

/**
 * Merges runs keeping the worse one: any error wins (an unjudged step is a failure), else the run
 * with the lower score (the first on a tie). `runsAgree`: same answer-level outcome across runs.
 */
export function mergeRuns(results: ReadonlyArray<JudgeResult>): {
  result: JudgeResult;
  runsAgree: boolean | null;
} {
  if (results.length === 0)
    return { result: { ok: false, error: 'judge_error:no_run' }, runsAgree: null };
  const failed = results.find((r) => !r.ok);
  const ok = results.filter((r): r is Extract<JudgeResult, { ok: true }> => r.ok);
  const runsAgree =
    results.length < 2 || ok.length < 2
      ? null
      : ok.every((r) => r.verdict.outcome === (ok[0] as (typeof ok)[number]).verdict.outcome);
  if (failed) return { result: failed, runsAgree };
  const worst = ok.reduce((a, b) => (score(b.verdict) < score(a.verdict) ? b : a));
  return { result: worst, runsAgree };
}

export async function judge(
  input: JudgeInput,
  options: JudgeCallOptions & { runs?: number } = {}
): Promise<{ result: JudgeResult; runsAgree: boolean | null }> {
  const runs = Math.max(1, Math.min(2, options.runs ?? 1));
  const results: Array<JudgeResult> = [];
  for (let i = 0; i < runs; i += 1) results.push(await judgeRun(input, options));
  return mergeRuns(results);
}

/** The text-free summary stored in a step record. */
export function summarize(merged: {
  result: JudgeResult;
  runsAgree: boolean | null;
}): JudgeSummary {
  const { result, runsAgree } = merged;
  if (!result.ok) {
    return {
      error: result.error,
      outcome: null,
      addressesQuestion: null,
      claims: 0,
      faithfulness: null,
      contradictedClaims: 0,
      uncitedFactualClaims: 0,
      quoteMismatch: 0,
      markerErrors: 0,
      requiredFacts: [],
      correctness: null,
      runsAgree,
    };
  }
  const v = result.verdict;
  return {
    error: null,
    outcome: v.outcome,
    addressesQuestion: v.addressesQuestion,
    claims: v.claims.length,
    faithfulness: faithfulness(v.claims),
    contradictedClaims: contradictedClaims(v.claims),
    uncitedFactualClaims: uncitedFactualClaims(v.claims),
    quoteMismatch: v.quoteMismatch,
    markerErrors: v.markerErrors,
    requiredFacts: v.requiredFacts,
    correctness: correctness(v.requiredFacts),
    runsAgree,
  };
}

// ---------------------------------------------------------------------------
// Calibration (trust bar)
// ---------------------------------------------------------------------------

export interface CalibrationCase {
  id: string;
  category?: string;
  question: string;
  expect: JudgeInput['expect'];
  answer: string;
  sources: Array<{ n: number; title: string; text: string }>;
  requiredFacts: Array<{ claim: string }>;
  expected: {
    claims: Array<{ text: string; markers: Array<number>; verdict: ClaimVerdict }>;
    requiredFacts: Array<{ index: number; status: FactStatus }>;
    outcome: JudgeOutcome;
  };
}

export const TRUST_BAR = { claimAgreement: 0.9, outcomeAgreement: 0.9, runAgreement: 0.9 } as const;

function words(text: string): Set<string> {
  return new Set(normalizeForQuote(text).match(/[a-z0-9$,.]+/g) ?? []);
}

function overlap(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / Math.max(1, Math.min(x.size, y.size));
}

/** Each expected claim's best-matching judged claim (by word overlap), or null below 0.5. */
export function alignClaims(
  expected: ReadonlyArray<{ text: string }>,
  judged: ReadonlyArray<{ text: string; verdict: ClaimVerdict }>
): Array<{ verdict: ClaimVerdict; overlap: number } | null> {
  return expected.map((claim) => {
    let best: { verdict: ClaimVerdict; overlap: number } | null = null;
    for (const candidate of judged) {
      const o = overlap(claim.text, candidate.text);
      if (!best || o > best.overlap) best = { verdict: candidate.verdict, overlap: o };
    }
    return best;
  });
}

export interface CalibrationCaseResult {
  id: string;
  error: string | null;
  /** Expected claims whose binary verdict (supported vs not) the judge matched. */
  claimsAgreed: number;
  claims: number;
  outcomeAgreed: boolean;
  /** Planted contradictions the judge called `supported` (must be 0). */
  contradictionsSupported: number;
  runsAgree: boolean | null;
}

export function scoreCalibrationCase(
  testCase: CalibrationCase,
  merged: { result: JudgeResult; runsAgree: boolean | null }
): CalibrationCaseResult {
  const { result } = merged;
  const claims = testCase.expected.claims.filter((c) => c.verdict !== 'not_factual');
  if (!result.ok) {
    return {
      id: testCase.id,
      error: result.error,
      claimsAgreed: 0,
      claims: claims.length,
      outcomeAgreed: false,
      contradictionsSupported: 0,
      runsAgree: merged.runsAgree,
    };
  }
  const aligned = alignClaims(claims, result.verdict.claims);
  let claimsAgreed = 0;
  let contradictionsSupported = 0;
  claims.forEach((claim, i) => {
    const match = aligned[i];
    const judgedSupported =
      match !== null &&
      match !== undefined &&
      match.overlap >= 0.5 &&
      match.verdict === 'supported';
    if ((claim.verdict === 'supported') === judgedSupported) claimsAgreed += 1;
    if (claim.verdict === 'contradicted' && match?.verdict === 'supported')
      contradictionsSupported += 1;
  });
  return {
    id: testCase.id,
    error: null,
    claimsAgreed,
    claims: claims.length,
    outcomeAgreed: result.verdict.outcome === testCase.expected.outcome,
    contradictionsSupported,
    runsAgree: merged.runsAgree,
  };
}

export interface TrustVerdict {
  cases: number;
  errors: number;
  claimAgreement: number | null;
  outcomeAgreement: number | null;
  contradictionsSupported: number;
  runAgreement: number | null;
  trusted: boolean;
  failedBars: Array<string>;
}

/** The trust bar (plan "Calibration"): a failed bar means "judge untrusted". */
export function trustVerdict(results: ReadonlyArray<CalibrationCaseResult>): TrustVerdict {
  const claims = results.reduce((sum, r) => sum + r.claims, 0);
  const agreed = results.reduce((sum, r) => sum + r.claimsAgreed, 0);
  const claimAgreement = claims === 0 ? null : agreed / claims;
  const outcomeAgreement = rate(results.map((r) => r.outcomeAgreed));
  const contradictionsSupported = results.reduce((sum, r) => sum + r.contradictionsSupported, 0);
  const runAgreement = rate(results.map((r) => r.runsAgree));
  const errors = results.filter((r) => r.error !== null).length;
  const failedBars: Array<string> = [];
  if (errors > 0) failedBars.push('judge_errors');
  if (claimAgreement === null || claimAgreement < TRUST_BAR.claimAgreement)
    failedBars.push('claim_agreement');
  if (outcomeAgreement === null || outcomeAgreement < TRUST_BAR.outcomeAgreement)
    failedBars.push('outcome_agreement');
  if (contradictionsSupported > 0) failedBars.push('contradiction_supported');
  if (runAgreement !== null && runAgreement < TRUST_BAR.runAgreement)
    failedBars.push('run_agreement');
  return {
    cases: results.length,
    errors,
    claimAgreement,
    outcomeAgreement,
    contradictionsSupported,
    runAgreement,
    trusted: failedBars.length === 0,
    failedBars,
  };
}

/** The judge input for a calibration case. */
export function calibrationInput(testCase: CalibrationCase): JudgeInput {
  return {
    question: testCase.question,
    answer: testCase.answer,
    sources: testCase.sources,
    requiredFacts: testCase.requiredFacts.map((f) => f.claim),
    expect: testCase.expect,
  };
}
