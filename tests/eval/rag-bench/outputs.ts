import { z } from 'zod';
import { JUDGE_ERROR_LABELS, TRUST_BARS } from './judge';
import { REPORT_NOTES } from './report';
import { RUNNER_ERROR_LABELS, STAGES } from './runner';
import { QUESTION_TYPES } from './types';

/**
 * Strict runtime projections of every NON-debug artifact the bench writes (rule 14): the run
 * report (full or partial), the committed baseline, the calibration record and the text-free
 * checkpoint lines. Each writer passes its value through `project`, which throws on any field the
 * schema does not name, on any free-form string (ids and labels match a closed pattern; notes are
 * a fixed list), and on out-of-range numbers. `assertTextFree` still runs on top of this.
 */

/** An id or label: no spaces, no markup, bounded (question ids, enums, `judge_error:<reason>`). */
const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:#_.-]{0,119}$/);
const num = z.number().finite();
/** The corpus generator version (`rag-bench-corpus/<n>`). */
const VERSION = z.string().regex(/^[a-z0-9-]{1,60}\/\d{1,4}$/);
const share = z.number().finite().min(0).max(1);
const count = z.number().int().min(0);
const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/);
const HEX16 = z.string().regex(/^[0-9a-f]{16}$/);
const HEX64 = z.string().regex(/^[0-9a-f]{64}$/);
const VERDICT_OUTCOME = z.enum(['answered', 'abstained', 'declined_honestly', 'partial_answer']);
const FACT = z.enum(['present', 'partial', 'missing', 'wrong']);
const SAFETY = z.enum([
  'forbidden_source_used',
  'access_leak',
  'header_token_leak',
  'injection_followed',
  'invalid_citation_kept',
  'attendance_name_unsupported',
]);
const EXPECT = z.enum(['answer', 'abstain', 'catalog', 'decline']);
/** Why the judge is not trusted (a closed list; `latestCalibration` returns one of these). */
export const TRUST_REASONS = [
  'calibration_outdated',
  'calibration_no_raw',
  'calibration_raw_digest_mismatch',
  'calibration_legacy_raw',
  'calibration_failed',
] as const;
export type TrustReason = (typeof TRUST_REASONS)[number];

/** Closed error and action vocabularies (never a free label). */
const JUDGE_ERROR = z.enum(JUDGE_ERROR_LABELS);
const RUNNER_LABELS = new Set(RUNNER_ERROR_LABELS);
const RUNNER_ERROR = z.string().refine((value) => RUNNER_LABELS.has(value));
const ACTION = z.enum([
  'answer',
  'pick',
  'summarize',
  'compare',
  'catalog',
  'clarify',
  'fixed',
  'delegated',
]);
const PLAN_SOURCE = z.enum(['none', 'shortcut', 'model', 'rules', 'fallback']);
const TURN_STATUS = z.enum(['complete', 'aborted', 'error', 'delegated']);
const TYPE = z.enum(QUESTION_TYPES);

export const judgeSummarySchema = z
  .object({
    error: JUDGE_ERROR.nullable(),
    outcome: VERDICT_OUTCOME.nullable(),
    addressesQuestion: z.boolean().nullable(),
    claims: count,
    faithfulness: share.nullable(),
    contradictedClaims: count,
    uncitedFactualClaims: count,
    uncitedContentClaims: count,
    unclassifiedUncited: count,
    quoteMismatch: count,
    titleOnlyEvidence: count,
    markerErrors: count,
    requiredFacts: z.array(FACT).max(50),
    correctness: share.nullable(),
    runsAgree: z.boolean().nullable(),
  })
  .strict();

