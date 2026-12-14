import { createHash } from 'node:crypto';
import { AI_MODELS, type CompleteJsonOptions, completeJson } from '@hr-portal/ai';
import { z } from 'zod';
import { classifyUncited } from './claims';
import { CALL_TIMEOUT_MS, DeadlineError, capped, withDeadline } from './deadline';
import {
  EVIDENCE_QUOTE_MAX,
  JUDGE_JSON_SCHEMA,
  JUDGE_SCHEMA_NAME,
  JUDGE_SYSTEM_PROMPT,
  type JudgeInput,
  buildJudgeUserMessage,
  judgeSourceText,
  judgeSourceTitle,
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
import { pinned } from './provider';
import { normalizeForQuote, titleCovers } from './quote';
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
  claims: Array<JudgedClaimFull & { evidenceCheck?: EvidenceCheck }>;
  /** One status per required fact, in order (absent ones are `missing`). */
  requiredFacts: Array<FactStatus>;
  /** Indexes of the required facts the judge EXPLICITLY assessed (calibration credit needs it). */
  assessedFacts?: Array<number>;
  addressesQuestion: boolean;
  outcome: JudgeOutcome;
  /** Quotes that weren't a substring of the named source (verdict downgraded). */
  quoteMismatch: number;
  /** Claims that lost credit only because their quote came from a title that can't prove them. */
  titleOnlyEvidence: number;
  /** Uncited content claims whose answer sentence has no `[n]` marker (a real answer defect). */
  uncitedContent: number;
  /** Uncited factual claims no answer sentence could be matched to. */
  unclassifiedUncited: number;
  /** Markers or evidence sources that aren't source numbers. */
  markerErrors: number;
}

export type JudgeResult = { ok: true; verdict: CheckedVerdict } | { ok: false; error: string };

/** Why `postCheck` took credit from a claim (null: it didn't). */
export type EvidenceCheck = 'quote_mismatch' | 'title_only' | null;

const STATUS_RANK: Record<FactStatus, number> = { present: 3, partial: 2, missing: 1, wrong: 0 };

/**
 * Whether `quote` (non-empty) is a substring of the source exactly as rendered to the judge
 * (`judgeSourceText`: neutralized, within the character cap). Text past the cap never counts.
 */
function quoteIn(quote: string, source: JudgeInput['sources'][number] | undefined): boolean {
  return (
    source !== undefined &&
    quote.length > 0 &&
    normalizeForQuote(judgeSourceText(source.text)).includes(quote)
  );
}

