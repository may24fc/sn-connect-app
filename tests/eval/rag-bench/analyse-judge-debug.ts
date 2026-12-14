/**
 * Offline analysis of judge debug records (no model calls): classifies every claim the judge's
 * quote check downgraded and every uncited factual claim, to tell real answer defects from judge
 * or normalization artifacts.
 *
 *   pnpm eval:rag:bench:analyse <checkpoint-dir | judge-debug-<ts>.json> [--examples]
 *
 * Input exists only for a `--debug-text` run (fictional corpus, scratch). Prints counts per class;
 * `--examples` also prints a sample of claim text to the local terminal (fictional data only).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { JudgeDebugClaim, JudgeDebugEntry, JudgeLine } from './checkpoint';
import {
  confinePath,
  judgeDebugEntrySchema,
  judgeLineSchema,
  metaSchema,
  readJsonInput,
} from './checkpoint-schema';
import { type UncitedClass, classifyUncited, coverage, words } from './claims';
import { normalizeForQuote } from './quote';

export { classifyUncited } from './claims';

export type MismatchClass =
  | 'empty_quote'
  | 'no_or_bad_source'
  | 'no_or_bad_source_but_quote_exists'
  | 'quote_in_title'
  | 'quote_in_other_source'
  | 'unicode_folding'
  | 'ellipsis_joined'
  | 'punctuation_or_linebreak'
  | 'number_format'
  | 'paraphrase_close'
  | 'not_in_source';

export type { UncitedClass } from './claims';

/** Wider folding than `normalizeForQuote`: candidate artifacts a fix could absorb. */
function wide(text: string): string {
  return normalizeForQuote(
    text
      .replace(/[‚‛′´`]/g, "'")
      .replace(/[„‟″«»]/g, '"')
      .replace(/[‐‑‒―−]/g, '-')
      .replace(/[（［]/g, '(')
      .replace(/[）］]/g, ')')
      .replace(/[  ]/g, ' ')
  );
}

function loose(text: string): string {
  return normalizeForQuote(text)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Digit groups joined: "12 000" and "12,000" both read "12000". */
function digits(text: string): string {
  return loose(text).replace(/(\d) (?=\d{3}\b)/g, '$1');
}

type Source = JudgeDebugEntry['input']['sources'][number];

/** Why a downgraded claim's quote failed the substring check. Ordered: first match wins. */
export function classifyMismatch(
  claim: Pick<JudgeDebugClaim, 'evidenceQuote' | 'evidenceSource'>,
  sources: ReadonlyArray<Source>
): MismatchClass {
  const quote = claim.evidenceQuote;
  if (quote.trim() === '') return 'empty_quote';
  const q = normalizeForQuote(quote);
  const named = sources.find((s) => s.n === claim.evidenceSource);
  const inAny = sources.some((s) => normalizeForQuote(s.text).includes(q));
  if (!named) return inAny ? 'no_or_bad_source_but_quote_exists' : 'no_or_bad_source';
  const text = named.text;
  if (normalizeForQuote(named.title).includes(q)) return 'quote_in_title';
  if (inAny) return 'quote_in_other_source';
  if (wide(text).includes(wide(quote))) return 'unicode_folding';
  const parts = quote
    .split(/\.\.\.|…/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (
    parts.length > 1 &&
    parts.every((p) => normalizeForQuote(text).includes(normalizeForQuote(p)))
  )
    return 'ellipsis_joined';
  if (loose(text).includes(loose(quote))) return 'punctuation_or_linebreak';
  if (digits(text).includes(digits(quote))) return 'number_format';
  if (coverage(words(quote), words(text)) >= 0.8) return 'paraphrase_close';
  return 'not_in_source';
}

export interface Analysis {
  steps: number;
  claims: number;
  quoteDowngraded: number;
  /** Claims that lost credit only because their quote came from a title (F1). */
  titleOnly: number;
  uncitedFactual: number;
  mismatch: Partial<Record<MismatchClass, number>>;
  uncited: Partial<Record<UncitedClass, number>>;
  /** Uncited claims by class and checked verdict, e.g. `sentence_uncited_in_answer:supported`. */
  uncitedByVerdict: Record<string, number>;
}

/** Counts per class over every run of every judged step (text never leaves this function). */
export function analyse(entries: ReadonlyArray<JudgeDebugEntry>): Analysis {
  const out: Analysis = {
    steps: entries.length,
    claims: 0,
    quoteDowngraded: 0,
    titleOnly: 0,
    uncitedFactual: 0,
    mismatch: {},
    uncited: {},
    uncitedByVerdict: {},
  };
  for (const entry of entries) {
    for (const run of entry.runs) {
      for (const claim of run.claims) {
        out.claims += 1;
        if (claim.titleOnly) out.titleOnly += 1;
        if (claim.quoteDowngraded) {
          out.quoteDowngraded += 1;
          const k = classifyMismatch(claim, entry.input.sources);
          out.mismatch[k] = (out.mismatch[k] ?? 0) + 1;
        }
        if (claim.uncitedFactual) {
          out.uncitedFactual += 1;
          const k = classifyUncited(claim, entry.input.answer);
          out.uncited[k] = (out.uncited[k] ?? 0) + 1;
          const v = `${k}:${claim.checkedVerdict ?? 'none'}`;
          out.uncitedByVerdict[v] = (out.uncitedByVerdict[v] ?? 0) + 1;
        }
      }
    }
  }
  return out;
}

/** Max bytes of one analyser input (a bound, not an expected size). */
const MAX_INPUT_BYTES = 1_000_000_000;

function readBounded(file: string): string {
  if (statSync(file).size > MAX_INPUT_BYTES) throw new Error('input refused: file too large');
  return readFileSync(file, 'utf8');
}

/**
 * Debug entries from a checkpoint directory (judge.jsonl) or a judge-debug-<ts>.json file. The
 * input must resolve (links followed) inside `scratchDir`; a checkpoint must be a fictional
 * --debug-text one whose meta belongs to it; every record must pass the strict debug schema
 * (enums included). Anything else is refused.
 */
export function loadDebugEntries(
  target: string,
  scratchDir: string = path.resolve(process.cwd(), 'scratch')
): Array<JudgeDebugEntry> {
  const real = confinePath(scratchDir, target);
  if (!existsSync(real)) throw new Error('input refused: not found');
  const entry = (value: unknown): JudgeDebugEntry => {
    const checked = judgeDebugEntrySchema.safeParse(value);
    if (!checked.success) throw new Error('input refused: a debug record fails its schema');
    return checked.data as unknown as JudgeDebugEntry;
  };
  if (statSync(real).isDirectory()) {
    const ts = /^checkpoint-([0-9TZ-]{10,40})$/.exec(path.basename(real))?.[1];
    if (!ts) throw new Error('input refused: not a checkpoint-<ts> directory');
    const metaFile = confinePath(scratchDir, path.join(real, 'meta.json'));
    if (!existsSync(metaFile)) throw new Error('input refused: checkpoint has no meta.json');
    const meta = metaSchema.safeParse(readJsonInput(metaFile, 'checkpoint meta.json'));
    if (!meta.success || meta.data.ts !== ts)
      throw new Error('input refused: checkpoint meta fails its schema or belongs to another run');
    if (meta.data.corpusSource !== 'fictional' || !meta.data.debugText)
      throw new Error('input refused: only a fictional --debug-text checkpoint can be analysed');
    const file = confinePath(scratchDir, path.join(real, 'judge.jsonl'));
    if (!existsSync(file)) throw new Error('input refused: checkpoint has no judge.jsonl');
    const byKey = new Map<string, JudgeDebugEntry>();
    const lines = readBounded(file).split('\n');
    lines.forEach((line, i) => {
      if (line.trim() === '') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Only the last line may be torn (a kill mid-append).
        if (i === lines.length - 1) return;
        throw new Error('input refused: a line is not valid JSON');
      }
      const checked = judgeLineSchema.safeParse(parsed);
      if (!checked.success) throw new Error('input refused: a judge line fails its schema');
      const debug = (checked.data as unknown as JudgeLine).debug;
      if (debug) byKey.set(checked.data.key, entry(debug));
    });
    if (byKey.size === 0)
      throw new Error(
        'input refused: checkpoint has no judge debug records (it was not a --debug-text run)'
      );
    return [...byKey.values()];
  }
  if (!/^judge-debug-[0-9TZ-]{10,40}\.json$/.test(path.basename(real)))
    throw new Error('input refused: expected a judge-debug-<ts>.json file');
  const parsed = readJsonInput(real, 'judge-debug file');
  if (!Array.isArray(parsed) || parsed.length > 100_000)
    throw new Error('input refused: a judge-debug file holds an array of records');
  return parsed.map(entry);
}

/**
 * `--examples` prints claim text: only from a checkpoint DIRECTORY (whose meta `loadDebugEntries`
 * verifies as fictional and --debug-text), never from a standalone judge-debug file (no meta).
 */
export function assertExamplesSource(
  target: string,
  scratchDir: string = path.resolve(process.cwd(), 'scratch')
): void {
  const real = confinePath(scratchDir, target);
  if (!(existsSync(real) && statSync(real).isDirectory()))
    throw new Error('input refused: --examples needs a fictional checkpoint directory');
}

function inCi(env: Record<string, string | undefined> = process.env): boolean {
  const ci = env.CI;
  return ci !== undefined && ci !== '' && ci !== '0' && ci !== 'false';
}

function main(argv: ReadonlyArray<string>): void {
  const target = argv.find((arg) => !arg.startsWith('--'));
  if (!target) {
    console.error(
      'usage: analyse-judge-debug <checkpoint-dir | judge-debug-<ts>.json> [--examples]'
    );
    process.exit(1);
  }
  const examples = argv.includes('--examples');
  // --examples prints claim text: never in CI.
  if (examples && inCi()) {
    console.error('--examples is never allowed in CI.');
    process.exit(1);
  }
  let entries: Array<JudgeDebugEntry>;
  try {
    if (examples) assertExamplesSource(path.resolve(target));
    entries = loadDebugEntries(path.resolve(target));
  } catch (error) {
    // Our own messages are fixed text; anything else gets a fixed label.
    console.error(
      error instanceof Error && /^(input refused|path refused)/.test(error.message)
        ? error.message
        : 'input refused: unreadable'
    );
    process.exit(1);
  }
  console.log(JSON.stringify(analyse(entries), null, 2));
  if (!examples) return;
  console.warn('--examples: claim TEXT below (fictional corpus, local terminal only)');
  let shown = 0;
  for (const entry of entries) {
    for (const run of entry.runs) {
      for (const claim of run.claims) {
        if (shown >= 60 || !(claim.quoteDowngraded || claim.uncitedFactual)) continue;
        shown += 1;
        console.log(
          JSON.stringify({
            id: `${entry.questionId}#${entry.stepIndex}`,
            class: claim.quoteDowngraded
              ? classifyMismatch(claim, entry.input.sources)
              : classifyUncited(claim, entry.input.answer),
            claim: claim.text,
            markers: claim.markers,
            evidenceSource: claim.evidenceSource,
            quote: claim.evidenceQuote,
            verdict: `${claim.rawVerdict}->${claim.checkedVerdict}`,
          })
        );
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