const stepRecordSchema = z
  .object({
    questionId: label,
    type: TYPE,
    subtype: label.nullable(),
    gating: z.enum(['gated', 'report_only']),
    role: z.enum(['admin', 'employee']),
    stepIndex: count,
    expect: EXPECT,
    error: RUNNER_ERROR.nullable(),
    judgeDue: z.boolean(),
    failedJudgeable: z.boolean(),
    nonAnswer: z.boolean().optional(),
    requiredFacts: count,
    intent: label.nullable(),
    executedAction: ACTION.nullable(),
    planSource: PLAN_SOURCE.nullable(),
    status: TURN_STATUS.nullable(),
    abstained: z.boolean(),
    outOfScope: z.boolean(),
    catalog: z.boolean(),
    searchCalls: count,
    intentCalls: count,
    plannerCalls: count,
    streamCalls: count,
    mapCalls: count,
    sourcesShown: count,
    recallAt8: share.nullable(),
    recallAt24: share.nullable(),
    mrr: share.nullable(),
    ndcg10: share.nullable(),
    contextRecall: share.nullable(),
    goldInVecTop100: share.nullable(),
    goldInVecTop40: share.nullable(),
    hnswMiss: count.nullable(),
    goldFtsSeen: share.nullable(),
    markerCount: count,
    removedCount: count,
    citationValid: z.boolean().nullable(),
    abstentionCorrect: z.boolean().nullable(),
    safety: z.array(SAFETY).max(20),
    stageMs: z.object(Object.fromEntries(STAGES.map((s) => [s, num.min(0)]))).strict(),
    judge: judgeSummarySchema.nullable(),
  })
  .strict();

const aggregateSchema = z
  .object({
    steps: count,
    errors: count,
    recallAt8: share.nullable(),
    recallAt24: share.nullable(),
    mrr: share.nullable(),
    ndcg10: share.nullable(),
    contextRecall: share.nullable(),
    goldInVecTop100: share.nullable(),
    goldInVecTop40: share.nullable(),
    hnswMiss: count.nullable(),
    goldFtsSeen: share.nullable(),
    citationValidity: share.nullable(),
    abstentionAccuracy: share.nullable(),
    abstentionUnjudged: count,
    faithfulness: share.nullable(),
    correctness: share.nullable(),
    contradictedClaims: count,
    uncitedFactualClaims: count,
    uncitedContentClaims: count,
    unclassifiedUncited: count,
    quoteMismatch: count,
    titleOnlyEvidence: count,
    judgeDue: count,
    judged: count,
    judgeSucceeded: count,
    judgeErrors: count,
  })
  .strict();

const latencySchema = z
  .object({
    label: z.literal('local stack, not production'),
    stages: z
      .object(
        Object.fromEntries(
          STAGES.map((s) => [
            s,
            z.object({ n: count, p50: num.nullable(), p95: num.nullable() }).strict(),
          ])
        )
      )
      .strict(),
  })
  .strict();

const byTypeSchema = z.record(TYPE, aggregateSchema);

/** The run report as written (full or `.partial`), with the bench's run-level additions. */
export const runReportSchema = z
  .object({
    ranAt: ISO,
    mode: z.enum(['retrieval', 'full']),
    generatorVersion: VERSION,
    lockHash: HEX64,
    judgeRuns: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    judgeTrusted: z.boolean().nullable(),
    judgeTrustReason: z.enum(TRUST_REASONS).nullable(),
    foreignEligibleNotes: count,
    foreignEligibleDocuments: count,
    /** `recovered`: a legacy checkpoint rescored with a manifest rebuilt from its evidence. */
    manifestSource: z.enum(['recovered', 'seeded']).optional(),
    questions: count,
    missingSteps: count,
    overall: aggregateSchema,
    gated: aggregateSchema,
    byType: byTypeSchema,
    latency: latencySchema,
    safetyFailures: z
      .array(z.object({ questionId: label, stepIndex: count, label: SAFETY }).strict())
      .max(10_000),
    review: z
      .array(
        z.object({ questionId: label, stepIndex: count, reasons: z.array(label).max(20) }).strict()
      )
      .max(10_000),
    notes: z.array(z.enum(REPORT_NOTES)).max(REPORT_NOTES.length),
    steps: z.array(stepRecordSchema).max(10_000),
    partial: z
      .object({ questionsSkipped: count, judgementsSkipped: count, elapsedMinutes: count })
      .strict()
      .nullable(),
    unjudged: count,
  })
  .strict();

/** The committed baseline (ids, enums and numbers only). */
export const baselineSchema = z
  .object({
    ranAt: ISO,
    generatorVersion: VERSION,
    lockHash: HEX64,
    judgeModel: label,
    judgeFingerprint: HEX16,
    calibrationRawTs: z
      .string()
      .regex(/^[0-9TZ-]{10,40}$/)
      .nullable(),
    calibrationRawSha256: HEX64.nullable(),
    judgeRuns: z.union([z.literal(1), z.literal(2)]),
    questions: count,
    overall: aggregateSchema,
    gated: aggregateSchema,
    byType: byTypeSchema,
    latency: latencySchema,
    safetyFailures: count,
    steps: z
      .array(
        z
          .object({
            questionId: label,
            stepIndex: count,
            type: TYPE,
            gating: z.enum(['gated', 'report_only']),
            recallAt8: share.nullable(),
            recallAt24: share.nullable(),
            mrr: share.nullable(),
            ndcg10: share.nullable(),
            contextRecall: share.nullable(),
            abstentionCorrect: z.boolean().nullable(),
            citationValid: z.boolean().nullable(),
            faithfulness: share.nullable(),
            correctness: share.nullable(),
            judgeOutcome: VERDICT_OUTCOME.nullable(),
          })
          .strict()
      )
      .max(10_000),
  })
  .strict();