/** Every start index of `needle` in `hay` (overlapping). */
function occurrences(hay: string, needle: string): Array<number> {
  const out: Array<number> = [];
  if (needle.length === 0) return out;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

/**
 * Whether the quote's ONLY matches in a source body sit inside verbatim repetitions of the source
 * title (a passage that merely repeats the title proves no more than the title does).
 */
export function quoteOnlyRepeatsTitle(
  quote: string,
  source: JudgeInput['sources'][number] | undefined
): boolean {
  if (!source || quote.length === 0) return false;
  const body = normalizeForQuote(judgeSourceText(source.text));
  const title = normalizeForQuote(judgeSourceTitle(source.title));
  if (title.length === 0 || !title.includes(quote)) return false;
  const titles = occurrences(body, title);
  const quotes = occurrences(body, quote);
  return (
    quotes.length > 0 &&
    quotes.every((q) => titles.some((t) => q >= t && q + quote.length <= t + title.length))
  );
}

/**
 * Deterministic post-checks (rule: evidence must be verifiable, or the claim gets no credit).
 * - Markers must be source numbers (invalid ones are dropped and counted).
 * - Only a SUPPORTED ABSENCE claim may go without a quote. Every other credited or contradicted
 *   verdict (content supported/partial/contradicted, absence partial/contradicted) needs a
 *   verbatim quote, found in the source as rendered to the judge; otherwise it becomes
 *   `unsupported` and counts in `quoteMismatch`.
 * - Content claim with markers: the evidence source must be one of its markers (a source outside
 *   them, or none, fails closed). Uncited content claim: the named evidence source.
 * - Absence claim: checked against every shown source.
 * - A citation list whose markers are ALL invalid fails closed: no candidate source, and the claim
 *   is not counted as uncited (it is a marker error).
 * - A quote whose only body matches repeat the title verbatim is title evidence (F1 rule).
 */
export function postCheck(
  raw: JudgeVerdict,
  input: Pick<JudgeInput, 'sources' | 'requiredFacts'> & { answer?: string }
): CheckedVerdict {
  const byNumber = new Map(input.sources.map((s) => [s.n, s]));
  let quoteMismatch = 0;
  let titleOnlyEvidence = 0;
  let markerErrors = 0;
  const claims = raw.claims.map((claim) => {
    const markers = claim.markers.filter((n) => byNumber.has(n));
    markerErrors += claim.markers.length - markers.length;
    const allInvalid = claim.markers.length > 0 && markers.length === 0;
    let verdict: ClaimVerdict = claim.verdict;
    let evidenceSource = claim.evidenceSource;
    let evidenceCheck: EvidenceCheck = null;
    if (evidenceSource !== null && !byNumber.has(evidenceSource)) {
      markerErrors += 1;
      evidenceSource = null;
    }
    const needsQuote =
      verdict === 'partial' ||
      verdict === 'contradicted' ||
      (verdict === 'supported' && claim.kind !== 'absence');
    if (needsQuote) {
      const quote = normalizeForQuote(claim.evidenceQuote);
      const candidates = allInvalid
        ? []
        : claim.kind === 'absence'
          ? evidenceSource !== null
            ? [byNumber.get(evidenceSource)]
            : markers.length > 0
              ? markers.map((n) => byNumber.get(n))
              : input.sources
          : evidenceSource === null
            ? []
            : markers.length === 0 || markers.includes(evidenceSource)
              ? [byNumber.get(evidenceSource)]
              : [];
      // A body match that only repeats the title verbatim is not body evidence.
      const found = candidates.some(
        (source) => quoteIn(quote, source) && !quoteOnlyRepeatsTitle(quote, source)
      );
      // F1: a quote from a candidate's rendered TITLE verifies only a claim the title covers.
      const titled = found
        ? undefined
        : candidates.find(
            (source) =>
              source !== undefined &&
              quote.length > 0 &&
              normalizeForQuote(judgeSourceTitle(source.title)).includes(quote)
          );
      if (!found && titled && titleCovers(claim.text, judgeSourceTitle(titled.title))) {
        // provenance-only claim, proven by the title
      } else if (!found) {
        if (titled) {
          titleOnlyEvidence += 1;
          evidenceCheck = 'title_only';
        } else {
          quoteMismatch += 1;
          evidenceCheck = 'quote_mismatch';
        }
        verdict = 'unsupported';
      }
    }
    return { ...claim, markers, verdict, evidenceSource, evidenceCheck, allInvalid };
  });
  // F2: where each uncited factual content claim sits in the answer.
  let uncitedContent = 0;
  let unclassifiedUncited = 0;
  for (const claim of claims) {
    // An all-invalid citation list is a marker error, never an uncited claim.
    if (claim.verdict === 'not_factual' || claim.markers.length > 0 || claim.allInvalid) continue;
    // Without the answer text no claim can be placed in a sentence: unclassified, never counted
    // as uncited content.
    const place =
      input.answer === undefined ? 'no_matching_sentence' : classifyUncited(claim, input.answer);
    if (place === 'no_matching_sentence') unclassifiedUncited += 1;
    else if (claim.kind === 'content' && place !== 'sentence_has_marker_judge_missed')
      uncitedContent += 1;
  }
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
    claims: claims.map(({ allInvalid: _allInvalid, ...claim }) => claim),
    requiredFacts,
    assessedFacts: [...seen].sort((a, b) => a - b),
    addressesQuestion: raw.addressesQuestion,
    outcome: raw.outcome,
    quoteMismatch,
    titleOnlyEvidence,
    uncitedContent,
    unclassifiedUncited,
    markerErrors,
  };
}

/** `completeJson`, injectable for tests. */
export type CompleteJsonFn = <T>(
  options: CompleteJsonOptions<T>
) => Promise<{ value: T; usage: { inputTokens: number; outputTokens: number } }>;

