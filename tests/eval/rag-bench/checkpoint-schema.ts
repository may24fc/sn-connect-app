import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/**
 * Checkpoint and debug-record schemas plus path confinement, with no model or app imports, so the
 * offline analyser (plain `tsx`) can validate its inputs with the same rules as the bench.
 */

/**
 * Confines `target` strictly inside the trusted root `base`, with NO links anywhere below it: the
 * root itself and every path component down to the leaf are lstat-ed (without following links)
 * and any symlink or junction, existing or dangling, is refused. This runs before any mkdir, read,
 * append or write of the path. Returns the absolute (unresolved) path.
 *
 * ACCEPTED RISK: this is validate-then-use. A local process that swaps a path component for a link
 * between this check and the later open is not prevented (the bench runs on a developer machine
 * whose user already owns the output directory; same-user tampering is out of the threat model).
 */
export function confinePath(base: string, target: string): string {
  const root = path.resolve(base);
  const abs = path.resolve(target);
  const rel = path.relative(root, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('path refused: outside the bench output directory');
  }
  if (isLink(root)) throw new Error('path refused: a link in the path');
  mkdirSync(root, { recursive: true });
  let current = root;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch (error) {
      // A missing component: nothing below it exists either.
      if ((error as { code?: unknown }).code === 'ENOENT') break;
      throw new Error('path refused: unreadable path component');
    }
    if (stat.isSymbolicLink()) throw new Error('path refused: a link in the path');
  }
  return abs;
}

/** True when `file` is itself a link (lstat sees it even when its target is missing). */
function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

export const TS = /^[0-9TZ-]{10,40}$/;
export const HEX16 = /^[0-9a-f]{16}$/;

export const metaSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    ts: z.string().regex(TS),
    lockHash: z.string().regex(/^[0-9a-f]{64}$/),
    manifestHash: z.string().regex(HEX16),
    judgeFingerprint: z.string().regex(HEX16),
    judgeRuns: z.union([z.literal(1), z.literal(2)]),
    debugText: z.boolean(),
    corpusSource: z.enum(['fictional', 'real']),
    questionIds: z.array(z.string().min(1).max(200)).max(2000),
    questionSetHash: z.string().regex(HEX16).optional(),
    /** The step-scoring rules the checkpoint's judge summaries were made under. */
    scoringVersion: z.number().int().min(1).max(1000).optional(),
  })
  .strict()
  .refine((m) => m.version === 1 || m.questionSetHash !== undefined, 'v2 needs questionSetHash');

export const bounded = (max: number) => z.string().max(max);

/** A checkpoint's stored seed manifest (`manifest.json`): ids, versions and revisions, no text. */
export const storedManifestSchema = z
  .object({
    lockHash: z.string().regex(/^[0-9a-f]{64}$/),
    notes: z.record(
      z.string().max(120),
      z
        .object({
          id: z.string().uuid(),
          driveFileId: z.string().regex(/^ragbench-[0-9a-f]{8}-[a-z0-9][a-z0-9:-]{0,119}$/),
          version: z.string().max(40),
          revision: z.number().int().min(1),
        })
        .strict()
    ),
    documents: z.record(z.string().max(120), z.object({ id: z.string().uuid() }).strict()),
  })
  .strict();
export const numbers = (max: number) => z.array(z.number().finite()).max(max);
export const evidenceSchema = z
  .object({
    questionId: bounded(200),
    stepIndex: z.number().int().min(0).max(20),
    question: bounded(4000),
    expect: z.enum(['answer', 'abstain', 'decline', 'catalog']),
    role: z.enum(['admin', 'employee']),
    // The production TurnOutcome: its core fields checked, the rest kept as stored (bounded size).
    outcome: z
      .object({
        status: z.enum(['complete', 'aborted', 'error', 'delegated']),
        text: bounded(200_000),
        sources: z
          .array(
            z
              .object({ n: z.number().int(), sourceId: bounded(100), title: bounded(1000) })
              .passthrough()
          )
          .max(200),
        valid: numbers(500),
        abstained: z.boolean(),
      })
      .passthrough()
      .nullable(),
    streamed: bounded(400_000),
    frameNumbers: numbers(500),
    searches: z
      .array(
        z
          .object({
            queryText: bounded(4000),
            sourceIds: z.array(bounded(100)).max(2000).nullable(),
            embedding: numbers(4096),
            rows: z.array(z.object({}).passthrough()).max(1000),
          })
          .passthrough()
      )
      .max(100),
    streamPrompts: z
      .array(z.object({ systemPrompt: bounded(400_000), user: bounded(400_000) }).strict())
      .max(50),
    mapCalls: z
      .array(
        z
          .object({
            input: bounded(400_000),
            output: bounded(100_000),
            sourceId: bounded(100).nullable().optional(),
          })
          .strict()
      )
      .max(200),
    intentCalls: z.number().int().min(0).max(100),
    plannerCalls: z.number().int().min(0).max(100),
    timings: z.record(numbers(1000)),
    error: bounded(100).nullable(),
  })
  .passthrough();