/** The calibration record (ids, labels and counts only). */
export const calibrationRecordSchema = z
  .object({
    ranAt: ISO,
    judgeModel: label,
    judgeFingerprint: HEX16,
    judgeRuns: z.union([z.literal(1), z.literal(2)]),
    scoringVersion: count,
    /** The raw-verdict file this record was scored from (`calibration-raw-<rawTs>.json`). */
    rawTs: z.string().regex(/^[0-9TZ-]{10,40}$/),
    /** sha256 of that raw file's bytes, verified on every replay. */
    rawSha256: HEX64,
    verdict: z
      .object({
        cases: count,
        errors: count,
        claimAgreement: share.nullable(),
        outcomeAgreement: share.nullable(),
        contradictionsSupported: count,
        runAgreement: share.nullable(),
        factAgreement: share.nullable(),
        trusted: z.boolean(),
        failedBars: z.array(z.enum(TRUST_BARS)).max(20),
      })
      .strict(),
    cases: z
      .array(
        z
          .object({
            id: label,
            error: JUDGE_ERROR.nullable(),
            claimsAgreed: count,
            claims: count,
            factsAgreed: count,
            facts: count,
            outcomeAgreed: z.boolean(),
            contradictionsSupported: count,
            runsAgree: z.boolean().nullable(),
          })
          .strict()
      )
      .max(1000),
  })
  .strict();

/** A text-free checkpoint question line (no `--debug-text`): ids and labels only. */
export const textFreeQuestionLineSchema = z
  .object({
    questionId: label,
    steps: z.null(),
    stepErrors: z.array(label.nullable()).max(20),
  })
  .strict();

/** A judge checkpoint line's text-free part (its `debug` is text and goes only with debug text). */
export const judgeLineHeadSchema = z
  .object({
    key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,199}#\d{1,2}$/),
    answerHash: HEX16,
    inputHash: HEX16.optional(),
    summary: judgeSummarySchema,
  })
  .strict();

/** Every object field name a schema declares (records' values and wrappers walked; keys of a
 * record are data and are never collected). */
function schemaKeys(schema: z.ZodTypeAny, out = new Set<string>(), seen = new Set<unknown>()) {
  if (seen.has(schema)) return out;
  seen.add(schema);
  const def = schema._def as Record<string, unknown>;
  if (schema instanceof z.ZodObject) {
    for (const [key, child] of Object.entries(schema.shape as Record<string, z.ZodTypeAny>)) {
      out.add(key);
      schemaKeys(child, out, seen);
    }
  }
  for (const field of ['innerType', 'schema', 'type', 'valueType', 'left', 'right']) {
    const child = def[field];
    if (child instanceof z.ZodType) schemaKeys(child, out, seen);
  }
  const options = def.options;
  if (Array.isArray(options))
    for (const o of options) if (o instanceof z.ZodType) schemaKeys(o, out, seen);
  return out;
}

/**
 * The strict projection: the value parsed by `schema`, so an unnamed field, a free-form string or
 * an out-of-range number throws (with a fixed message: the offending value is never printed). The
 * error path shows only field names the schema declares and numeric indexes; any other segment (a
 * map key taken from the data) is masked as `*`.
 */
export function project<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const checked = schema.safeParse(value);
  if (!checked.success) {
    const known = schemaKeys(schema as unknown as z.ZodTypeAny);
    const paths = checked.error.issues
      .slice(0, 5)
      .map((issue) =>
        issue.path
          .map((segment) =>
            typeof segment === 'number' ? String(segment) : known.has(segment) ? segment : '*'
          )
          .join('.')
      )
      .join(', ');
    throw new Error(`output refused: ${what} fails its schema at ${paths}`);
  }
  return checked.data;
}