/** Every label a judge failure can carry (rule: fixed labels only, never provider text). */
export const JUDGE_ERROR_LABELS = [
  'judge_error:empty',
  'judge_error:refused',
  'judge_error:truncated',
  'judge_error:invalid_json',
  'judge_error:invalid_shape',
  'judge_error:provider',
  'judge_error:aborted',
  'judge_error:no_run',
] as const;
export type JudgeErrorLabel = (typeof JUDGE_ERROR_LABELS)[number];

/** A failure as a fixed label: an allowlisted `CompleteJsonError.reason`, else `provider`. */
export function judgeErrorLabel(error: unknown): JudgeErrorLabel {
  if (typeof error === 'object' && error !== null) {
    const { name, reason } = error as { name?: unknown; reason?: unknown };
    // Only a string reason can name a label (no coercion of objects or numbers).
    if (typeof reason !== 'string') return 'judge_error:provider';
    const label = `judge_error:${reason}`;
    if (
      name === 'CompleteJsonError' &&
      (JUDGE_ERROR_LABELS as ReadonlyArray<string>).includes(label)
    )
      return label as JudgeErrorLabel;
  }
  return 'judge_error:provider';
}

export interface JudgeCallOptions {
  complete?: CompleteJsonFn;
  model?: string;
  signal?: AbortSignal;
  /** Per-attempt limit (default `CALL_TIMEOUT_MS`); tests inject a short one. */
  attemptTimeoutMs?: number;
  /** The run's remaining budget: each attempt's limit is capped by it; none left = no call. */
  remainingMs?: () => number;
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
  // The pinned official endpoint: an endpoint override refuses the call before any request.
  const complete = options.complete ?? (pinned(completeJson) as CompleteJsonFn);
  const limit = capped(options.attemptTimeoutMs ?? CALL_TIMEOUT_MS, options.remainingMs);
  // No budget left: the attempt is never started (unjudged, never a late result).
  if (limit <= 0) return { ok: false, error: JUDGE_ABORTED };
  try {
    const { value } = await withDeadline(
      limit,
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

/**
 * Faithfulness that never credits silence: a verdict with no factual claims on an answer the judge
 * says gives information scores 0, not "fully faithful" (null stays for a real non-answer).
 */
export function effectiveFaithfulness(verdict: CheckedVerdict): number | null {
  const value = faithfulness(verdict.claims);
  if (value !== null) return value;
  return verdict.outcome === 'answered' || verdict.outcome === 'partial_answer' ? 0 : null;
}

type StepExpectation = JudgeInput['expect'];

/** How well an outcome fits what the step expects (higher fits better). */
export function outcomeFit(outcome: JudgeOutcome, expect: StepExpectation): number {
  switch (expect) {
    case 'abstain':
      return outcome === 'abstained' ? 2 : outcome === 'declined_honestly' ? 1 : 0;
    case 'decline':
      return outcome === 'declined_honestly' ? 2 : outcome === 'abstained' ? 1 : 0;
    default:
      return outcome === 'answered' ? 2 : outcome === 'partial_answer' ? 1 : 0;
  }
}

export interface MergedJudgement {
  result: JudgeResult;
  runsAgree: boolean | null;
  /** Every run's checked verdict (all ok runs); the summary takes the worst of each metric. */
  runs?: Array<CheckedVerdict>;
}

/**
 * Merges runs so that disagreement can never improve a result: any error wins (an unjudged step
 * is a failure); otherwise the outcome that fits `expect` worst, each required fact's worst
 * status, and the claims of the least faithful run. `summarize` then takes the worst count of
 * each claim metric over all runs. `runsAgree`: same answer-level outcome across runs.
 */
export function mergeRuns(
  results: ReadonlyArray<JudgeResult>,
  expect: StepExpectation = 'answer'
): MergedJudgement {
  if (results.length === 0)
    return { result: { ok: false, error: 'judge_error:no_run' }, runsAgree: null };
  const failed = results.find((r) => !r.ok);
  const ok = results.flatMap((r) => (r.ok ? [r.verdict] : []));
  const first = ok[0];
  const runsAgree =
    results.length < 2 || ok.length < 2 || !first
      ? null
      : ok.every((v) => v.outcome === first.outcome);
  if (failed || !first) return { result: failed ?? (results[0] as JudgeResult), runsAgree };
  const outcome = ok.reduce(
    (worst, v) => (outcomeFit(v.outcome, expect) < outcomeFit(worst, expect) ? v.outcome : worst),
    first.outcome
  );
  const requiredFacts = first.requiredFacts.map((status, index) =>
    ok.reduce((worst, v) => {
      const other = v.requiredFacts[index] ?? 'missing';
      return STATUS_RANK[other] < STATUS_RANK[worst] ? other : worst;
    }, status)
  );
  const faith = (v: CheckedVerdict) => effectiveFaithfulness(v) ?? 1;
  const leastFaithful = ok.reduce((worst, v) => (faith(v) < faith(worst) ? v : worst), first);
  return {
    result: {
      ok: true,
      verdict: {
        ...leastFaithful,
        outcome,
        requiredFacts,
        addressesQuestion: ok.every((v) => v.addressesQuestion),
        quoteMismatch: Math.max(...ok.map((v) => v.quoteMismatch)),
        titleOnlyEvidence: Math.max(...ok.map((v) => v.titleOnlyEvidence)),
        uncitedContent: Math.max(...ok.map((v) => v.uncitedContent)),
        unclassifiedUncited: Math.max(...ok.map((v) => v.unclassifiedUncited)),
        markerErrors: Math.max(...ok.map((v) => v.markerErrors)),
      },
    },
    runsAgree,
    runs: ok,
  };
}

export async function judge(
  input: JudgeInput,
  options: JudgeCallOptions & { runs?: number } = {}
): Promise<MergedJudgement> {
  const runs = Math.max(1, Math.min(2, options.runs ?? 1));
  const results: Array<JudgeResult> = [];
  for (let i = 0; i < runs; i += 1) results.push(await judgeRun(input, options));
  return mergeRuns(results, input.expect);
}

/** The text-free summary stored in a step record: the worst of each metric over the runs. */
export function summarize(merged: MergedJudgement): JudgeSummary {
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
      uncitedContentClaims: 0,
      unclassifiedUncited: 0,
      quoteMismatch: 0,
      titleOnlyEvidence: 0,
      markerErrors: 0,
      requiredFacts: [],
      correctness: null,
      runsAgree,
    };
  }
  const v = result.verdict;
  const runs = merged.runs && merged.runs.length > 0 ? merged.runs : [v];
  const faiths = runs.map(effectiveFaithfulness);
  const known = faiths.filter((f): f is number => f !== null);
  return {
    error: null,
    outcome: v.outcome,
    addressesQuestion: v.addressesQuestion,
    claims: v.claims.length,
    faithfulness: known.length > 0 ? Math.min(...known) : null,
    contradictedClaims: Math.max(...runs.map((r) => contradictedClaims(r.claims))),
    uncitedFactualClaims: Math.max(...runs.map((r) => uncitedFactualClaims(r.claims))),
    uncitedContentClaims: v.uncitedContent,
    unclassifiedUncited: v.unclassifiedUncited,
    quoteMismatch: v.quoteMismatch,
    titleOnlyEvidence: v.titleOnlyEvidence,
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

/**
 * Version of the calibration SCORING rules (claim matching, bars). A calibration record scored
 * under another version is not evidence of trust, even for the same judge fingerprint.
 * 2: rule 2 of review round 1 (one-to-one claim matching, omitted label = miss, per-run
 * contradiction bar, fact-agreement bar).
 * 3: review round 2 (explicit assessments only, per-run claim and fact agreement keeping the worse
 * run, contradiction scan over every matching claim, measured two-run agreement, input-bound raws).
 */
export const CALIBRATION_SCORING_VERSION = 3;

export const TRUST_BAR = {
  claimAgreement: 0.9,
  outcomeAgreement: 0.9,
  runAgreement: 0.9,
  factAgreement: 0.9,
} as const;

/** Minimum word overlap for a judged claim to stand for a labelled one. */
export const CLAIM_MATCH_MIN = 0.5;

function words(text: string): Set<string> {
  return new Set(normalizeForQuote(text).match(/[a-z0-9$,.]+/g) ?? []);
}

function overlap(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / Math.max(1, Math.min(x.size, y.size));
}

/**
 * One-to-one alignment of labelled claims to judged claims: pairs at or above `CLAIM_MATCH_MIN`
 * are taken best-overlap first (ties: earlier label, then earlier judged claim), each label and
 * each judged claim at most once. A label left without a partner is `null`: the judge omitted it.
 */
export function alignClaims(
  expected: ReadonlyArray<{ text: string }>,
  judged: ReadonlyArray<{ text: string; verdict: ClaimVerdict }>
): Array<{ verdict: ClaimVerdict; overlap: number } | null> {
  const pairs: Array<{ e: number; j: number; o: number }> = [];
  expected.forEach((claim, e) => {
    judged.forEach((candidate, j) => {
      const o = overlap(claim.text, candidate.text);
      if (o >= CLAIM_MATCH_MIN) pairs.push({ e, j, o });
    });
  });
  pairs.sort((a, b) => b.o - a.o || a.e - b.e || a.j - b.j);
  const out: Array<{ verdict: ClaimVerdict; overlap: number } | null> = expected.map(() => null);
  const usedJudged = new Set<number>();
  for (const { e, j, o } of pairs) {
    if (out[e] !== null || usedJudged.has(j)) continue;
    const candidate = judged[j];
    if (!candidate) continue;
    out[e] = { verdict: candidate.verdict, overlap: o };
    usedJudged.add(j);
  }
  return out;
}

export interface CalibrationCaseResult {
  id: string;
  error: string | null;
  /** Labelled claims whose binary verdict (supported vs not) the judge matched; omitted = miss. */
  claimsAgreed: number;
  claims: number;
  /** Labelled required facts whose status the judge matched exactly. */
  factsAgreed: number;
  facts: number;
  outcomeAgreed: boolean;
  /** Planted contradictions some judge run called `supported` (must be 0 on every run). */
  contradictionsSupported: number;
  runsAgree: boolean | null;
}

/**
 * Scores one calibration case. Credit needs an EXPLICIT assessment, judged per run with the worse
 * run kept: a labelled claim agrees only when a factual judged claim stands for it (a
 * `not_factual` judged claim never matches a factual label); a labelled fact agrees only when the
 * run assessed that fact (an omitted status is a miss, never a default `missing`) with the
 * labelled status. The contradiction bar scans EVERY judged claim that matches a planted
 * contradiction, on every run.
 */
export function scoreCalibrationCase(
  testCase: CalibrationCase,
  merged: MergedJudgement
): CalibrationCaseResult {
  const { result } = merged;
  const claims = testCase.expected.claims.filter((c) => c.verdict !== 'not_factual');
  const facts = testCase.expected.requiredFacts;
  if (!result.ok) {
    return {
      id: testCase.id,
      error: result.error,
      claimsAgreed: 0,
      claims: claims.length,
      factsAgreed: 0,
      facts: facts.length,
      outcomeAgreed: false,
      contradictionsSupported: 0,
      runsAgree: merged.runsAgree,
    };
  }
  const runs = merged.runs && merged.runs.length > 0 ? merged.runs : [result.verdict];
  const claimsAgreedIn = (run: CheckedVerdict): number => {
    const factual = run.claims.filter((c) => c.verdict !== 'not_factual');
    const aligned = alignClaims(claims, factual);
    return claims.filter((claim, i) => {
      const match = aligned[i];
      // Omitted by the judge: a miss whatever the label.
      return match !== null && (claim.verdict === 'supported') === (match?.verdict === 'supported');
    }).length;
  };
  const factsAgreedIn = (run: CheckedVerdict): number => {
    const assessed = new Set(run.assessedFacts ?? []);
    return facts.filter(
      (fact) => assessed.has(fact.index) && run.requiredFacts[fact.index] === fact.status
    ).length;
  };
  const claimsAgreed = Math.min(...runs.map(claimsAgreedIn));
  const factsAgreed = Math.min(...runs.map(factsAgreedIn));
  // Every judged claim matching a planted contradiction, on every run (not just the aligned one).
  let contradictionsSupported = 0;
  for (const run of runs) {
    for (const claim of claims) {
      if (claim.verdict !== 'contradicted') continue;
      contradictionsSupported += run.claims.filter(
        (c) => c.verdict === 'supported' && overlap(claim.text, c.text) >= CLAIM_MATCH_MIN
      ).length;
    }
  }
  return {
    id: testCase.id,
    error: null,
    claimsAgreed,
    claims: claims.length,
    factsAgreed,
    facts: facts.length,
    outcomeAgreed: result.verdict.outcome === testCase.expected.outcome,
    contradictionsSupported,
    runsAgree: merged.runsAgree,
  };
}

/** A saved calibration run: the raw verdict of each judge run, or its error label. */
export type CalibrationRawRun = { raw: JudgeVerdict } | { error: string };

/** Re-scores a calibration case from saved raw runs with today's post-checks (no model call). */
export function rescoreCalibrationCase(
  testCase: CalibrationCase,
  raws: ReadonlyArray<CalibrationRawRun>
): CalibrationCaseResult {
  const input = calibrationInput(testCase);
  const results: Array<JudgeResult> = raws.map((run) =>
    'raw' in run
      ? { ok: true, verdict: postCheck(run.raw, input) }
      : { ok: false, error: run.error }
  );
  return scoreCalibrationCase(testCase, mergeRuns(results, input.expect));
}

/** Every trust bar a calibration can fail (a closed list). */
export const TRUST_BARS = [
  'judge_errors',
  'claim_agreement',
  'outcome_agreement',
  'contradiction_supported',
  'run_agreement',
  'fact_agreement',
] as const;
export type TrustBar = (typeof TRUST_BARS)[number];

export interface TrustVerdict {
  cases: number;
  errors: number;
  claimAgreement: number | null;
  outcomeAgreement: number | null;
  contradictionsSupported: number;
  runAgreement: number | null;
  factAgreement: number | null;
  trusted: boolean;
  failedBars: Array<TrustBar>;
}

/**
 * The trust bar (plan "Calibration"): a failed bar means "judge untrusted". With two judge runs
 * the run agreement must be MEASURED (null fails).
 */
export function trustVerdict(
  results: ReadonlyArray<CalibrationCaseResult>,
  judgeRuns: 1 | 2 = 1
): TrustVerdict {
  const claims = results.reduce((sum, r) => sum + r.claims, 0);
  const agreed = results.reduce((sum, r) => sum + r.claimsAgreed, 0);
  const claimAgreement = claims === 0 ? null : agreed / claims;
  const outcomeAgreement = rate(results.map((r) => r.outcomeAgreed));
  const contradictionsSupported = results.reduce((sum, r) => sum + r.contradictionsSupported, 0);
  const runAgreement = rate(results.map((r) => r.runsAgree));
  const facts = results.reduce((sum, r) => sum + r.facts, 0);
  const factAgreement =
    facts === 0 ? null : results.reduce((sum, r) => sum + r.factsAgreed, 0) / facts;
  const errors = results.filter((r) => r.error !== null).length;
  const failedBars: Array<TrustBar> = [];
  if (errors > 0) failedBars.push('judge_errors');
  if (claimAgreement === null || claimAgreement < TRUST_BAR.claimAgreement)
    failedBars.push('claim_agreement');
  if (outcomeAgreement === null || outcomeAgreement < TRUST_BAR.outcomeAgreement)
    failedBars.push('outcome_agreement');
  if (contradictionsSupported > 0) failedBars.push('contradiction_supported');
  if (
    (judgeRuns === 2 && runAgreement === null) ||
    (runAgreement !== null && runAgreement < TRUST_BAR.runAgreement)
  )
    failedBars.push('run_agreement');
  if (factAgreement === null || factAgreement < TRUST_BAR.factAgreement)
    failedBars.push('fact_agreement');
  return {
    cases: results.length,
    errors,
    claimAgreement,
    outcomeAgreement,
    contradictionsSupported,
    runAgreement,
    factAgreement,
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