const VERDICTS = ['supported', 'partial', 'unsupported', 'contradicted', 'not_factual'] as const;
const EXPECTS = ['answer', 'abstain', 'decline', 'catalog'] as const;

/** A raw judge verdict as stored (the API schema, bounded). */
const rawVerdictSchema = z
  .object({
    claims: z
      .array(
        z
          .object({
            text: bounded(4000),
            kind: z.enum(['content', 'absence']).optional(),
            markers: numbers(100),
            verdict: z.enum(VERDICTS),
            evidenceSource: z.number().int().nullable(),
            evidenceQuote: bounded(4000),
          })
          .strict()
      )
      .max(200),
    requiredFacts: z
      .array(
        z
          .object({
            index: z.number().int(),
            status: z.enum(['present', 'partial', 'missing', 'wrong']),
          })
          .strict()
      )
      .max(50),
    addressesQuestion: z.boolean(),
    outcome: z.enum(['answered', 'abstained', 'declined_honestly', 'partial_answer']),
  })
  .strict();

/** One judged step's debug record (text: debug-text runs only), every enum checked. */
export const judgeDebugEntrySchema = z
  .object({
    questionId: bounded(200),
    stepIndex: z.number().int().min(0).max(20),
    type: bounded(100),
    input: z
      .object({
        question: bounded(4000),
        answer: bounded(200_000),
        sources: z
          .array(
            z.object({ n: z.number().int(), title: bounded(1000), text: bounded(400_000) }).strict()
          )
          .max(200),
        requiredFacts: z.array(bounded(2000)).max(50),
        expect: z.enum(EXPECTS),
      })
      .strict(),
    error: bounded(100).nullable(),
    runs: z
      .array(
        z
          .object({
            raw: rawVerdictSchema,
            claims: z
              .array(
                z
                  .object({
                    text: bounded(4000),
                    kind: z.enum(['content', 'absence']),
                    markers: numbers(100),
                    evidenceSource: z.number().int().nullable(),
                    evidenceQuote: bounded(4000),
                    rawVerdict: z.enum(VERDICTS),
                    checkedVerdict: z.enum(VERDICTS).nullable(),
                    quoteDowngraded: z.boolean(),
                    titleOnly: z.boolean().optional(),
                    uncitedFactual: z.boolean(),
                  })
                  .strict()
              )
              .max(200),
          })
          .strict()
      )
      .max(2),
  })
  .strict();

export const questionLineSchema = z
  .object({
    questionId: bounded(200),
    steps: z.array(evidenceSchema).max(20).nullable(),
    stepErrors: z.array(bounded(100).nullable()).max(20),
  })
  .strict();

export const judgeLineSchema = z
  .object({
    key: z.string().regex(/^[^#\s]{1,200}#\d{1,2}$/),
    answerHash: z.string().regex(HEX16),
    inputHash: z.string().regex(HEX16).optional(),
    summary: z.object({ error: bounded(100).nullable() }).passthrough(),
    debug: judgeDebugEntrySchema.nullable(),
  })
  .strict();

/** Max bytes of one checkpoint file read back (a bound, not an expected size). */
export const MAX_CHECKPOINT_BYTES = 1_000_000_000;

/**
 * Reads and parses a JSON input file. Every failure (missing, unreadable, too large, not JSON) is a
 * fixed `input refused: <what> ...` message: no file content or parser text ever reaches an error.
 */
export function readJsonInput(
  file: string,
  what: string,
  maxBytes = MAX_CHECKPOINT_BYTES
): unknown {
  return parseJsonBytes(readBoundedBytes(file, what, maxBytes), what);
}

/**
 * ONE bounded read of a JSON input: the parsed value and the sha256 of the SAME bytes, so a
 * digest can never describe different bytes from the ones parsed (no second, unbounded read).
 */
export function readJsonInputDigested(
  file: string,
  what: string,
  maxBytes = MAX_CHECKPOINT_BYTES
): { value: unknown; sha256: string } {
  const bytes = readBoundedBytes(file, what, maxBytes);
  return {
    value: parseJsonBytes(bytes, what),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function readBoundedBytes(file: string, what: string, maxBytes: number): Buffer {
  try {
    if (statSync(file).size > maxBytes) throw new Error('too large');
    const bytes = readFileSync(file);
    // The size limit holds for the bytes actually read, not only the size stat saw.
    if (bytes.length > maxBytes) throw new Error('too large');
    return bytes;
  } catch {
    throw new Error(`input refused: ${what} is missing, unreadable or too large`);
  }
}

function parseJsonBytes(bytes: Buffer, what: string): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`input refused: ${what} is not valid JSON`);
  }
}

/** `readJsonInput` plus a schema check (fixed message on failure). */
export function readJsonChecked<T>(
  file: string,
  what: string,
  schema: z.ZodType<T>,
  maxBytes = MAX_CHECKPOINT_BYTES
): T {
  const checked = schema.safeParse(readJsonInput(file, what, maxBytes));
  if (!checked.success) throw new Error(`input refused: ${what} fails its schema`);
  return checked.data;
}
